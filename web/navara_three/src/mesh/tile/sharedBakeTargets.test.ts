/**
 * Terrain tiles bake their vector layers into render targets the compositor
 * shares between tiles, and each composite reads what its own call baked;
 * their baked raster layers (Geographic terrain) stay in render targets of
 * their own, re-baked only when the raster inputs change.
 *
 * The tests drive real `TileMesh`es, their drape resolvers and one real
 * `TileTextureCompositor` against a renderer that records, per render
 * target, what the draws left in it: a label per vector source scene
 * (`v:<layer>#<revision>`, `:pick` in a pick render) and per raster source
 * texture (`r:<fragment id>`, `r:nodata` for a heatmap's no-data underlay),
 * which a clear empties and the MSAA resolve copies. The atlas is a fake.
 *
 * Rules checked by the exploration:
 * - freshForThisCall: every vector texture a composite reads belongs to a
 *   target written in the same `onBeforeRender` call, so no other tile's
 *   bake (and no older bake of this tile) shows.
 * - ownRasterTarget: every raster texture a composite reads belongs to a
 *   target no other tile ever wrote.
 * - labelsMatchModel: each composited slot holds what the expectation model
 *   says the tile's slot draws now: for a vector slot the current revision
 *   of each of its sources' scenes that has a mesh, in the render's pick
 *   mode; for a baked raster slot its loaded sources, under the no-data
 *   underlay for a heatmap. The model is main's per-tile targets after
 *   their re-bake gates, written from the resolve rules (one slot per layer
 *   in handed order, capped at the slot budget; a raster slot per ordinal).
 * - undrawnSlotHidden: a vector slot none of whose sources has a scene with
 *   a mesh, and a raster slot without sources, is not composited.
 * - drawnSlotShown: a slot the model draws is composited.
 * - pickEveryDraw: each draw of a tile in a pick render composites its vector
 *   slots, and no raster slot, into the shared pick atlas in the same call,
 *   and the tile's outputs read that atlas, or nothing when no vector slot
 *   draws.
 * - pickKeepsDisplay: a pick render leaves each tile's own atlas, what it
 *   holds, its settings texture and its dirty state as they were.
 *
 * Assumptions, each a guarantee of the real edge:
 * - A texture leaves `loadedTexs` only together with a raster revision bump
 *   whose resolve no longer lists it (Rust bumps on every raster tile
 *   destroy, and its snapshot excludes the destroyed fragments).
 * - A pick render is not followed by the undrawn-tile release; the view
 *   runs that release after its own render only.
 *
 * Faults (each planted by hand in the resolvers or the compositor, then
 * reverted; the PR seed failed on each): a vector bake skipped unless the
 * vector resolver asked for the composite (freshForThisCall), the first
 * tile's raster targets reused by every tile (ownRasterTarget), a raster
 * bake leaving out a slot's last loaded source (labelsMatchModel), a vector
 * slot with nothing drawn shown on the empty texture (undrawnSlotHidden),
 * the second vector slot hidden (drawnSlotShown), the outputs reading the
 * tile's own atlas in a pick render, or a second draw in it not composited
 * (pickEveryDraw), a pick marking the tile dirty (pickKeepsDisplay).
 *
 * The exploration's draped meshes have no pick hooks; that those of the
 * feature meshes ask for no display composite has a test of its own.
 *
 * Main's per-tile targets pass ownRasterTarget, labelsMatchModel and
 * drawnSlotShown on this exploration, fail freshForThisCall (a composite
 * asked for by another reason reads an older vector bake, which is what
 * main does), and fail undrawnSlotHidden (the regression below).
 *
 * Run deeper with `FC_NUM_RUNS=2000 FC_SEED=<n>`.
 */
import * as fc from "fast-check";
import {
  DataTexture,
  Mesh,
  BoxGeometry,
  MeshBasicMaterial,
  RedFormat,
  Texture,
  Vector2,
  WebGLRenderTarget,
  type BufferGeometry,
  type Material,
  type Object3DEventMap,
} from "three";
import { describe, expect, it, vi } from "vitest";

import { TexturizedSceneByTileCoordinates, TileScene } from "../../scene";
import { createTestTileHandler } from "../../test-utils/engine";
import { DEFAULT_LAYER_SETTINGS } from "../../tileTexture/layerSettings";
import type { SlotPlan } from "../../tileTexture/SlotPlanner";
import { TileTextureCompositor } from "../../tileTexture/TileTextureCompositor";
import type { AtlasFactory, CompositeAtlas } from "../../tileTexture/types";
import { BatchedFeatureMesh } from "../batchedFeature";
import { PolygonMesh } from "../polygon";
import { PolylineMesh } from "../polyline";

import { TileMesh } from ".";

// The package barrel pulled in by tile.ts initializes a worker pool at module
// load (os.cpus()), which is unavailable in the test environment. Stub it.
vi.mock("@navaramap/worker", () => ({
  acquireWorkerPool: vi.fn(() => ({
    manager: { total: 1 },
    created: true,
    release: vi.fn(),
  })),
}));

const SIZE = 512;
const MAX_TEXTURES = 8;
/** `numTexturizedVector` for 8 textures: the vector region is [4, 8). */
const VECTOR_SLOTS = 4;
const VECTOR_FROM = MAX_TEXTURES - VECTOR_SLOTS;
/** The raster region's baked slots: a color layer and a heatmap layer. */
const COLOR_SLOT = 0;
const HEATMAP_SLOT = 1;

/** What a render target holds: the labels of what was drawn into it since
 * it was last cleared, and the `onBeforeRender` call that cleared it. */
type Content = { labels: Set<string>; call: number };

/** A tile handle no `onBeforeRender` call has: draws outside every call. */
const NO_TILE = -1n;

