import type { TileHandle } from "@navaramap/core";
import {
  Color,
  DataTexture,
  RGBAFormat,
  type Object3D,
  type Texture,
  Vector2,
} from "three";

import type { TileHandler } from "../../event/context";
import type { TexturizedSceneByTileCoordinates } from "../../scene";
import type { TextureOptions } from "../../textures";
import type { CompositeLayer, TileTextureCompositor } from "../../tileTexture";
import {
  drapeTexelsPerPixel,
  terrainTileMercatorWidth,
} from "../../tileTexture/drapeLineScale";
import {
  DEFAULT_LAYER_SETTINGS,
  type LayerSettings,
} from "../../tileTexture/layerSettings";
import { PolygonMesh } from "../polygon";
import { PolylineMesh } from "../polyline";

import { BakeInputs, type DrapeResolver } from "./drapeResolver";

import type { TileMaterial } from ".";

/**
 * One WebMercator vector source tile baked into a layer's render target.
 * `tileHandle` keys the cached offscreen scene; `uvOffset`/`uvScale` are the
 * **mercator** affine framing the terrain tile's sub-region of that (possibly
 * coarser, ancestor-resolved) source tile, driving the bake camera (identity for
 * an exact same-tile drape).
 */
type VectorSource = {
  tileHandle: TileHandle;
  uvOffset: [number, number];
  uvScale: [number, number];
};

/**
 * One clamp-to-ground vector layer draped on this terrain tile, resolved by Rust.
 * A layer is backed by one source on WebMercator terrain, but by several when the
 * terrain is Geographic (N:M): every overlapping WM vector tile is baked into the
 * layer's single render target, each framed by its own `uvOffset`/`uvScale`, so
 * the RT ends up spanning the terrain tile's extent. `reproject` carries the
 * terrain `[south, north]` band on Geographic terrain (undefined on WM) so the
 * composite paste can remap the latitude axis WebMercator→Geographic, exactly
 * like a raster slot.
 */
type VectorSlot = {
  layerId: string;
  sources: VectorSource[];
  reproject?: [number, number];
};

/** Shared 1×1 transparent texture bound to texturized sampler slots with no
 * bake. WebGL requires every sampler to reference a valid texture; the shader
 * gates sampling with `shows`, so this placeholder's content is never
 * visible. */
const EMPTY_TEXTURIZED_TEXTURE = new DataTexture(
  new Uint8Array([0, 0, 0, 0]),
  1,
  1,
  RGBAFormat,
);
EMPTY_TEXTURIZED_TEXTURE.needsUpdate = true;

/** The slice of TileMesh the vector resolver works against. `material` is an
 * accessor because the tile's material instance can be swapped over its life
 * (Basic ↔ Lambert). */
export type VectorDrapeHost = {
  handle: TileHandle;
  tileHandler: TileHandler;
  compositor: TileTextureCompositor;
  /** Offscreen per-(tile, layer) vector scenes the bake rasterizes. */
  texturizedScenes: TexturizedSceneByTileCoordinates;
  textureOptions: TextureOptions;
  /** Bake target side length in texels. */
  drapeRtSize: number;
  /** Whether the terrain is tiled Geographic (two root tiles) rather than
   * WebMercator; with the tile's level it gives the tile's width. */
  isGeographicTiling: boolean;
  /** Texturized-vector slot budget (the region's width). */
  numTexturizedVector: number;
  /** First texturized-vector slot index (the region is `[from, maxTextures)`). */
  texturizedSceneIndexFrom: number;
  material: () => TileMaterial;
  /** How large the tile is on screen, any measure that ranks tiles: the
   * larger ones re-bake their lines first (see `DrapeLineRebakeTurns`). */
  screenSize: () => number;
};

/**
 * Clamp-to-ground vector layers: always the baked path, on every tiling scheme.
 * Vector content is an offscreen three.js scene, so rasterizing it into a
 * bake target per layer is intrinsic — WebMercator terrain is just the
 * degenerate case (one source, identity affine, no reprojection band) of the
 * Geographic N:M mosaic. That is why, unlike the raster side, there is no
 * direct/baked split here.
 */
export class VectorDrapeResolver implements DrapeResolver {
  // Per-layer texturized-vector slots resolved by Rust: one slot per
  // clamp-to-ground layer, keyed by the WM vector tile whose offscreen scene
  // backs it. Ancestor fallback is already resolved in Rust, so this side just
  // caches + bakes.
  private vectorSlots: VectorSlot[] = [];
  // Per vector slot the settings its layer was last baked with; undefined for
  // a slot the bake drew nothing for.
  private slotSettings: (LayerSettings | undefined)[] = [];
  // The values the last bake depended on (see `bakeInputsChanged`). Once
  // cleared, every slot set but the empty one differs from them.
  private bakedInputs = new BakeInputs();
  // Whether a scene of the current slot set draws lines, whose width
  // follows the view's zoom.
  private zoomDependent = false;
  // Drape texels per pixel of line width of the last bake. Baking the lines
  // again at another value waits for a turn (see `DrapeLineRebakeTurns`).
  private bakedLineTexelsPerPixel = 1;
  // Whether Rust handed this tile new sources since `vectorSlots` was read.
  // Starts set so a new tile reads them on its first render.
  private sourcesChanged = true;
  private warnedExceededTextures = false;
  // The terrain tile's width as a fraction of the world's, read on the first
  // bake that draws a line (see `drapeLineScale.ts`).
  private mercatorWidth: number | undefined;

