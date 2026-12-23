import { type TileHandle } from "@navaramap/core";
import {
  type Camera,
  Color,
  DataTexture,
  EqualStencilFunc,
  GLSL3,
  GreaterStencilFunc,
  LinearFilter,
  Mesh,
  MeshBasicMaterial,
  NearestFilter,
  NoBlending,
  NoColorSpace,
  OrthographicCamera,
  PlaneGeometry,
  type Object3D,
  ReplaceStencilOp,
  RGBAFormat,
  Scene,
  ShaderMaterial,
  SRGBColorSpace,
  type Texture,
  UnsignedByteType,
  WebGLRenderTarget,
  type WebGLRenderer,
} from "three";

import {
  buildCompositeFragmentShader,
  composeCompositeContributions,
  compositeFeatureKey,
  COMPOSITE_VERTEX_SHADER,
  createCoreUniformMutates,
  createCompositeLayerEnhancers,
  NO_SETTINGS_ROW,
  type CompositeLayerEnhancer,
  type CompositeUniformTarget,
  type CoreUniformMutates,
} from "../material/enhancer/tileComposite";
import { configureTexturizedTexture } from "../mesh/tile/drapeResolver";
import { STROKE_RENDER_ORDER } from "../renderOrder";
import {
  type TexturizedSceneByTileCoordinates,
  type TileScene,
} from "../scene";
import type { TextureOptions } from "../textures";

import {
  DRAPE_TEXELS_PER_PIXEL_UNIFORM,
  DrapeLineRebakeTurns,
  nextDrapeLineZoom,
} from "./drapeLineScale";
import type { LayerSettings } from "./layerSettings";
import type { SlotPlan } from "./SlotPlanner";
import { TileTextureCache } from "./TileTextureCache";
import type {
  AtlasFactory,
  CompositeAtlas,
  CompositeFeatures,
  CompositeGlobals,
  CompositeOutputs,
  DirtyReason,
} from "./types";

const PREV_CLEAR_COLOR = new Color();

/** Stencil value of the first source drawn into a vector bake; each later
 * source takes the next lower value (see `renderVectorScenes`). */
const FIRST_SOURCE_STENCIL_REF = 0xff;

/** MSAA sample count for the shared vector-drape bake target. The flat bake
 * shaders have no analytic edge AA, so geometric edges (fill borders, stroke
 * rims) are resolved at bake time. 4 samples on RGBA8 is guaranteed by
 * WebGL2. */
export const DRAPE_BAKE_SAMPLES = 4;

/** A size² RGBA target for a vector drape bake. Nothing reads its depth:
 * every bake material draws with depth test and write off. */
function createVectorBakeTarget(
  size: number,
  textureOptions: TextureOptions,
): WebGLRenderTarget {
  const target = new WebGLRenderTarget(size, size, {
    format: RGBAFormat,
    depthBuffer: false,
    stencilBuffer: false,
  });
  configureTexturizedTexture(target.texture, textureOptions);
  return target;
}

/**
 * Default atlas factory: a single MRT WebGLRenderTarget sized `size × size`
 * with RGBA8 textures — color and attr, plus normal when `withNormal` — that
 * one draw call populates.
 */
export const defaultAtlasFactory =
  (renderer: WebGLRenderer | null): AtlasFactory =>
  (size: number, withNormal: boolean): CompositeAtlas => {
    void renderer;
    const target = new WebGLRenderTarget(size, size, {
      count: withNormal ? 3 : 2,
      format: RGBAFormat,
      type: UnsignedByteType,
      depthBuffer: false,
      stencilBuffer: false,
    });
    const [color, attr, normal] = target.textures;
    // attr packs the winner's settings row: a filtered fetch between two
    // rows decodes to a layer that never won the texel.
    attr.minFilter = NearestFilter;
    attr.magFilter = NearestFilter;
    return {
      target,
      color,
      attr,
      normal: normal ?? null,
      dispose: () => target.dispose(),
    };
  };

/**
 * Main TileMesh material uniforms for a handle's atlas outputs. They read
 * `outputs` on every upload, so the material follows the atlas the composite
 * pass picks (see `TileTextureCache.prepareAtlasForBake`).
 */
export function atlasUniforms(outputs: CompositeOutputs) {
  return {
    uColorAtlas: {
      get value() {
        return outputs.color;
      },
    },
    uAttrAtlas: {
      get value() {
        return outputs.attr;
      },
    },
    uNormalAtlas: {
      get value() {
        return outputs.normal;
      },
    },
    uLayerSettings: {
      get value() {
        return outputs.settings;
      },
    },
  };
}

export type TileTextureCompositorOptions = {
  renderer: WebGLRenderer;
  texturizedSceneByTileCoordinates: TexturizedSceneByTileCoordinates;
  /** Rust's clamped WebMercator northing (`TileHandler.mercatorY`), handed to
   * the core uniform mutates so the paste-side reprojection constants come
   * from the same implementation as the Rust bake affine. */
  mercatorY: (lat: number) => number;
  /** Atlas RT side length (defaults to 512). */
  size?: number;
  /** Test seam: replace MRT RT creation. */
  atlasFactory?: AtlasFactory;
};

type CachedMaterial = {
  material: ShaderMaterial;
  /** Number of compact slots (rasterCount + vectorCount). */
  numTextures: number;
  /** Owns the core per-slot uniforms (shows/colors/opacities/textures/uv). */
  core: CoreUniformMutates;
  /** Active composite layer enhancers — each owns its own uniforms. */
  chain: CompositeLayerEnhancer[];
  /** 1×1 fallback so unbound texture array slots stay valid samplers. */
  placeholderTexture: Texture;
};

/** One WebMercator raster tile texture to bake into a layer's render target,
 * framed by the Rust-resolved mercator affine (terrain `[0,1]` UV → source UV). */