/** A renderer that records what each draw leaves in its target. */
function recordingRenderer() {
  const content = new Map<object, Content>();
  const targetOfTexture = new Map<Texture, object>();
  /** The tiles whose calls ever drew into each target. */
  const writers = new Map<object, Set<bigint>>();
  const state = {
    current: null as null | {
      texture?: Texture;
      textures?: Texture[];
      scissorTest?: boolean;
    },
    /** The `onBeforeRender` call running, numbered from 1, and its tile. */
    call: 0,
    tile: NO_TILE,
    pick: false,
    /** Targets drawn into per call. */
    drawn: new Map<number, Set<object>>(),
  };
  const touch = (labels?: Iterable<string>) => {
    const t = state.current;
    if (!t) return;
    let drawn = state.drawn.get(state.call);
    if (!drawn) state.drawn.set(state.call, (drawn = new Set()));
    drawn.add(t);
    let tiles = writers.get(t);
    if (!tiles) writers.set(t, (tiles = new Set()));
    tiles.add(state.tile);
    const c = content.get(t) ?? { labels: new Set<string>(), call: -1 };
    for (const label of labels ?? []) c.labels.add(label);
    content.set(t, c);
  };
  const renderer = {
    autoClear: true,
    getRenderTarget: () => state.current,
    setRenderTarget: (t: typeof state.current) => {
      state.current = t;
      if (!t) return;
      for (const texture of t.textures ?? (t.texture ? [t.texture] : [])) {
        targetOfTexture.set(texture, t);
      }
    },
    getClearColor: <T>(c: T) => c,
    getClearAlpha: () => 1,
    setClearColor: () => {},
    clear: () => {
      const t = state.current;
      if (!t || t.scissorTest) return;
      content.set(t, { labels: new Set(), call: state.call });
      touch();
    },
    render: (scene: { children: unknown[] }) => {
      if (scene instanceof TileScene) {
        touch([
          `v:${scene.layerId}#${scene.revision}${state.pick ? ":pick" : ""}`,
        ]);
        return;
      }
      const material = (scene.children[0] as Mesh | undefined)?.material as
        | {
            uniforms?: { map?: { value: Texture } };
            map?: Texture | null;
            colorWrite?: boolean;
          }
        | undefined;
      if (material?.uniforms?.map) {
        // The MSAA resolve copies its source's image over the target.
        const source = targetOfTexture.get(material.uniforms.map.value);
        const copied = (source && content.get(source)?.labels) ?? [];
        const t = state.current;
        if (t) content.set(t, { labels: new Set(copied), call: state.call });
        touch();
      } else if (material?.map) {
        touch([`r:${material.map.name || "nodata"}`]);
      }
    },
  };
  return { renderer, state, content, targetOfTexture, writers };
}

const fakeAtlasFactory: AtlasFactory = (_size, withNormal): CompositeAtlas => {
  const target = new WebGLRenderTarget(1, 1, { count: withNormal ? 3 : 2 });
  const [color, attr, normal] = target.textures;
  return { target, color, attr, normal: normal ?? null, dispose: vi.fn() };
};

type VectorSource = { layer: string; handle: bigint };
type RasterSource = { ordinal: number; id: string };

/** A view of `count` Geographic terrain tiles sharing one compositor. */
function makeView(count: number) {
  const rec = recordingRenderer();
  const renderer = rec.renderer as unknown as ConstructorParameters<
    typeof TexturizedSceneByTileCoordinates
  >[0];
  const scenes = new TexturizedSceneByTileCoordinates(renderer);
  const compositor = new TileTextureCompositor({
    renderer,
    texturizedSceneByTileCoordinates: scenes,
    mercatorY: createTestTileHandler().mercatorY,
    atlasFactory: fakeAtlasFactory,
  });
  const loadedTexs = new Map<string, Texture>();
  let rasterRevision = 0;
  const vectorSources = new Map<bigint, VectorSource[]>();
  const rasterSources = new Map<bigint, RasterSource[]>();
  const reportDrapeGpuBytes = vi.fn();
  const tileMapByHandle = new Map<bigint, TileMesh>();
  const ctx = {
    texturizedSceneByTileCoordinates: scenes,
    tileTextureCompositor: compositor,
    textureOptions: {
      maxTextures: MAX_TEXTURES,
      additionalTexturesInUse: {},
      minFilter: 1006,
      magFilter: 1006,
      maxAnisotropy: 1,
      useMipmaps: false,
    },
    tileMapByHandle,
    loadedTexs,
    tileHandler: {
      getVectorTileStates: (handle: bigint) =>
        (vectorSources.get(handle) ?? []).map(({ layer, handle }) => ({
          layer_id: layer,
          tile_handle: handle,
          uv_offset: new Float32Array([0, 0]),
          uv_scale: new Float32Array([1, 1]),
          reproject_terrain_lat: new Float32Array([0, 0.1]),
          free: vi.fn(),
        })),
      getRasterTileStates: (handle: bigint) =>
        (rasterSources.get(handle) ?? []).map(({ ordinal, id }) => {
          const [ind, gen] = id.split("_").map(Number);
          return {
            layer_ordinal: ordinal,
            fragment_ind: ind,
            fragment_gen: gen,
            uv_offset: new Float32Array([0, 0]),
            uv_scale: new Float32Array([1, 1]),
            reproject_terrain_lat: new Float32Array([0, 0.1]),
            free: vi.fn(),
          };
        }),
      rasterRevision: () => rasterRevision,
      getTile: () => undefined,
      reportDrapeGpuBytes,
    },
  } as unknown as ConstructorParameters<typeof TileMesh>[0];

  const tiles: TileMesh[] = [];
  for (let i = 0; i < count; i++) {
    const handle = BigInt(i + 1);
    const tile = new TileMesh(ctx, {
      tile_handle: handle,
      globe: { isGeographicTiling: true, free: vi.fn() },
    } as unknown as ConstructorParameters<typeof TileMesh>[1]);
    initSlots(tile);
    tiles.push(tile);
  }

  /** What each composite read, checked against the model by the caller. */
  const composites: {
    handle: bigint;
    call: number;
    pick: boolean;
    layers: { absSlot: number; texture: Texture }[];
  }[] = [];
  const run = compositor.runCompositePassIfDirty.bind(compositor);
  compositor.runCompositePassIfDirty = (handle, plan, ...rest) => {
    composites.push({
      handle,
      call: rec.state.call,
      pick: false,
      layers: layersOf(plan),
    });
    return run(handle, plan, ...rest);
  };
  const runPick = compositor.compositePick.bind(compositor);
  compositor.compositePick = (handle, plan) => {
    composites.push({
      handle,
      call: rec.state.call,
      pick: true,
      layers: layersOf(plan),
    });
    runPick(handle, plan);
  };

  return {
    tiles,
    compositor,
    scenes,
    loadedTexs,
    rec,
    composites,
    reportDrapeGpuBytes,
    vectorSources,
    rasterSources,
    /** Hand vector sources to tile `i`, listing it in `vector_drape_changed`. */
    handVector(i: number, sources: VectorSource[]) {
      vectorSources.set(tiles[i].handle, sources);
      tiles[i].markVectorDrapeSourcesChanged();
    },
    /** Resolve raster sources for tile `i`, bumping the raster revision. */
    handRaster(i: number, sources: RasterSource[]) {
      rasterSources.set(tiles[i].handle, sources);
      rasterRevision++;
    },
    loadTexture(id: string) {
      const texture = new Texture();
      texture.name = id;
      loadedTexs.set(id, texture);
      rasterRevision++;
    },
    /** A destroyed raster tile: its texture leaves the index and every
     * resolve, with a revision bump. */
    unloadTexture(id: string) {
      loadedTexs.delete(id);
      for (const [handle, sources] of rasterSources) {
        rasterSources.set(
          handle,
          sources.filter((s) => s.id !== id),
        );
      }
      rasterRevision++;
    },
    /** Render tile `i` in a call of its own, as three does before its draw. */
    render(i: number) {
      rec.state.call++;
      rec.state.tile = tiles[i].handle;
      (
        tiles[i] as unknown as { _onBeforeRender: () => void }
      )._onBeforeRender();
    },
    /** The undrawn-tile release the view runs after each render. */
    afterFrame() {
      for (const tile of tiles) tile.releaseDrapeGpuMemoryUnlessDrawn();
    },
  };
}