  constructor(private readonly host: VectorDrapeHost) {}

  /** Re-read the handed slots on the next render: Rust handed this tile new
   * sources. */
  markSourcesChanged(): void {
    this.sourcesChanged = true;
  }

  /** Re-read the handed slots only when Rust lists this tile in the
   * `vector_drape_changed` event. This skips a per-tile WASM-boundary call
   * every frame, the dominant steady-state cost when many terrain tiles are
   * visible. */
  private readHandedSources(): void {
    if (!this.sourcesChanged) return;
    this.sourcesChanged = false;
    this.refreshSlots();
  }

  update(): void {
    this.readHandedSources();

    // Composite the tile again at once when the resolved slots or their
    // backing scenes changed. Lines whose width in texels changed with the
    // view's zoom, or once the tile's level is known, are baked again on
    // their turn; until then the atlas keeps the last bake.
    if (this.bakeInputsChanged()) {
      this.host.compositor.markDirty(this.host.handle, "vector-revision");
      return;
    }
    if (!this.zoomDependent) return;
    const lineTexelsPerPixel = this.lineTexelsPerPixel();
    if (
      lineTexelsPerPixel === undefined ||
      lineTexelsPerPixel === this.bakedLineTexelsPerPixel ||
      !this.host.compositor.lineRebakes.take(
        this.host.handle,
        this.host.screenSize(),
      )
    ) {
      return;
    }
    this.host.compositor.markDirty(this.host.handle, "vector-revision");
  }

  /**
   * Bake the slots into the compositor's shared vector bake targets and bind
   * them to the material, right before the tile's composite reads them in
   * the same call: the next tile's bake overwrites the targets.
   */
  bake(): void {
    if (this.vectorSlots.length === 0) {
      this.bindSlots([]);
      return;
    }
    // A composite asked for by anything else bakes the lines at the current
    // width too. Without the tile's level they are baked one texel per pixel,
    // and again on a turn once it is known.
    const lineTexelsPerPixel = this.lineTexelsPerPixel() ?? 1;
    this.bakedLineTexelsPerPixel = lineTexelsPerPixel;
    this.bindSlots(
      this.host.compositor.renderVectorScenes(
        this.vectorSlots,
        this.host.textureOptions,
        { lineTexelsPerPixel },
      ),
    );
  }

  /**
   * Bake the slots as pick ids, which their meshes draw during a pick render,
   * and return them as the layers of the tile's pick composite, which must
   * read them in the same call as {@link bake}'s. The material's slots and
   * the inputs of the display bake stay as they are. Lines are baked at the
   * width the display atlas shows them at.
   */
  bakePick(): CompositeLayer[] {
    this.readHandedSources();
    const textures = this.host.compositor.renderVectorScenes(
      this.vectorSlots,
      this.host.textureOptions,
      // The MSAA resolve averages the ids along feature edges into ids that
      // don't exist.
      { antialias: false, lineTexelsPerPixel: this.bakedLineTexelsPerPixel },
    );
    return textures.flatMap((texture, i): CompositeLayer[] =>
      texture
        ? [
            {
              kind: "raster",
              region: "vector",
              absSlot: this.host.texturizedSceneIndexFrom + i,
              texture,
              uvOffset: new Vector2(0, 0),
              uvScale: new Vector2(1, 1),
              color: new Color(0xffffff),
              opacity: 1,
              // The main shader takes the texels of a layer with a settings
              // row for pickable; their values shade nothing in a pick.
              settings: DEFAULT_LAYER_SETTINGS,
              reproject: this.vectorSlots[i].reproject,
            },
          ]
        : [],
    );
  }

  syncMaterialSlots(): void {
    const m = this.host.material();
    const textures = m.userData.textures.value;
    for (let i = 0; i < this.host.numTexturizedVector; i++) {
      // Every texturized sampler slot must reference a valid texture (GLSL/WebGL
      // requires it even for a sampler never read); `bindSlots` binds the
      // bake's texture once a layer drapes here.
      const lastIndex = this.host.texturizedSceneIndexFrom + i;
      textures[lastIndex] = EMPTY_TEXTURIZED_TEXTURE;

      // Per-slot visibility and settings are set by bindSlots once
      // the Rust-resolved slots are known; default to hidden here.
      m.userData.shows.value[lastIndex] = 0;
      m.userData.colors.value[lastIndex] = new Color(0xffffff);
      m.userData.opacities.value[lastIndex] = 1.0;
    }
    // Bind the vector slots again with the next bake.
    this.bakedInputs.clear();
  }