export type RasterBakeSource = {
  texture: Texture;
  uvOffset: [number, number];
  uvScale: [number, number];
};

/** One baked raster layer: its overlapping WM tile textures, mosaicked into one
 * render target. Heatmap layers carry encoded DEM, copied raw (nearest, no
 * color conversion) so the composite decode stays valid. */
export type RasterBakeSlot = {
  isElevationHeatmap: boolean;
  /**
   * The decoder's no-data (boundary) color for heatmap slots: painted across
   * the render target before the sources so uncovered regions decode as
   * "no elevation" — the no-data story lives entirely in the encoded-elevation
   * domain, keeping the alpha channel free for future RGBA encodings. Absent
   * for color slots and for decoders with no byte-representable boundary.
   */
  noDataColor?: [number, number, number];
  sources: RasterBakeSource[];
};

/**
 * Integration layer for per-tile texture composition.
 *
 * Responsibilities:
 * - Owns the per-tile composite atlas via TileTextureCache.
 * - Bakes a tile's vector layers into bake targets every tile shares, right
 *   before that tile's composite reads them, and its Geographic raster
 *   mosaics into the tile's own render targets (see `bakeSlotTargets`).
 * - Runs the MRT composite pass that bakes N source textures (raster + vector
 *   + hillshade) into the atlas (color + attr + normal). The TileMesh main
 *   shader then samples each atlas attachment once instead of looping over N
 *   slots per fragment.
 * - Composites a tile's vector layers, drawn as pick ids, into one atlas
 *   every tile shares, right before a pick render draws that tile (see
 *   `compositePick`).
 * - Tracks dirty handles so the composite pass only runs when something
 *   actually changes (tile add, layer update, hillshade backfill, vector
 *   revision bump, …).
 */