function layersOf(plan: SlotPlan) {
  const layers: { absSlot: number; texture: Texture }[] = [];
  for (const slot of plan.slots) {
    if (slot.layer) {
      const { absSlot, texture } = slot.layer;
      if (texture) layers.push({ absSlot, texture });
    }
  }
  return layers;
}

/** The per-slot material arrays `setupTextures` builds from Rust's material:
 * two shown fragment-less raster slots, a color layer and a heatmap, and
 * the vector region. */
function initSlots(tile: TileMesh) {
  const ud = tile.material.userData;
  ud.uPickable = { value: 0 };
  ud.textures = { value: new Array(MAX_TEXTURES).fill(null) };
  ud.shows = { value: new Array(MAX_TEXTURES).fill(0) };
  ud.colors = { value: [] };
  ud.opacities = { value: [] };
  ud.layerUvOffset = {
    value: Array.from({ length: MAX_TEXTURES }, () => new Vector2()),
  };
  ud.layerUvScale = {
    value: Array.from({ length: MAX_TEXTURES }, () => new Vector2(1, 1)),
  };
  ud.isHillshades = { value: new Array(MAX_TEXTURES).fill(false) };
  ud.isElevationHeatmaps = {
    value: Array.from({ length: MAX_TEXTURES }, (_, i) => i === HEATMAP_SLOT),
  };
  ud.shows.value[COLOR_SLOT] = 1;
  ud.shows.value[HEATMAP_SLOT] = 1;
  syncMaterialSlots(tile);
}

function syncMaterialSlots(tile: TileMesh) {
  const t = tile as unknown as {
    rasterDrape: { syncMaterialSlots(f: (string | null)[]): void };
    vectorDrape: { syncMaterialSlots(): void };
  };
  t.rasterDrape.syncMaterialSlots([null, null]);
  t.vectorDrape.syncMaterialSlots();
}

/** A mesh drawn into a vector bake. */
function drapedMesh() {
  return new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
}

type PickableDrapedMesh = Mesh<
  BufferGeometry,
  Material,
  Object3DEventMap & { needsUpdate: object }
> &
  Pick<
    BatchedFeatureMesh,
    "needsUpdate" | "onAfterPicking" | "onBeforePicking"
  >;

/** A feature mesh with its real pick hooks, over a stand-in for the material
 * `setupMaterial` builds from Rust's. */
function pickableDrapedMesh(FeatureMesh: unknown): PickableDrapedMesh {
  const material = new MeshBasicMaterial();
  material.userData.uPickable = { value: 0 };
  const mesh = new (
    FeatureMesh as new (...args: unknown[]) => PickableDrapedMesh
  )(
    ...(FeatureMesh === BatchedFeatureMesh
      ? [new BoxGeometry(1, 1, 1), material]
      : [{}]),
  );
  Object.assign(mesh, {
    _enhancedMaterial: {
      update: () => {},
      states: () => ({ width: 2 }),
      mutates: () => ({
        setPickingCoord: () => {},
        water: { waves: () => undefined },
      }),
    },
  });
  for (const [key, value] of Object.entries(DEFAULT_LAYER_SETTINGS)) {
    Object.defineProperty(mesh, key, { value });
  }
  return mesh;
}

/** The labels the model says tile `handle`'s slot `absSlot` draws now, or
 * undefined when the slot draws nothing. */