  slotReproject(absSlot: number): [number, number] | undefined {
    // Baked-vector slots (whose RT spans the terrain extent) carry the
    // Rust-resolved terrain `[south, north]` band directly on the slot;
    // undefined on WebMercator terrain.
    return this.vectorSlots[absSlot - this.host.texturizedSceneIndexFrom]
      ?.reproject;
  }

  /** The settings of the layer slot `absSlot` was last baked from. */
  layerSettings(absSlot: number): LayerSettings | undefined {
    return this.slotSettings[absSlot - this.host.texturizedSceneIndexFrom];
  }

  invalidate(): void {
    this.bakedInputs.clear();
  }

  /**
   * Pull the texturized-vector slots Rust handed over for this terrain tile into
   * {@link vectorSlots}: one bake slot per clamp-to-ground layer, keyed by the
   * rendered WM vector tile that backs it (ancestor fallback already resolved in
   * Rust). Rust hands over only sources with a draped feature, so every layer
   * has a scene to bake. Capped to the GPU slot budget; warns once when more
   * draped layers are requested.
   */
  private refreshSlots() {
    const states =
      this.host.tileHandler.getVectorTileStates(this.host.handle) ?? [];

    // Group the flattened per-(layer, source) states back into one slot per
    // layer, each carrying every overlapping WM source tile (N:M on Geographic
    // terrain). First-seen layer order assigns the slot index, kept
    // consistent by renderVectorScenes / bindSlots / buildCompositeLayers.
    const byLayer = new Map<string, VectorSlot>();
    const droppedLayers = new Set<string>();
    for (const state of states) {
      // Read each wasm getter once — every access crosses the boundary and the
      // uv getters allocate a fresh Float32Array.
      const layerId = state.layer_id;
      const tileHandle = state.tile_handle;
      let slot = byLayer.get(layerId);
      if (!slot) {
        // Cap the layer fan-out to the GPU slot budget; extra layers are dropped.
        if (byLayer.size >= this.host.numTexturizedVector) {
          droppedLayers.add(layerId);
          state.free();
          continue;
        }
        const reproject = state.reproject_terrain_lat;
        slot = {
          layerId,
          sources: [],
          reproject:
            reproject.length >= 2 ? [reproject[0], reproject[1]] : undefined,
        };
        byLayer.set(layerId, slot);
      }
      const uvOffset = state.uv_offset;
      const uvScale = state.uv_scale;
      slot.sources.push({
        tileHandle,
        uvOffset: [uvOffset[0] ?? 0, uvOffset[1] ?? 0],
        uvScale: [uvScale[0] ?? 1, uvScale[1] ?? 1],
      });
      // wasm-bindgen objects hold Rust-heap memory; release it deterministically
      // instead of waiting for the GC's finalizer (see guide/WASM_API_POLICY.md).
      state.free();
    }

    if (droppedLayers.size > 0) {
      if (!this.warnedExceededTextures) {
        this.warnedExceededTextures = true;
        console.warn(
          `[TileMesh] Exceeded maximum MVT texture slots: ${byLayer.size + droppedLayers.size} layers requested, ` +
            `but only ${this.host.numTexturizedVector} slots available. ` +
            `Some MVT layers will not be rendered.`,
        );
      }
    } else {
      this.warnedExceededTextures = false;
    }

    this.vectorSlots = [...byLayer.values()];
  }

  /**
   * Whether the slot set or its backing scenes' content differ from
   * {@link bakedInputs}, which take the current values: per slot its layer
   * id, then per source its tile handle, uv offset and scale, and its
   * scene's revision and mesh count (-1 and 0 without a scene). A slot
   * starts at a string and a source at a bigint, so equal values mean equal
   * slot sets. Also records in {@link zoomDependent} whether a scene draws
   * lines, which needs no value of its own: a scene's mesh flags change only
   * with its revision, and a scene created again takes a new revision. A
   * change means the offscreen scenes must be baked again and the per-slot
   * material state re-bound, in a composite.
   */
  private bakeInputsChanged(): boolean {
    const inputs = this.bakedInputs;
    inputs.begin();
    let zoomDependent = false;
    for (const slot of this.vectorSlots) {
      inputs.put(slot.layerId);
      for (const s of slot.sources) {
        const scene = this.host.texturizedScenes.findSceneByLayerId(
          s.tileHandle,
          slot.layerId,
        );
        if (scene?.hasZoomDependentMesh) zoomDependent = true;
        inputs.put(s.tileHandle);
        inputs.put(s.uvOffset[0]);
        inputs.put(s.uvOffset[1]);
        inputs.put(s.uvScale[0]);
        inputs.put(s.uvScale[1]);
        inputs.put(scene?.revision ?? -1);
        inputs.put(scene?.children.length ?? 0);
      }
    }
    this.zoomDependent = zoomDependent;
    return inputs.end();
  }