export class TileTextureCompositor {
  readonly renderer: WebGLRenderer;
  readonly cache: TileTextureCache;
  private readonly atlasFactory: AtlasFactory;
  /** Atlas and bake target side length in texels (device-dependent); a
   * draped line's width in texels follows it (see `drapeLineScale.ts`). */
  readonly size: number;
  /** The view's zoom (MapLibre's, for 512-pixel tiles), quantized, that
   * draped lines are baked at; undefined until the view knows it (see
   * `drapeLineScale.ts`). */
  lineZoom: number | undefined;
  /** Turns for the line re-bakes a change of {@link lineZoom} asks for. */
  readonly lineRebakes = new DrapeLineRebakeTurns();
  /** Called when a bake creates a target {@link fixedGpuBytes} counts, so
   * the view reports the fixed footprint at once rather than at its next
   * periodic resync. */
  onFixedGpuBytesChanged: (() => void) | undefined;
  private lineZoomSettled = true;
  private readonly texturizedScenes: TexturizedSceneByTileCoordinates;
  private readonly mercatorY: (lat: number) => number;
  // Single camera shared by every drape bake (vector and raster), re-framed
  // per source by `frameBakeCamera`. Ancestor fallback is resolved in Rust,
  // so no per-tile camera transform is needed.
  private readonly bakeCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);

  // Composite-pass machinery (lazily created on first use so tests that
  // don't render don't pay the allocation).
  private readonly quadScene = new Scene();
  private readonly quadCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quadMesh: Mesh;
  private readonly materialCache = new Map<string, CachedMaterial>();
  // The vector bake targets every tile shares: a tile's n-th drawn vector
  // slot bakes into the n-th target, so there are as many as the most vector
  // slots one tile has drawn. They only grow; a target is created (and
  // GL-allocated) by the first bake that draws into it.
  private readonly vectorBakeTargets: WebGLRenderTarget[] = [];
  // The atlas every tile's pick composite renders into, created by the first.
  private pickAtlas: CompositeAtlas | null = null;

  // Raster-bake machinery (lazily used): a textured quad drawn once per source
  // through the same windowing camera as the vector bake. `toneMapped: false` +
  // per-kind texture color spaces keep the bake a value-preserving copy.
  //
  // `transparent: true` + `blending: NoBlending` carries the source ALPHA into
  // the render target: an opaque material (transparent=false + NormalBlending)
  // gets three.js's `OPAQUE` define, whose shader forces `diffuseColor.a = 1.0`
  // and destroys the tile's transparency. NoBlending keeps replace semantics —
  // sources are disjoint WM tiles (plus a coarse-first ancestor underlay), so
  // each draw must overwrite, not blend, and straight (r, g, b, a) texels land
  // in the target for the composite's own alpha blend.
  private readonly rasterBakeScene = new Scene();
  private readonly rasterBakeMaterial = new MeshBasicMaterial({
    toneMapped: false,
    depthTest: false,
    depthWrite: false,
    transparent: true,
    blending: NoBlending,
  });
  // Vector-bake MSAA machinery: ONE shared multisampled target for every
  // vector drape bake, so the multisample storage is a single fixed
  // allocation instead of a per-tile cost. A slot's sources accumulate into
  // it across render() calls — legal on WebGL2, where multisample
  // renderbuffer contents persist across the per-render resolves — and the
  // resolved image is then copied into the slot target once.
  private msaaBakeTarget: WebGLRenderTarget | null = null;
  // Claims a vector source's tile frame in the bake stencil: one quad over the
  // source's [-1, 1] frame, passing only where no source drawn before it
  // (stencil 0, or a higher ref) has claimed the texel.
  private readonly stencilClaimScene = new Scene();
  private readonly stencilClaimMaterial = new MeshBasicMaterial({
    colorWrite: false,
    depthTest: false,
    depthWrite: false,
    stencilWrite: true,
    stencilFunc: GreaterStencilFunc,
    stencilZPass: ReplaceStencilOp,
  });
  // Resolve copy into the slot target: the MSAA resolve averages covered and
  // transparent samples, i.e. it premultiplies color by coverage — but the
  // composite blends slots as STRAIGHT alpha, so the copy divides it back
  // out. NoBlending + no color-space conversion keeps it value-preserving
  // otherwise (both textures stay NoColorSpace).
  private readonly msaaResolveMaterial = new ShaderMaterial({
    uniforms: { map: { value: null as Texture | null } },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform sampler2D map;
      varying vec2 vUv;
      void main() {
        vec4 t = texture2D(map, vUv);
        gl_FragColor = vec4(t.a > 0.0 ? t.rgb / t.a : vec3(0.0), t.a);
      }`,
    depthTest: false,
    depthWrite: false,
    blending: NoBlending,
  });

  // 1×1 no-data underlay for baked heatmap targets, drawn through the same
  // value-preserving bake pipeline as the sources — a texture upload is
  // byte-exact, whereas a clear color would pass through the renderer's color
  // management and could land one byte off (fatal for positional encodings,
  // where the high byte weighs 65536 in decoded x). Cached per color.
  private demNoDataTexture: DataTexture | null = null;
  private demNoDataTextureKey = "";

  constructor(opts: TileTextureCompositorOptions) {
    this.renderer = opts.renderer;
    this.texturizedScenes = opts.texturizedSceneByTileCoordinates;
    this.mercatorY = opts.mercatorY;
    this.size = opts.size ?? 512;
    this.atlasFactory = opts.atlasFactory ?? defaultAtlasFactory(opts.renderer);
    this.cache = new TileTextureCache({
      size: this.size,
      atlasFactory: this.atlasFactory,
    });

    // Single shared fullscreen quad — material is swapped per render.
    this.quadMesh = new Mesh(new PlaneGeometry(2, 2));
    this.quadScene.add(this.quadMesh);
    this.quadCamera.position.z = 1;
    this.bakeCamera.position.z = 1;

    // Raster-bake quad: spans the source tile's NDC frame like a vector scene,
    // so the same windowing camera math frames it. Shares the fullscreen quad
    // geometry with `quadMesh` (both are static [-1, 1] planes; the windowing
    // lives in the camera), so dispose() frees one geometry for both.
    this.rasterBakeScene.add(
      new Mesh(this.quadMesh.geometry, this.rasterBakeMaterial),
    );
    this.stencilClaimScene.add(
      new Mesh(this.quadMesh.geometry, this.stencilClaimMaterial),
    );
  }

  // ---------------------------------------------------------------------
  // Cache-facing API
  // ---------------------------------------------------------------------

  acquire(handle: TileHandle): CompositeOutputs {
    return this.cache.acquire(handle);
  }

  release(handle: TileHandle): void {
    this.cache.release(handle);
  }

  markDirty(handle: TileHandle, reason: DirtyReason): void {
    this.cache.markDirty(handle, reason);
  }

  releaseAtlas(handle: TileHandle): boolean {
    return this.cache.releaseAtlas(handle);
  }

  /** GPU bytes the handle's composite outputs hold: one size² RGBA8 texture
   * per attachment of the atlas, plus the settings texture. 0 before the first
   * composite pass picks the atlas and while the tile has nothing to composite
   * (see `runCompositePassIfDirty`). */
  outputsGpuBytes(handle: TileHandle): number {
    const entry = this.cache.getEntry(handle);
    if (!entry?.atlas) return 0;
    const attachments = entry.atlas.normal ? 3 : 2;
    return this.size * this.size * 4 * attachments + entry.settings.gpuBytes;
  }

  // ---------------------------------------------------------------------
  // Vector-scene render
  // ---------------------------------------------------------------------

  /**
   * Bake each resolved vector layer's WM source scenes into a shared vector
   * bake target and return, per slot, that target's texture, or null when the
   * slot has nothing to draw (no source scene with a mesh yet), which leaves
   * no target touched. The textures hold this bake only until the next bake
   * of any tile: the caller composites them in the same synchronous call
   * (see `bakeSlotTargets`). A layer can be backed by several WM
   * vector tiles when the terrain is Geographic (N:M); every source is drawn into
   * the one render target, each framed by the Rust-supplied mercator affine
   * `uvOffset`/`uvScale` so it lands in its sub-rect. Since the affine maps the
   * terrain tile's `[0, 1]` UV into the source frame, the render-target UV ends up
   * equal to the terrain UV — i.e. the RT spans the terrain tile's extent, ready
   * for the composite paste's latitude reprojection. `(0,0)/(1,1)` (an exact
   * same-tile drape, WebMercator terrain) maps a single source to the full RT.
   * `textureOptions` sets the sampler of a target the call creates.
   *
   * The mosaic target is cleared once, then each source is drawn additively
   * (autoClear off) so the sources mosaic instead of overwriting one another.
   * Sources overlap, though: a vector tile carries a buffer of its
   * neighbors' features past its edge, and a coarser ancestor backing one
   * region spans finer sources too. Drawing both copies would blend a
   * translucent layer twice along every tile seam, and would draw two
   * different dash patterns of a dashed line, as each copy starts its dashes
   * where its clip cut it. So in a layer with a `transparent` or dashed mesh
   * each source first claims its own tile frame in the stencil, minus what
   * earlier sources claimed, and draws only there, finer sources first, so
   * an ancestor fills only the gaps. Any other layer's copies match, so it
   * draws unclipped, coarser sources first, and a line reaching over the
   * edge from the neighbor's buffer is drawn; its polygon rings come without
   * the edges the tile clip cut (`draped_ring_runs` in `navara_geojson`,
   * `draped_ring_boundary_runs` for vector tiles). It draws every source's
   * fills before any source's ring strokes, so one source's fill does not
   * cover a stroke another draws over its tile: the strokes are the meshes
   * at `STROKE_RENDER_ORDER`, which one source's render draws after its
   * fills too, so a source alone is drawn in one render. A pick bake has no
   * stencil, so it draws a clipped layer coarser first, each source after
   * the first, and the first when its tile covers only part of the target,
   * clearing and then drawing its own tile through the scissor, which leaves
   * the same texels to each source as the claims do. A source whose scene
   * hasn't reached the cache yet is skipped; its sub-rect stays
   * transparent until it arrives (no flashing — coarser ancestors back the gaps
   * via the Rust scene-ready walk-up).
   *
   * With `antialias` (the default), the scenes render through the shared MSAA
   * bake target and the resolved image is copied into the slot's bake target
   * (see `msaaBakeTarget` / `msaaResolveMaterial`). Pick bakes MUST pass
   * `antialias: false`: their fragments encode batch ids as colors, and the
   * MSAA resolve averages them along feature edges into ids that don't exist —
   * they render straight into the slot target instead, keeping hard edges.
   */
  renderVectorScenes(
    slots: {
      layerId: string;
      sources: {
        tileHandle: TileHandle;
        uvOffset: [number, number];
        uvScale: [number, number];
      }[];
    }[],
    textureOptions: TextureOptions,
    {
      antialias = true,
      lineTexelsPerPixel = 1,
    }: {
      antialias?: boolean;
      /** Drape texels per pixel of line width on this terrain tile (see
       * `drapeLineScale.ts`). */
      lineTexelsPerPixel?: number;
    } = {},
  ): (Texture | null)[] {
    // Every flat polyline material reads it; the bakes below run before the
    // next call sets it again.
    DRAPE_TEXELS_PER_PIXEL_UNIFORM.value = lineTexelsPerPixel;
    let drawn = 0;
    return this.bakeSlotTargets(
      slots,
      () => this.vectorBakeTarget(drawn++, textureOptions),
      (slot) => {
        const sources: {
          scene: TileScene;
          uvOffset: [number, number];
          uvScale: [number, number];
        }[] = [];
        for (const source of slot.sources) {
          const scene = this.texturizedScenes.findSceneByLayerId(
            source.tileHandle,
            slot.layerId,
          );
          if (!scene || scene.removed || !scene.children.length) continue;
          sources.push({
            scene,
            uvOffset: source.uvOffset,
            uvScale: source.uvScale,
          });
        }
        if (!sources.length) return null;

        // What a source draws past its own tile (its clip buffer) lands on
        // its neighbour's texels. A translucent layer would blend there
        // twice, and a dashed line's copies draw different dashes, so all
        // their meshes are clipped to their tile; in any other layer the
        // copies match, so a cap or side reaching over the edge from a
        // neighbour's buffer is drawn. Only the MSAA target has a stencil
        // buffer; a pick bake gives each source its tile with the scissor
        // instead.
        const clipped = sources.some(
          (s) => s.scene.hasTransparentMesh || s.scene.hasDashedMesh,
        );
        const stencil = antialias && clipped;
        // A finer source frames the terrain tile with a larger `uvScale`. A
        // stencil bake draws it first, so an ancestor fills only the texels
        // it left; otherwise it draws last, over the ancestor.
        const area = (s: { uvScale: [number, number] }) =>
          s.uvScale[0] * s.uvScale[1];
        if (stencil) sources.sort((a, b) => area(b) - area(a));
        else sources.sort((a, b) => area(a) - area(b));

        // The framed camera works for every path: it draws each source into
        // its sub-rect of whichever target is bound (the MSAA intermediate or
        // the slot target directly).
        return () => {
          if (!clipped) {
            // Every source's fills, then every source's strokes, so a
            // source's fill does not cover the stroke a coarser source drew
            // over its tile. Each mesh draws once. A source alone takes one
            // render, as three resolves the multisampled target after each:
            // its render order already draws its strokes last.
            if (sources.length === 1) {
              const [s] = sources;
              const camera = this.frameBakeCamera(s.uvOffset, s.uvScale);
              this.renderer.render(s.scene, camera);
              return;
            }
            for (const strokes of [false, true]) {
              for (const s of sources) {
                const camera = this.frameBakeCamera(s.uvOffset, s.uvScale);
                renderMeshes(this.renderer, s.scene, camera, strokes);
              }
            }
            return;
          }
          sources.forEach((s, i) => {
            const camera = this.frameBakeCamera(s.uvOffset, s.uvScale);
            if (!stencil) {
              // A pick source after the first takes its whole tile, as a
              // claim does, over the coarser sources drawn before it; the
              // first only its tile, when that covers part of the target.
              const own = i > 0 || framesPastItsTile(s);
              if (own) {
                this.scissorToSourceTile(s);
                this.renderer.clear();
              }
              this.renderer.render(s.scene, camera);
              if (own) this.scissorToSourceTile(null);
              return;
            }
            const ref = FIRST_SOURCE_STENCIL_REF - i;
            this.stencilClaimMaterial.stencilRef = ref;
            this.renderer.render(this.stencilClaimScene, camera);
            setStencilRef(s.scene, ref);
            this.renderer.render(s.scene, camera);
            setStencilRef(s.scene, null);
          });
        };
      },
      antialias ? () => this.acquireMsaaBakeTarget() : undefined,
    );
  }

  /** Start a frame: hand out the frame's line re-bake turns, and record the
   * view's zoom for draped lines, quantized (see `nextDrapeLineZoom`). A tile
   * draping a line bakes it again on its turn when the quantized value
   * changes. An unknown zoom keeps the last one. `settled` is false while
   * the engine will measure the zoom again in a later update, which may
   * emit nothing. */
  setLineZoom(zoom: number | undefined, settled: boolean): void {
    this.lineRebakes.beginFrame();
    this.lineZoomSettled = settled;
    if (zoom === undefined || !Number.isFinite(zoom)) return;
    this.lineZoom = nextDrapeLineZoom(this.lineZoom, zoom);
  }

  /** Whether draped lines need another frame: the zoom they bake at is not
   * settled, or a tile waits for a re-bake turn. */
  get needsLineFrame(): boolean {
    return !this.lineZoomSettled || this.lineRebakes.waiting;
  }

  /** The shared multisampled vector-bake target, allocated on first use.
   * Every bake material (draped polygons and polylines, the stencil claim)
   * draws with depth test/write off; the depth buffer is there only because
   * WebGL attaches stencil as a packed depth-stencil buffer, and the stencil
   * clips overlapping sources (see {@link renderVectorScenes}). Only color
   * is resolved: nothing reads the depth or stencil back. */
  private acquireMsaaBakeTarget(): WebGLRenderTarget {
    if (!this.msaaBakeTarget) {
      this.msaaBakeTarget = new WebGLRenderTarget(this.size, this.size, {
        format: RGBAFormat,
        samples: DRAPE_BAKE_SAMPLES,
        depthBuffer: true,
        stencilBuffer: true,
        resolveDepthBuffer: false,
        resolveStencilBuffer: false,
      });
      this.onFixedGpuBytesChanged?.();
    }
    return this.msaaBakeTarget;
  }

  /** GPU bytes of the targets every tile shares, for the fixed-footprint
   * report: the vector bake targets, the MSAA bake target (multisample color
   * and depth-stencil renderbuffers, resolve texture and the depth-stencil
   * renderbuffer three attaches beside it) and the pick atlas (color and
   * attr). Each counts from the first bake that draws into it, which reports
   * the change through {@link onFixedGpuBytesChanged}. */
  fixedGpuBytes(): number {
    const targets = this.vectorBakeTargets.length;
    const msaa = this.msaaBakeTarget ? 2 * DRAPE_BAKE_SAMPLES + 2 : 0;
    const pick = this.pickAtlas ? 2 : 0;
    return this.size * this.size * 4 * (targets + msaa + pick);
  }

  /** The `index`-th shared vector bake target, created when first asked for;
   * `textureOptions` sets its sampler, which is fixed at GL allocation. */
  private vectorBakeTarget(
    index: number,
    textureOptions: TextureOptions,
  ): WebGLRenderTarget {
    const targets = this.vectorBakeTargets;
    if (index < targets.length) return targets[index];
    while (targets.length <= index) {
      targets.push(createVectorBakeTarget(this.size, textureOptions));
    }
    this.onFixedGpuBytesChanged?.();
    return targets[index];
  }

  /**
   * Bake each raster layer's overlapping WM tile textures into ONE render
   * target (slot `i` → `renderTargets[i]`), mirroring {@link renderVectorScenes}:
   * every source is a textured quad framed by the Rust-supplied mercator affine
   * `uvOffset`/`uvScale`, so the render target ends up spanning the terrain
   * tile's (Mercator-projected) extent and the composite treats the whole layer
   * as one slot with the terrain-band reprojection — instead of one composite
   * slot per overlapping tile, which overflowed the GPU slot budget on
   * Geographic terrain once 3+ layers were draped. The targets are the
   * tile's own, so a bake stays valid across composites.
   *
   * Sources are drawn coarse-first (ascending `uvScale`): an ancestor fallback
   * covers the whole terrain rect, so painting it first lets the finer tiles
   * overwrite it instead of being buried under coarse texels. The bake is a
   * value-preserving copy (`toneMapped: false`; per-kind color spaces below), so
   * heatmap DEM texels survive it bit-faithfully:
   * - color imagery: source + target declared sRGB — decode at fetch, encode at
   *   write, decode again at the composite fetch: the same linear values the
   *   direct (non-baked) path produced.
   * - elevation heatmap: everything `NoColorSpace` + nearest — raw texels, no
   *   interpolation, so the composite's decode-then-interpolate keeps working.
   */
  renderRasterTiles(
    slots: (RasterBakeSlot | undefined)[],
    renderTargets: (WebGLRenderTarget | undefined)[],
  ): void {
    this.bakeSlotTargets(
      slots,
      (_, i) => renderTargets[i],
      (slot) => () => {
        // Heatmap targets: paint the decoder's no-data color across the whole
        // target first, so regions no source covers decode as "no elevation"
        // (the composite renders them transparent) instead of decoding the
        // cleared black as a height.
        if (slot.isElevationHeatmap && slot.noDataColor) {
          this.drawRasterBakeQuad(
            this.demNoDataUnderlay(slot.noDataColor),
            true,
            [0, 0],
            [1, 1],
          );
        }

        // Coarse-first painter's order: a shared ancestor spans every finer
        // source's rect, so it must not be drawn over them.
        const sources = [...slot.sources].sort(
          (a, b) => a.uvScale[0] - b.uvScale[0],
        );
        for (const source of sources) {
          this.drawRasterBakeQuad(
            source.texture,
            slot.isElevationHeatmap,
            source.uvOffset,
            source.uvScale,
          );
        }
      },
    );
  }

  /**
   * Shared bake loop over a tile's slots: saves/restores the renderer state,
   * owns every target/clear decision, and returns per slot the texture its
   * draw landed in, or null when it has nothing to draw or no target.
   * `prepareSlot` returns the slot's draw closure, or null; `target` hands
   * out the target of slot `index`, and is asked only for a slot that draws,
   * so a slot with nothing to draw touches no target. autoClear stays off so
   * a closure's multiple draws mosaic into one cleared target instead of
   * wiping it.
   *
   * The vector bake targets are shared by every tile, so the textures they
   * return hold this bake only until the next one: the caller composites
   * them in the same synchronous call. WebGL runs a context's commands in the
   * order they are issued, so the composite reads this bake, and the next
   * tile's bake overwrites the targets only after it.
   *
   * Without `via`, the closure draws straight into the slot target (cleared
   * first). With `via` (the shared MSAA intermediate — a lazy getter so it is
   * only ever GL-allocated when something actually draws), the closure draws
   * into the cleared intermediate and the resolved image is copied into the
   * slot target by the full-frame resolve quad, which overwrites every texel
   * (NoBlending), so the slot target itself needs no clear.
   */
  private bakeSlotTargets<S>(
    slots: readonly (S | undefined)[],
    target: (slot: S, index: number) => WebGLRenderTarget | undefined,
    prepareSlot: (slot: S) => (() => void) | null,
    via?: () => WebGLRenderTarget,
  ): (Texture | null)[] {
    const prevTarget = this.renderer.getRenderTarget();
    const prevClear = this.renderer.getClearColor(PREV_CLEAR_COLOR);
    const prevClearAlpha = this.renderer.getClearAlpha();
    const prevAutoClear = this.renderer.autoClear;
    this.renderer.autoClear = false;

    const textures = slots.map((slot, index) => {
      const draw = slot ? prepareSlot(slot) : null;
      if (!slot || !draw) return null;
      const renderTarget = target(slot, index);
      if (!renderTarget) return null;

      if (via) {
        const intermediate = via();
        this.renderer.setRenderTarget(intermediate);
        this.renderer.setClearColor(0x000, 0);
        this.renderer.clear();
        draw();
        this.renderer.setRenderTarget(renderTarget);
        this.drawMsaaResolveQuad(intermediate.texture);
      } else {
        this.renderer.setRenderTarget(renderTarget);
        this.renderer.setClearColor(0x000, 0);
        this.renderer.clear();
        draw();
      }

      renderTarget.texture.needsUpdate = true;
      return renderTarget.texture;
    });

    this.renderer.autoClear = prevAutoClear;
    this.renderer.setRenderTarget(prevTarget);
    this.renderer.setClearColor(prevClear, prevClearAlpha);
    return textures;
  }

  /** Copy a resolved MSAA image into the current render target, dividing
   * coverage back out (see `msaaResolveMaterial`). */
  private drawMsaaResolveQuad(texture: Texture): void {
    this.msaaResolveMaterial.uniforms.map.value = texture;
    this.quadMesh.material = this.msaaResolveMaterial;
    this.renderer.render(this.quadScene, this.quadCamera);
  }

  /**
   * Limit the draws into the bound render target to the texels a source's
   * tile covers, or lift the limit with `null`. The window `uvOffset` /
   * `uvScale` maps the target onto the source's UV, so the tile's `[0, 1]`
   * lands on `(0 − uvOffset) / uvScale … (1 − uvOffset) / uvScale` of the
   * target; edges round to the nearest texel, so neighbouring tiles share
   * their edge without a gap.
   */
  private scissorToSourceTile(
    source: { uvOffset: [number, number]; uvScale: [number, number] } | null,
  ): void {
    const target = this.renderer.getRenderTarget();
    if (!target) return;
    if (source) {
      const [ox, oy] = source.uvOffset;
      const [sx, sy] = source.uvScale;
      const edge = (uv: number, offset: number, scale: number, size: number) =>
        Math.round(Math.min(Math.max((uv - offset) / scale, 0), 1) * size);
      const x0 = edge(0, ox, sx, target.width);
      const x1 = edge(1, ox, sx, target.width);
      const y0 = edge(0, oy, sy, target.height);
      const y1 = edge(1, oy, sy, target.height);
      target.scissor.set(x0, y0, x1 - x0, y1 - y0);
    }
    target.scissorTest = source !== null;
    // three applies a target's scissor when the target is bound.
    this.renderer.setRenderTarget(target);
  }

  /**
   * Frame the shared bake camera on the terrain tile's sub-rect of a source
   * from the mercator affine: meshUv ∈ [0,1] → sourceUv = uvOffset +
   * meshUv·uvScale, source NDC = 2·sourceUv − 1. A source finer than the
   * terrain tile yields a camera wider than [-1, 1], so it draws into only
   * its sub-rect and leaves the rest of the render target transparent.
   */
  private frameBakeCamera(
    uvOffset: [number, number],
    uvScale: [number, number],
  ): OrthographicCamera {
    const [ox, oy] = uvOffset;
    const [sx, sy] = uvScale;
    const camera = this.bakeCamera;
    camera.left = 2 * ox - 1;
    camera.right = 2 * (ox + sx) - 1;
    camera.bottom = 2 * oy - 1;
    camera.top = 2 * (oy + sy) - 1;
    camera.updateProjectionMatrix();
    return camera;
  }

  /** Draw one textured quad into the current render target through the bake
   * camera window — the value-preserving copy described on
   * {@link renderRasterTiles}. */
  private drawRasterBakeQuad(
    texture: Texture,
    isElevationHeatmap: boolean,
    uvOffset: [number, number],
    uvScale: [number, number],
  ): void {
    const material = this.rasterBakeMaterial;
    this.configureRasterBakeSource(texture, isElevationHeatmap);
    // First map assignment flips USE_MAP; later swaps are uniform-only.
    if (material.map === null) material.needsUpdate = true;
    material.map = texture;
    this.renderer.render(
      this.rasterBakeScene,
      this.frameBakeCamera(uvOffset, uvScale),
    );
  }

  /** The cached 1×1 no-data texture, (re)created when the color changes. */
  private demNoDataUnderlay(color: [number, number, number]): DataTexture {
    const key = color.join(",");
    if (!this.demNoDataTexture || this.demNoDataTextureKey !== key) {
      this.demNoDataTexture?.dispose();
      const texture = new DataTexture(
        new Uint8Array([...color, 255]),
        1,
        1,
        RGBAFormat,
        UnsignedByteType,
      );
      texture.needsUpdate = true;
      this.demNoDataTexture = texture;
      this.demNoDataTextureKey = key;
    }
    return this.demNoDataTexture;
  }

  /** Value-preserving sampler settings for a bake source texture (see
   * {@link renderRasterTiles}); idempotent so re-bakes don't re-upload. */
  private configureRasterBakeSource(tex: Texture, isElevationHeatmap: boolean) {
    const colorSpace = isElevationHeatmap ? NoColorSpace : SRGBColorSpace;
    const filter = isElevationHeatmap ? NearestFilter : LinearFilter;
    if (
      tex.colorSpace !== colorSpace ||
      tex.minFilter !== filter ||
      tex.magFilter !== filter ||
      tex.generateMipmaps
    ) {
      tex.colorSpace = colorSpace;
      tex.minFilter = filter;
      tex.magFilter = filter;
      tex.generateMipmaps = false;
      tex.needsUpdate = true;
    }
  }

  // ---------------------------------------------------------------------
  // MRT composite pass
  // ---------------------------------------------------------------------

  /**
   * Run the composite MRT pass for a handle if (and only if) its atlas is
   * dirty. Consumes the dirty flags on success so the next frame skips work
   * unless something marks it dirty again.
   *
   * The pass writes:
   *   color  attachment  = alpha-composited diffuse over N slots
   *   attr   attachment  = the winner's settings row + watermask
   *   normal attachment  = hillshade normal (a = 0 where no hillshade won)
   * and, with them, the settings rows `attr` names (`LayerSettingsTable`).
   *
   * The atlas has the normal attachment iff `withNormal`, which the caller
   * sets when its main shader samples it (see
   * `TileTextureCache.prepareAtlasForBake`). It follows the main shader rather
   * than `features.hasHillshade`, which also needs the hillshade texture to
   * be loaded, so the shape is fixed before that texture arrives.
   *
   * A tile with no active slot and no watermask has nothing to composite: it
   * takes no atlas and gives back the one it holds. Its main shader then
   * samples three's 1×1 all-zero texture for every attachment, which reads
   * as the cleared atlas would: no color over the base, no settings row, no water,
   * no hillshade normal.
   *
   * Returns true when the pass ran, so the atlas the handle holds may have
   * changed.
   */
  runCompositePassIfDirty(
    handle: TileHandle,
    plan: SlotPlan,
    globals: CompositeGlobals,
    features: CompositeFeatures,
    withNormal: boolean,
  ): boolean {
    if (!this.cache.isDirty(handle)) return false;

    // A slot-independent feature can still need the atlas with no active
    // slot. Currently that's watermask only: it samples a per-tile texture
    // and bakes the result into attr.g so water reflection works on tiles
    // that have no raster/vector layers (e.g. open-ocean quantized-mesh).
    if (plan.rasterCount + plan.vectorCount === 0 && !features.hasWatermask) {
      this.cache.dropAtlas(handle);
      this.cache.consumeDirty(handle);
      return true;
    }

    const atlas = this.cache.prepareAtlasForBake(handle, withNormal);
    if (!atlas) return false;

    const settings = this.renderComposite(
      atlas,
      plan,
      globals,
      features,
      withNormal,
    );
    this.cache.getEntry(handle)?.settings.write(settings);

    atlas.color.needsUpdate = true;
    atlas.attr.needsUpdate = true;
    if (atlas.normal) atlas.normal.needsUpdate = true;

    this.cache.consumeDirty(handle);
    return true;
  }

  /**
   * Composite the vector layers of `plan`, baked as pick ids, for the pick
   * render's draw of the tile, whose outputs read the result until
   * {@link endPick}. The atlas is shared, so this runs right before every
   * draw of the tile in a pick render, also when one draws it twice. It
   * reads the layers by single texels, as filtering would mix two ids. The
   * tile's own atlas, settings and dirty reasons stay as they are, so the
   * next frame draws the tile without another composite.
   */
  compositePick(handle: TileHandle, plan: SlotPlan): void {
    const entry = this.cache.getEntry(handle);
    if (!entry) return;
    if (plan.vectorCount === 0) {
      entry.pickAtlas = null;
      return;
    }
    if (!this.pickAtlas) {
      this.pickAtlas = this.atlasFactory(this.size, false);
      this.onFixedGpuBytesChanged?.();
    }
    entry.pickAtlas = this.pickAtlas;
    this.renderComposite(
      this.pickAtlas,
      plan,
      { watermask: null, colorMapTexture: null },
      { hasHillshade: false, hasElevationHeatmap: false, hasWatermask: false },
      false,
      true,
    );
  }

  /** The pick render is over: the tile draws with its own atlas again. */
  endPick(handle: TileHandle): void {
    const entry = this.cache.getEntry(handle);
    if (entry) entry.pickAtlas = undefined;
  }

  /** Render the plan's layers over the whole atlas, reading them by single
   * texels with `nearestTexel`. Returns the settings its `attr` names the
   * rows of. */
  private renderComposite(
    atlas: CompositeAtlas,
    plan: SlotPlan,
    globals: CompositeGlobals,
    features: CompositeFeatures,
    withNormal: boolean,
    nearestTexel = false,
  ): LayerSettings[] {
    const prevTarget = this.renderer.getRenderTarget();
    const prevClear = this.renderer.getClearColor(PREV_CLEAR_COLOR);
    const prevClearAlpha = this.renderer.getClearAlpha();

    const mat = this.getOrCreateMaterial(plan, features, withNormal);

    const settings = this.bindUniforms(mat, plan, globals);
    mat.core.setNearestTexel(nearestTexel);
    this.quadMesh.material = mat.material;

    this.renderer.setRenderTarget(atlas.target);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear();
    this.renderer.render(this.quadScene, this.quadCamera);

    this.renderer.setRenderTarget(prevTarget);
    this.renderer.setClearColor(prevClear, prevClearAlpha);
    return settings;
  }

  private getOrCreateMaterial(
    plan: SlotPlan,
    features: CompositeFeatures,
    withNormal: boolean,
  ): CachedMaterial {
    const numTextures = plan.rasterCount + plan.vectorCount;
    const key = `${numTextures}|${withNormal}|${compositeFeatureKey(features)}`;
    const cached = this.materialCache.get(key);
    if (cached) return cached;

    // 1×1 transparent placeholder. A bare `new Texture()` has no image and
    // triggers a "Texture marked for update but no image data found" warning
    // when three.js tries to upload it.
    const placeholderTexture = new DataTexture(
      new Uint8Array([0, 0, 0, 0]),
      1,
      1,
      RGBAFormat,
      UnsignedByteType,
    );
    placeholderTexture.needsUpdate = true;

    // Build the enhancer chain once and use it for both shader generation and
    // uniform ownership: each active enhancer attaches its own uniform refs and
    // contributes the matching GLSL, so a new expression touches only its module.
    const chain = createCompositeLayerEnhancers(features);
    const core = createCoreUniformMutates(this.mercatorY);

    const uniforms: CompositeUniformTarget = {};
    core.attachUniforms(uniforms, numTextures, placeholderTexture);
    let defines: Record<string, number> = {};
    for (const enhancer of chain) {
      enhancer.attachUniforms?.(uniforms, numTextures, placeholderTexture);
      if (enhancer.defines) defines = { ...defines, ...enhancer.defines };
    }

    const material = new ShaderMaterial({
      glslVersion: GLSL3,
      defines,
      uniforms,
      vertexShader: COMPOSITE_VERTEX_SHADER,
      fragmentShader: buildCompositeFragmentShader(
        numTextures,
        composeCompositeContributions(chain, numTextures),
        withNormal,
      ),
      depthTest: false,
      depthWrite: false,
    });

    const entry: CachedMaterial = {
      material,
      numTextures,
      core,
      chain,
      placeholderTexture,
    };
    this.materialCache.set(key, entry);
    return entry;
  }

  /** Bind the plan's layers to the composite material. Returns the settings
   * its slots' rows index. */
  private bindUniforms(
    mat: CachedMaterial,
    plan: SlotPlan,
    globals: CompositeGlobals,
  ): LayerSettings[] {
    const settings: LayerSettings[] = [];
    // Single pass over the compact slots: the base binds the core uniforms and
    // each active enhancer fills its own per-slot ref for the same slot.
    for (let k = 0; k < mat.numTextures; k++) {
      const layer = plan.slots[k]?.layer;
      const own = layer?.kind === "raster" ? layer.settings : undefined;
      const row = own ? settings.push(own) - 1 : NO_SETTINGS_ROW;
      mat.core.bindSlot(k, layer, row);
      for (const enhancer of mat.chain) enhancer.bindSlot?.(k, layer);
    }
    for (const enhancer of mat.chain) enhancer.bindGlobal?.(globals);
    return settings;
  }

  // ---------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------

  dispose(): void {
    this.cache.disposeAll();
    for (const m of this.materialCache.values()) {
      m.material.dispose();
      m.placeholderTexture.dispose();
    }
    this.materialCache.clear();
    // Also frees the raster-bake quad, which shares this geometry.
    this.quadMesh.geometry.dispose();
    this.rasterBakeMaterial.dispose();
    this.stencilClaimMaterial.dispose();
    this.msaaResolveMaterial.dispose();
    this.msaaBakeTarget?.dispose();
    this.msaaBakeTarget = null;
    for (const target of this.vectorBakeTargets) target.dispose();
    this.vectorBakeTargets.length = 0;
    this.pickAtlas?.dispose();
    this.pickAtlas = null;
    this.demNoDataTexture?.dispose();
    this.demNoDataTexture = null;
  }
}

/** How far past `[0, 1]` a window may reach and still count as inside: the
 * affines come from f32 math in Rust. */
const FRAME_EPSILON = 1e-5;

/** Whether the target shows more than the source tile: its window into the
 * source, `uvOffset`/`uvScale` in the source's UV, reaches past `[0, 1]`. */
function framesPastItsTile({
  uvOffset: [ox, oy],
  uvScale: [sx, sy],
}: {
  uvOffset: [number, number];
  uvScale: [number, number];
}): boolean {
  return (
    ox < -FRAME_EPSILON ||
    oy < -FRAME_EPSILON ||
    ox + sx > 1 + FRAME_EPSILON ||
    oy + sy > 1 + FRAME_EPSILON
  );
}

/** Render the visible strokes of a vector scene, the meshes at
 * `STROKE_RENDER_ORDER` (polylines stroking polygon rings, see
 * `event/feature.ts`), or its other visible meshes, hiding the rest for the
 * draw; nothing when it has none. */
function renderMeshes(
  renderer: WebGLRenderer,
  scene: Scene,
  camera: Camera,
  strokes: boolean,
): void {
  const hidden: Object3D[] = [];
  let drawn = false;
  for (const object of scene.children) {
    if (!object.visible) continue;
    if (object.renderOrder >= STROKE_RENDER_ORDER === strokes) {
      drawn = true;
    } else {
      object.visible = false;
      hidden.push(object);
    }
  }
  if (drawn) renderer.render(scene, camera);
  for (const object of hidden) object.visible = true;
}

/** Clip a vector scene's draws to the texels whose stencil equals `ref`, or
 * lift the clip with `null`. */
const setStencilRef = (scene: Object3D, ref: number | null) => {
  scene.traverse((object) => {
    const material = (object as Partial<Mesh>).material;
    if (!material) return;
    for (const m of Array.isArray(material) ? material : [material]) {
      m.stencilWrite = ref !== null;
      if (ref === null) continue;
      m.stencilFunc = EqualStencilFunc;
      m.stencilRef = ref;
    }
  });
};