function expectedLabels(
  view: ReturnType<typeof makeView>,
  handle: bigint,
  absSlot: number,
): Set<string> | undefined {
  const pick = view.rec.state.pick ? ":pick" : "";
  if (absSlot >= VECTOR_FROM) {
    // One slot per layer in handed order, capped at the slot budget.
    const layers: string[] = [];
    for (const { layer } of view.vectorSources.get(handle) ?? []) {
      if (!layers.includes(layer) && layers.length < VECTOR_SLOTS) {
        layers.push(layer);
      }
    }
    const layer = layers[absSlot - VECTOR_FROM];
    if (layer === undefined) return undefined;
    const labels = new Set<string>();
    for (const source of view.vectorSources.get(handle) ?? []) {
      if (source.layer !== layer) continue;
      const scene = view.scenes.findSceneByLayerId(source.handle, layer);
      if (scene && !scene.removed && scene.children.length > 0) {
        labels.add(`v:${layer}#${scene.revision}${pick}`);
      }
    }
    return labels.size > 0 ? labels : undefined;
  }
  if (absSlot !== COLOR_SLOT && absSlot !== HEATMAP_SLOT) return undefined;
  // A raster has nothing to pick.
  if (view.rec.state.pick) return undefined;
  const ordinal = absSlot === COLOR_SLOT ? 0 : 1;
  const sources = (view.rasterSources.get(handle) ?? []).filter(
    (s) => s.ordinal === ordinal,
  );
  if (sources.length === 0) return undefined;
  const labels = new Set<string>(absSlot === HEATMAP_SLOT ? ["r:nodata"] : []);
  for (const { id } of sources) {
    if (view.loadedTexs.has(id)) labels.add(`r:${id}`);
  }
  return labels;
}

/** Check the composite `composite` (the last one, by default) against the
 * rules; returns the violations, each starting with its rule's name. */
function checkComposite(
  view: ReturnType<typeof makeView>,
  composite = view.composites[view.composites.length - 1],
): string[] {
  const violations: string[] = [];
  const shown = new Set<number>();
  for (const { absSlot, texture } of composite.layers) {
    shown.add(absSlot);
    const target = view.rec.targetOfTexture.get(texture);
    const content = target && view.rec.content.get(target);
    if (absSlot >= VECTOR_FROM) {
      if (!content || content.call !== composite.call) {
        violations.push(
          `freshForThisCall: tile ${composite.handle} slot ${absSlot} read a target written in call ${content?.call}, not ${composite.call}`,
        );
      }
    } else {
      const tiles = [...((target && view.rec.writers.get(target)) ?? [])];
      if (tiles.length !== 1 || tiles[0] !== composite.handle) {
        violations.push(
          `ownRasterTarget: tile ${composite.handle} slot ${absSlot} read a target the tiles [${tiles}] wrote`,
        );
      }
    }
    const expected = expectedLabels(view, composite.handle, absSlot);
    const actual = [...(content?.labels ?? [])].sort();
    if (
      expected !== undefined &&
      actual.join() !== [...expected].sort().join()
    ) {
      violations.push(
        `labelsMatchModel: tile ${composite.handle} slot ${absSlot} holds [${actual}], expected [${[...expected].sort()}]`,
      );
    }
  }
  for (let absSlot = 0; absSlot < MAX_TEXTURES; absSlot++) {
    const expected = expectedLabels(view, composite.handle, absSlot);
    if (expected === undefined && shown.has(absSlot)) {
      violations.push(
        `undrawnSlotHidden: tile ${composite.handle} composited slot ${absSlot}, which draws nothing`,
      );
    }
    if (expected !== undefined && !shown.has(absSlot)) {
      violations.push(
        `drawnSlotShown: tile ${composite.handle} left out slot ${absSlot}`,
      );
    }
  }
  return violations;
}

/** Check the outputs tile `i` is drawn with in a pick render, right after its
 * `onBeforeRender` call, against pickEveryDraw. */
function checkPickOutputs(
  view: ReturnType<typeof makeView>,
  i: number,
): string[] {
  const { handle } = view.tiles[i];
  const { call } = view.rec.state;
  const composite = view.composites[view.composites.length - 1];
  if (!composite?.pick || composite.call !== call) {
    return [`pickEveryDraw: tile ${handle} was drawn without a pick composite`];
  }
  const entry = view.compositor.cache.getEntry(handle);
  const { color, attr } = entry?.outputs ?? {};
  if (composite.layers.length === 0) {
    return color === null && attr === null
      ? []
      : [
          `pickEveryDraw: tile ${handle} has nothing to pick but reads an atlas`,
        ];
  }
  const target = color && view.rec.targetOfTexture.get(color);
  return target &&
    target !== entry?.atlas?.target &&
    attr === (target as WebGLRenderTarget).textures[1] &&
    view.rec.content.get(target)?.call === call
    ? []
    : [
        `pickEveryDraw: tile ${handle} reads no atlas composited in call ${call}`,
      ];
}

/** What a pick render must leave as it was, per tile. */
function displayState(view: ReturnType<typeof makeView>) {
  return view.tiles.map(({ handle }) => {
    const entry = view.compositor.cache.getEntry(handle);
    const atlas = entry?.atlas?.target;
    return [
      atlas,
      atlas && view.rec.content.get(atlas)?.call,
      entry?.outputs.color,
      entry?.settings.texture,
      entry?.settings.texture?.version,
      [...(entry?.dirty ?? [])].join(),
    ];
  });
}

/** Whether `object` holds a render target in one of its own fields. */
function ownsRenderTarget(object: object): boolean {
  return Object.values(object).some(
    (v) =>
      v instanceof WebGLRenderTarget ||
      (Array.isArray(v) && v.some((x) => x instanceof WebGLRenderTarget)),
  );
}

/** A settings texture of up to 8 vector layers. */
const SETTINGS_BYTES = 8 * 3 * 16;
const ATLAS_BYTES = SIZE * SIZE * 4 * 2;
const TARGET_BYTES = SIZE * SIZE * 4;
/** The MSAA bake target: 4× color and depth-stencil, resolve texture and
 * its depth-stencil (see `TileTextureCompositor.fixedGpuBytes`). */
const MSAA_BYTES = SIZE * SIZE * 4 * 10;