  /** Drape texels per pixel of line width on this tile at the view's
   * quantized zoom; one until the view knows its zoom, and undefined while
   * the tile's level cannot be read, which is looked up again on each call
   * until it can. */
  private lineTexelsPerPixel(): number | undefined {
    const zoom = this.host.compositor.lineZoom;
    if (zoom === undefined) return 1;
    if (this.mercatorWidth === undefined) {
      const tile = this.host.tileHandler.getTile(this.host.handle);
      if (!tile) return undefined;
      // Both getters hand out owned wasm objects.
      const coords = tile.coords;
      const level = coords.z;
      coords.free();
      tile.free();
      this.mercatorWidth = terrainTileMercatorWidth(
        level,
        this.host.isGeographicTiling,
      );
    }
    return drapeTexelsPerPixel(this.host.drapeRtSize, zoom, this.mercatorWidth);
  }

  /**
   * Drive each vector slot's state from a bake: texture, per-slot UV
   * transform, visibility and the draped mesh's settings. One
   * slot per layer, sourced from the WM vector tile the Rust resolve picked.
   * A slot the bake drew nothing for (`baked[i]` null: no source scene
   * with a mesh yet), and a slot past the layer count, is hidden on the
   * shared empty texture, so the composite never reads another tile's bake.
   * The UV is identity — the ancestor LOD fallback lives entirely in Rust.
   */
  private bindSlots(baked: readonly (Texture | null)[]) {
    const m = this.host.material();
    if (!m || !m.userData || !m.userData.textures?.value) return;
    const textures = m.userData.textures.value;
    const uvOffsets: Vector2[] = m.userData.layerUvOffset?.value ?? [];
    const uvScales: Vector2[] = m.userData.layerUvScale?.value ?? [];

    for (let i = 0; i < this.host.numTexturizedVector; i++) {
      const lastIdx = this.host.texturizedSceneIndexFrom + i;
      const texture = baked[i];
      const slot = this.vectorSlots[i];
      const mesh = texture && slot ? this.representativeMesh(slot) : undefined;
      if (!texture || !mesh) {
        m.userData.shows.value[lastIdx] = 0;
        textures[lastIdx] = EMPTY_TEXTURIZED_TEXTURE;
        this.slotSettings[i] = undefined;
        continue;
      }

      textures[lastIdx] = texture;
      // The bake framed every source into the target so it spans the terrain
      // tile's extent: the paste samples it 1:1 in longitude (identity UV
      // here); the latitude axis is reprojected WebMercator→Geographic in the
      // composite shader via the slot's reproject band (see `slotReproject`).
      uvOffsets[lastIdx]?.set(0, 0);
      uvScales[lastIdx]?.set(1, 1);
      m.userData.shows.value[lastIdx] = 1;
      this.slotSettings[i] = settingsOf(mesh);
    }
  }

  /**
   * First available draped mesh backing any of a layer's sources. A clamp-to-ground
   * layer's material attributes (water/specular/emissive/…) are uniform across its
   * tiles, so any source's mesh is a faithful representative for the slot.
   */
  private representativeMesh(slot: VectorSlot): Object3D | undefined {
    for (const source of slot.sources) {
      const scene = this.host.texturizedScenes.findSceneByLayerId(
        source.tileHandle,
        slot.layerId,
      );
      if (scene && !scene.removed && scene.children.length) {
        return scene.children[0];
      }
    }
    return undefined;
  }
}

/** The settings of a draped layer, read from one of its meshes. */
function settingsOf(mesh: Object3D): LayerSettings {
  if (mesh instanceof PolygonMesh) {
    return {
      reflectivity: mesh.reflectivity,
      roughness: mesh.roughness,
      shininess: mesh.shininess,
      specularStrength: mesh.specularStrength,
      specular: mesh.specular,
      emissiveColor: mesh.emissiveColor,
      emissiveIntensity: mesh.emissiveIntensity,
      effectIdsMask: mesh.effectIdsMask,
      waveExaggeration: mesh.waveExaggeration,
      water: mesh.waterWaves,
    };
  }
  if (mesh instanceof PolylineMesh) {
    return {
      ...DEFAULT_LAYER_SETTINGS,
      emissiveColor: mesh.emissiveColor,
      emissiveIntensity: mesh.emissiveIntensity,
      effectIdsMask: mesh.effectIdsMask,
    };
  }
  return DEFAULT_LAYER_SETTINGS;
}