describe("TileMesh drape bakes into the compositor's shared targets", () => {
  /** The targets call `call` drew into, but the MSAA target and the atlas. */
  const bakeTargets = (view: ReturnType<typeof makeView>, call: number) =>
    [...(view.rec.state.drawn.get(call) ?? [])].filter((t) => {
      const target = t as { samples?: number; textures?: unknown[] };
      return !target.samples && (target.textures?.length ?? 1) === 1;
    });
  const isRaster = (view: ReturnType<typeof makeView>, target: object) =>
    view.tiles.some((tile) =>
      (
        tile as unknown as { rasterDrape: { renderTargets: unknown[] } }
      ).rasterDrape.renderTargets.includes(target),
    );

  it("bakes each drawn vector slot into a target another tile's bake reuses, and each raster slot into a target of its own tile", () => {
    const view = makeView(2);
    view.scenes.add(10n, "a", drapedMesh(), 0);
    view.scenes.add(11n, "a", drapedMesh(), 0);
    view.handVector(0, [{ layer: "a", handle: 10n }]);
    view.handVector(1, [{ layer: "a", handle: 11n }]);
    view.loadTexture("1_0");
    view.loadTexture("2_0");
    view.handRaster(0, [{ ordinal: 0, id: "1_0" }]);
    view.handRaster(1, [{ ordinal: 0, id: "2_0" }]);

    // Each composite read what its own call baked: checked before the next
    // call bakes over it.
    view.render(0);
    expect(checkComposite(view)).toEqual([]);
    view.render(1);
    expect(checkComposite(view)).toEqual([]);

    // Each call drew a vector and a raster slot: the vector one into the
    // same target, the raster one into its tile's own.
    const [first, second] = [1, 2].map((call) => bakeTargets(view, call));
    const vector = (targets: object[]) =>
      targets.filter((t) => !isRaster(view, t));
    const raster = (targets: object[]) =>
      targets.filter((t) => isRaster(view, t));
    expect(vector(first)).toHaveLength(1);
    expect(vector(second)).toEqual(vector(first));
    expect(raster(first)).toHaveLength(1);
    expect(raster(second)).toHaveLength(1);
    expect(raster(second)[0]).not.toBe(raster(first)[0]);
    for (const tile of view.tiles) {
      const t = tile as unknown as {
        vectorDrape: object;
        rasterDrape: { liveRenderTargetCount(): number };
      };
      expect(ownsRenderTarget(t.vectorDrape)).toBe(false);
      expect(t.rasterDrape.liveRenderTargetCount()).toBe(1);
    }
  });

  it("bakes a tile's vector slots again in every composite, keeps its raster bake, and neither bakes nor composites without a dirty reason", () => {
    const view = makeView(2);
    view.scenes.add(10n, "a", drapedMesh(), 0);
    view.handVector(0, [{ layer: "a", handle: 10n }]);
    view.loadTexture("1_0");
    view.handRaster(0, [{ ordinal: 0, id: "1_0" }]);
    view.render(0);
    const rasterTarget = bakeTargets(view, 1).find((t) => isRaster(view, t));
    // Another tile's bake overwrites the shared targets.
    view.scenes.add(11n, "a", drapedMesh(), 0);
    view.handVector(1, [{ layer: "a", handle: 11n }]);
    view.render(1);

    // The hillshade arriving composites the first tile again: it bakes its
    // vector slots in that call, not reading the second tile's, and reads
    // its raster bake as it stands.
    view.compositor.markDirty(1n, "hillshade");
    view.render(0);

    expect(view.composites).toHaveLength(3);
    expect(checkComposite(view)).toEqual([]);
    expect(bakeTargets(view, 3)).not.toContain(rasterTarget);
    expect(rasterTarget && view.rec.content.get(rasterTarget)?.call).toBe(1);

    const before = view.composites.length;
    const drawnBefore = view.rec.state.drawn.size;
    for (let i = 0; i < 60; i++) {
      view.render(0);
      view.render(1);
    }
    expect(view.composites.length - before).toBe(0);
    expect(view.rec.state.drawn.size - drawnBefore).toBe(0);
  });

  it("bakes no raster drape again on material updates, picks or vector changes, and composites nothing for the frame after a pick", () => {
    const view = makeView(1);
    view.scenes.add(10n, "a", drapedMesh(), 0);
    view.handVector(0, [{ layer: "a", handle: 10n }]);
    view.loadTexture("1_0");
    view.handRaster(0, [{ ordinal: 0, id: "1_0" }]);
    view.render(0);
    view.render(0);
    const raster = vi.spyOn(view.compositor, "renderRasterTiles");
    const vector = vi.spyOn(view.compositor, "renderVectorScenes");
    const tile = view.tiles[0];
    const bakes = () => {
      const counts = [raster.mock.calls.length, vector.mock.calls.length];
      raster.mockClear();
      vector.mockClear();
      return counts;
    };

    // A tile activation during camera motion: `updateMaterial` resets the
    // textures, derives the same slots, forces a vector re-bind and
    // repaints.
    for (let k = 0; k < 5; k++) {
      tile.material.userData.textures.value.fill(null);
      syncMaterialSlots(tile);
      (
        tile as unknown as { vectorDrape: { invalidate(): void } }
      ).vectorDrape.invalidate();
      view.compositor.markDirty(1n, "material");
      view.compositor.markDirty(1n, "texture-binding");
      view.render(0);
      expect(checkComposite(view)).toEqual([]);
    }
    const afterMaterial = bakes();
    for (let k = 0; k < 5; k++) {
      tile.onBeforePicking();
      view.rec.state.pick = true;
      view.render(0);
      expect(checkComposite(view)).toEqual([]);
      tile.onAfterPicking();
      view.rec.state.pick = false;
      const composites = view.composites.length;
      view.render(0);
      expect(view.composites).toHaveLength(composites);
    }
    const afterPicks = bakes();
    for (let k = 0; k < 5; k++) {
      view.scenes.markDirty(10n, "a");
      view.render(0);
      expect(checkComposite(view)).toEqual([]);
    }
    const afterVectorChanges = bakes();

    // [raster bakes, vector bakes]
    expect([afterMaterial, afterPicks, afterVectorChanges]).toEqual([
      [0, 5],
      [0, 5],
      [0, 5],
    ]);
  });

  it("reports the atlas, the settings texture and the raster drape targets, and the shared vector targets and the MSAA target as fixed memory", () => {
    const view = makeView(1);
    view.scenes.add(10n, "a", drapedMesh(), 0);
    view.scenes.add(10n, "b", drapedMesh(), 1);
    view.handVector(0, [
      { layer: "a", handle: 10n },
      { layer: "b", handle: 10n },
    ]);
    view.loadTexture("1_0");
    view.handRaster(0, [{ ordinal: 0, id: "1_0" }]);

    view.render(0);

    expect(view.reportDrapeGpuBytes).toHaveBeenLastCalledWith(
      1n,
      ATLAS_BYTES + SETTINGS_BYTES + TARGET_BYTES,
    );
    expect(view.compositor.fixedGpuBytes()).toBe(2 * TARGET_BYTES + MSAA_BYTES);
  });

  it("gives each draw of a tile in a pick render the tile's own ids, also when the render draws it twice, and its display back after", () => {
    const view = makeView(3);
    for (const [i, handle] of [10n, 11n].entries()) {
      view.scenes.add(handle, "a", drapedMesh(), 0);
      view.handVector(i, [{ layer: "a", handle }]);
    }
    // The third tile drapes a raster only.
    view.loadTexture("1_0");
    view.handRaster(2, [{ ordinal: 0, id: "1_0" }]);
    for (const i of [0, 1, 2]) view.render(i);
    const before = displayState(view);
    const reported = view.reportDrapeGpuBytes.mock.calls.length;

    view.rec.state.pick = true;
    for (const tile of view.tiles) tile.onBeforePicking();
    for (const i of [0, 1, 2, 0, 1, 2]) {
      view.render(i);
      expect(checkPickOutputs(view, i)).toEqual([]);
      expect(checkComposite(view)).toEqual([]);
    }
    for (const tile of view.tiles) tile.onAfterPicking();
    view.rec.state.pick = false;

    expect(displayState(view)).toEqual(before);
    expect(view.reportDrapeGpuBytes).toHaveBeenCalledTimes(reported);
    // One pick atlas for the three tiles, beside the vector target.
    expect(view.compositor.fixedGpuBytes()).toBe(
      TARGET_BYTES + MSAA_BYTES + ATLAS_BYTES,
    );
  });

  it.each([
    ["a polygon", PolygonMesh],
    ["a polyline", PolylineMesh],
    ["another batched feature", BatchedFeatureMesh],
  ])(
    "composites nothing for the frame after a pick that also stages the draped mesh, %s",
    (_name, FeatureMesh) => {
      const view = makeView(1);
      const mesh = pickableDrapedMesh(FeatureMesh);
      view.scenes.add(10n, "a", mesh, 0);
      // As `processFeatureAdded` does for a texturized feature: a change of
      // the mesh bakes and composites its tiles again.
      mesh.addEventListener("needsUpdate", () => {
        view.scenes.markDirty(10n, "a");
      });
      view.handVector(0, [{ layer: "a", handle: 10n }]);
      view.render(0);
      const display = () => view.composites.filter((c) => !c.pick).length;
      expect(display()).toBe(1);

      // `PickHelper` stages every pickable, the meshes in tile scenes too.
      mesh.onBeforePicking();
      view.tiles[0].onBeforePicking();
      view.render(0);
      mesh.onAfterPicking();
      view.tiles[0].onAfterPicking();
      view.render(0);

      expect(view.composites).toHaveLength(2);
      expect(display()).toBe(1);

      // The listener is live: a real change composites once more.
      mesh.needsUpdate();
      view.render(0);
      expect(display()).toBe(2);
    },
  );

  it("does not count a pick as a drawn frame", () => {
    const view = makeView(1);
    view.scenes.add(10n, "a", drapedMesh(), 0);
    view.handVector(0, [{ layer: "a", handle: 10n }]);
    view.render(0);
    view.afterFrame();

    view.tiles[0].onBeforePicking();
    view.render(0);
    view.tiles[0].onAfterPicking();
    // The next frame does not draw the tile.
    view.afterFrame();

    expect(view.compositor.outputsGpuBytes(1n)).toBe(0);
  });

  it("takes no atlas for a tile with nothing to composite and no watermask, and reports none", () => {
    const view = makeView(1);
    // No raster slot is shown: the tile has nothing to composite.
    view.tiles[0].material.userData.shows.value.fill(0);

    view.render(0);

    expect(view.composites).toHaveLength(1);
    expect(view.compositor.outputsGpuBytes(1n)).toBe(0);
    expect(view.compositor.cache.getEntry(1n)?.outputs.color).toBeNull();
    expect(view.reportDrapeGpuBytes).not.toHaveBeenCalled();
  });

  it("gives the atlas back once the tile's last layer goes", () => {
    const view = makeView(1);
    view.tiles[0].material.userData.shows.value.fill(0);
    view.scenes.add(10n, "a", drapedMesh(), 0);
    view.handVector(0, [{ layer: "a", handle: 10n }]);
    view.render(0);
    expect(view.compositor.outputsGpuBytes(1n)).toBe(
      ATLAS_BYTES + SETTINGS_BYTES,
    );

    view.handVector(0, []);
    view.render(0);

    expect(view.compositor.outputsGpuBytes(1n)).toBe(0);
    expect(view.compositor.cache.pooledCount).toBe(1);
    expect(view.reportDrapeGpuBytes).toHaveBeenLastCalledWith(1n, 0);
  });

  it("keeps an atlas for a tile with only a watermask", () => {
    const view = makeView(1);
    view.tiles[0].material.userData.shows.value.fill(0);
    view.tiles[0].userData.watermask = {
      texture: new DataTexture(new Uint8Array([255]), 1, 1, RedFormat),
    };

    view.render(0);

    expect(view.compositor.outputsGpuBytes(1n)).toBe(ATLAS_BYTES);
  });
});

type Action =
  | { kind: "HandVector"; tile: number; sources: VectorSource[] }
  /** Hands the source (`handle`, `layer`) to the tile along with what it
   * drapes already, giving its scene a mesh first when `mesh` is set. */
  | {
      kind: "Drape";
      tile: number;
      layer: string;
      handle: bigint;
      mesh: boolean;
    }
  /** A repaint for `reason`, then a frame drawing only that tile. */
  | { kind: "Repaint"; tile: number; reason: "hillshade" | "watermask" }
  | { kind: "HandRaster"; tile: number; sources: RasterSource[] }
  | { kind: "Load"; id: string }
  | { kind: "Unload"; id: string }
  | {
      kind: "Scene";
      handle: bigint;
      layer: string;
      op: "add" | "remove" | "dirty";
    }
  | { kind: "Dirty"; tile: number; reason: "hillshade" | "watermask" }
  | { kind: "Material"; tile: number }
  | { kind: "Frame"; drawn: number[]; pick: boolean };

const TILES = 3;
const tileIndex = fc.integer({ min: 0, max: TILES - 1 });
const vectorHandles = [10n, 11n];
// One more layer than the slot budget, so a handed layer is dropped at times.
const layers = ["a", "b", "c", "d", "e"];
const fragmentIds = ["1_0", "2_0", "3_0", "4_0"];
const vectorSource = fc.record({
  layer: fc.constantFrom(...layers),
  handle: fc.constantFrom(...vectorHandles),
});
const rasterSource = fc.record({
  ordinal: fc.integer({ min: 0, max: 1 }),
  id: fc.constantFrom(...fragmentIds),
});
const action: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("Drape" as const),
      tile: tileIndex,
      layer: fc.constantFrom(...layers),
      handle: fc.constantFrom(...vectorHandles),
      mesh: fc.oneof(
        { weight: 4, arbitrary: fc.constant(true) },
        { weight: 1, arbitrary: fc.constant(false) },
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("Repaint" as const),
      tile: tileIndex,
      reason: fc.constantFrom("hillshade" as const, "watermask" as const),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("HandVector" as const),
      tile: tileIndex,
      sources: fc.array(vectorSource, { maxLength: 6 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("HandRaster" as const),
      tile: tileIndex,
      sources: fc.array(rasterSource, { maxLength: 4 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("Load" as const),
      id: fc.constantFrom(...fragmentIds),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("Unload" as const),
      id: fc.constantFrom(...fragmentIds),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("Scene" as const),
      handle: fc.constantFrom(...vectorHandles),
      layer: fc.constantFrom(...layers),
      op: fc.constantFrom("add" as const, "remove" as const, "dirty" as const),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("Dirty" as const),
      tile: tileIndex,
      reason: fc.constantFrom("hillshade" as const, "watermask" as const),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("Material" as const),
      tile: tileIndex,
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("Frame" as const),
      drawn: fc.oneof(
        fc.shuffledSubarray([0, 1, 2]),
        fc.shuffledSubarray([0, 1, 2], { minLength: TILES }),
      ),
      pick: fc.boolean(),
    }),
  },
);

/** States a run reached, for the reachability check. */
type Reached =
  | "vectorComposited"
  | "colorComposited"
  | "heatmapComposited"
  | "pickComposited"
  | "pickDrewNothing"
  | "forcedComposite"
  | "sharedTargetOverwritten"
  | "rasterBakeKept"
  | "releasedRedrawn"
  | "undrawnSlotLeftOut"
  | "nothingToComposite";

function explore(actions: Action[], reached: Set<Reached>): string[] {
  const view = makeView(TILES);
  const violations: string[] = [];
  // Meshes added per (handle, layer), so a removal takes a real one.
  const meshes = new Map<string, Mesh[]>();
  const released = new Set<number>();
  // Tiles with a repaint asked for by a reason other than their vector
  // inputs since their last composite, and what their vector slots drew in
  // it.
  const forced = new Set<number>();
  const vectorDrawn = new Map<number, string>();
  const vectorLabels = (i: number) =>
    Array.from({ length: VECTOR_SLOTS }, (_, j) => [
      ...(expectedLabels(view, view.tiles[i].handle, VECTOR_FROM + j) ?? []),
    ]).join("|");
  const frame = (drawn: number[], pick: boolean) => {
    view.rec.state.pick = pick;
    const display = pick ? displayState(view) : undefined;
    if (pick) {
      for (const tile of view.tiles) tile.onBeforePicking();
    }
    // A shared target another tile baked earlier in this frame.
    const bakedThisFrame = new Set<object>();
    // A pick render draws the terrain again for the draped meshes' depth.
    for (const i of pick ? [...drawn, ...drawn] : drawn) {
      const composites = view.composites.length;
      view.render(i);
      if (pick) violations.push(...checkPickOutputs(view, i));
      if (view.composites.length === composites) continue;
      const composite = view.composites[view.composites.length - 1];
      violations.push(...checkComposite(view, composite));
      if (composite.layers.length === 0) {
        reached.add(pick ? "pickDrewNothing" : "nothingToComposite");
      }
      if (!pick && released.delete(i)) reached.add("releasedRedrawn");
      const vector = composite.layers.some((l) => l.absSlot >= VECTOR_FROM);
      if (!pick) {
        if (forced.has(i) && vectorDrawn.get(i) === vectorLabels(i) && vector) {
          reached.add("forcedComposite");
        }
        forced.delete(i);
        vectorDrawn.set(i, vectorLabels(i));
      }
      for (const { absSlot, texture } of composite.layers) {
        if (absSlot >= VECTOR_FROM) reached.add("vectorComposited");
        if (absSlot === COLOR_SLOT) reached.add("colorComposited");
        if (absSlot === HEATMAP_SLOT) reached.add("heatmapComposited");
        if (pick) reached.add("pickComposited");
        const target = view.rec.targetOfTexture.get(texture);
        if (target && bakedThisFrame.has(target)) {
          reached.add("sharedTargetOverwritten");
        }
        // A raster bake an earlier call wrote, read again as it stands.
        const call = target && view.rec.content.get(target)?.call;
        if (absSlot < VECTOR_FROM && call !== composite.call) {
          reached.add("rasterBakeKept");
        }
      }
      const handle = view.tiles[i].handle;
      const handedLayers = new Set(
        (view.vectorSources.get(handle) ?? []).map((s) => s.layer),
      );
      for (let j = 0; j < Math.min(handedLayers.size, VECTOR_SLOTS); j++) {
        if (expectedLabels(view, handle, VECTOR_FROM + j) === undefined) {
          reached.add("undrawnSlotLeftOut");
        }
      }
      for (const { texture } of composite.layers) {
        const target = view.rec.targetOfTexture.get(texture);
        if (target) bakedThisFrame.add(target);
      }
    }
    if (pick) {
      for (const tile of view.tiles) tile.onAfterPicking();
      view.rec.state.pick = false;
      displayState(view).forEach((state, i) => {
        if (state.some((value, k) => value !== display?.[i][k])) {
          violations.push(`pickKeepsDisplay: tile ${view.tiles[i].handle}`);
        }
      });
    } else {
      for (let i = 0; i < TILES; i++) {
        if (!drawn.includes(i)) released.add(i);
      }
      view.afterFrame();
    }
  };
  for (const a of actions) {
    switch (a.kind) {
      case "HandVector":
        view.handVector(a.tile, a.sources);
        break;
      case "Drape": {
        const key = `${a.handle}|${a.layer}`;
        const list = meshes.get(key) ?? [];
        if (a.mesh && list.length === 0) {
          const mesh = drapedMesh();
          view.scenes.add(a.handle, a.layer, mesh, 0);
          list.push(mesh);
          meshes.set(key, list);
        }
        const handle = view.tiles[a.tile].handle;
        view.handVector(a.tile, [
          ...(view.vectorSources.get(handle) ?? []),
          { layer: a.layer, handle: a.handle },
        ]);
        break;
      }
      case "HandRaster":
        view.handRaster(a.tile, a.sources);
        break;
      case "Load":
        view.loadTexture(a.id);
        break;
      case "Unload":
        view.unloadTexture(a.id);
        break;
      case "Scene": {
        const key = `${a.handle}|${a.layer}`;
        const list = meshes.get(key) ?? [];
        if (a.op === "add") {
          const mesh = drapedMesh();
          view.scenes.add(a.handle, a.layer, mesh, 0);
          list.push(mesh);
        } else if (a.op === "remove") {
          const mesh = list.pop();
          if (mesh) view.scenes.removeMesh(a.handle, a.layer, mesh);
        } else {
          view.scenes.markDirty(a.handle, a.layer);
        }
        meshes.set(key, list);
        break;
      }
      case "Dirty":
        view.compositor.markDirty(view.tiles[a.tile].handle, a.reason);
        forced.add(a.tile);
        break;
      case "Material": {
        // `updateMaterial`: textures reset and re-derived, then a forced
        // re-bind and a repaint.
        const tile = view.tiles[a.tile];
        tile.material.userData.textures.value.fill(null);
        syncMaterialSlots(tile);
        (
          tile as unknown as { vectorDrape: { invalidate(): void } }
        ).vectorDrape.invalidate();
        view.compositor.markDirty(tile.handle, "material");
        view.compositor.markDirty(tile.handle, "texture-binding");
        break;
      }
      case "Frame":
        frame(a.drawn, a.pick);
        break;
      case "Repaint":
        view.compositor.markDirty(view.tiles[a.tile].handle, a.reason);
        forced.add(a.tile);
        frame([a.tile], false);
        break;
    }
  }
  return violations;
}

const PR_SEED = 20261217;
const runs = Number(process.env.FC_NUM_RUNS ?? 128);
const seed = Number(process.env.FC_SEED ?? PR_SEED);

describe("Shared drape bake targets under random sequences", () => {
  it("composites only what the tile baked in the same call, as main's per-tile targets would hold it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const counts = new Map<Reached, number>();
    try {
      await fc.assert(
        fc.property(
          fc.array(action, { minLength: 8, maxLength: 40, size: "max" }),
          (actions) => {
            const reached = new Set<Reached>();
            const violations = explore(actions, reached);
            for (const state of reached) {
              counts.set(state, (counts.get(state) ?? 0) + 1);
            }
            expect(violations).toEqual([]);
          },
        ),
        { seed, numRuns: runs },
      );
    } finally {
      warn.mockRestore();
    }
    // Reachability: an invariant over a state no case reaches proves nothing.
    const report = Object.fromEntries(counts);
    console.info("shared bake target exploration reached", report);
    for (const state of [
      "vectorComposited",
      "colorComposited",
      "heatmapComposited",
      "pickComposited",
      "pickDrewNothing",
      "forcedComposite",
      "sharedTargetOverwritten",
      "rasterBakeKept",
      "releasedRedrawn",
      "undrawnSlotLeftOut",
      "nothingToComposite",
    ] satisfies Reached[]) {
      expect(
        counts.get(state) ?? 0,
        `reached ${state} in ${runs} runs`,
      ).toBeGreaterThanOrEqual(Math.max(1, Math.floor(runs / 16)));
    }
  });
});

describe("regressions", () => {
  it("leaves out a vector slot whose layer stopped draping the tile after a pick", () => {
    // A pick forces the next bake by forgetting the bake inputs; with no
    // layer left, the empty slot set matched them and nothing unbound the
    // slot, which kept a disposed target.
    const reached = new Set<Reached>();
    expect(
      explore(
        [
          { kind: "Drape", tile: 0, layer: "a", handle: 10n, mesh: true },
          { kind: "Frame", drawn: [0], pick: true },
          { kind: "HandVector", tile: 0, sources: [] },
          { kind: "Frame", drawn: [0], pick: false },
        ],
        reached,
      ).filter((v) => v.startsWith("undrawnSlotHidden")),
    ).toEqual([]);
  });
});
