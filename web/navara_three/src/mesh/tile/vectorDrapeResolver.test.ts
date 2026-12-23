import {
  BoxGeometry,
  LinearFilter,
  Mesh,
  MeshBasicMaterial,
  Texture,
  type WebGLRenderer,
} from "three";
import { describe, expect, it, vi } from "vitest";

import { TexturizedSceneByTileCoordinates, type TileScene } from "../../scene";
import { DrapeLineRebakeTurns } from "../../tileTexture/drapeLineScale";
import {
  DEFAULT_LAYER_SETTINGS,
  type LayerSettings,
} from "../../tileTexture/layerSettings";
import type { WaterWaves } from "../../water/waterState";
import { PolygonMesh } from "../polygon";
import { PolylineMesh } from "../polyline";

import {
  VectorDrapeResolver,
  type VectorDrapeHost,
} from "./vectorDrapeResolver";

// The package barrel, reached through the draped mesh classes, starts a
// worker pool at module load (os.cpus()), which the test environment lacks.
vi.mock("@navaramap/worker", () => ({
  acquireWorkerPool: vi.fn(() => ({
    manager: { total: 1 },
    created: true,
    release: vi.fn(),
  })),
}));

/** A source Rust hands over: the WM vector tile `handle` backing `layer`. */
type Source = {
  layer: string;
  handle: bigint;
  uvOffset?: [number, number];
  uvScale?: [number, number];
  /** The terrain's `[south, north]` band, on Geographic terrain. */
  reproject?: [number, number];
};

/** The wasm `VectorTileState` of a handed source. */
function vectorTileState({
  layer,
  handle,
  uvOffset = [0, 0],
  uvScale = [1, 1],
  reproject = undefined,
}: Source) {
  return {
    layer_id: layer,
    tile_handle: handle,
    uv_offset: new Float32Array(uvOffset),
    uv_scale: new Float32Array(uvScale),
    reproject_terrain_lat: new Float32Array(reproject ?? []),
    free: vi.fn(),
  };
}

function polygonMesh(): Mesh {
  return new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
}

/** A draped mesh whose bake follows the view's zoom, as a polyline's. */
function lineMesh(): Mesh {
  return Object.assign(polygonMesh(), { drapeZoomDependent: true });
}

/** A resolver on WebMercator terrain whose view has no zoom yet, so only
 * a change of its slots or their scenes asks for a bake: it marks the
 * atlas dirty, and the tile's composite bakes. */
function makeResolver({ slots = 4 }: { slots?: number } = {}) {
  const scenes = new TexturizedSceneByTileCoordinates({} as WebGLRenderer);
  const renderVectorScenes = vi.fn((..._args: unknown[]): unknown[] => []);
  const markDirty = vi.fn();
  let handed: Source[] = [];
  const material = {
    userData: {
      textures: { value: [] },
      shows: { value: [] },
      colors: { value: [] },
      opacities: { value: [] },
    },
  };
  const resolver = new VectorDrapeResolver({
    handle: 100n,
    tileHandler: {
      getVectorTileStates: () => handed.map(vectorTileState),
    },
    compositor: {
      renderVectorScenes,
      markDirty,
      lineZoom: undefined,
      lineRebakes: new DrapeLineRebakeTurns(),
    },
    texturizedScenes: scenes,
    textureOptions: {
      maxAnisotropy: 1,
      minFilter: LinearFilter,
      magFilter: LinearFilter,
      useMipmaps: false,
      maxTextures: 2 * slots,
    },
    drapeRtSize: 4,
    isGeographicTiling: false,
    numTexturizedVector: slots,
    texturizedSceneIndexFrom: slots,
    material: () => material,
    screenSize: () => 1,
  } as unknown as VectorDrapeHost);
  return {
    resolver,
    scenes,
    /** Hand `sources` over as Rust does, listing the tile in
     * `vector_drape_changed`. */
    handOver(...sources: Source[]) {
      handed = sources;
      resolver.markSourcesChanged();
    },
    /** The bakes the resolver asked for: the times it marked the atlas
     * dirty, each with the reason of a vector change. */
    dirtyMarks: () => {
      for (const call of markDirty.mock.calls) {
        expect(call).toEqual([100n, "vector-revision"]);
      }
      return markDirty.mock.calls.length;
    },
    material,
    renderVectorScenes,
  };
}

/** Give every (layer, tile) of `sources` a scene with one polygon. */
function addScenes(
  scenes: TexturizedSceneByTileCoordinates,
  sources: readonly Source[],
) {
  for (const { layer, handle } of sources) {
    if (!scenes.findSceneByLayerId(handle, layer)) {
      scenes.add(handle, layer, polygonMesh(), 0);
    }
  }
}

const a1: Source = { layer: "a", handle: 1n };
const a2: Source = { layer: "a", handle: 2n };
const b1: Source = { layer: "b", handle: 1n };
const b2: Source = { layer: "b", handle: 2n };

// Faults planted by hand in `vectorDrapeResolver.ts`, `BakeInputs`
// (`drapeResolver.ts`) and `scene.ts`, and the tests here or in
// `scene.test.ts` that failed on each:
// - one bake input left out (layer id, tile handle, each uv value, revision,
//   mesh count), only a slot's first source compared, a shorter set not
//   counted as a change, values never stored, `clear` forcing a bake of the
//   empty set, a forced re-bake not clearing (`invalidate`,
//   `syncMaterialSlots`): the example for that input or step, and the
//   property for each but the layer id;
// - NaN never matching or matching any number, `Object.is` for -0: the NaN
//   and -0 examples and the property;
// - a scene's revision counted per scene, or a new scene's not taken from
//   the cache's counter: the examples of a scene created again and
//   `scene.test.ts`;
// - `markDirty` counting per scene: `scene.test.ts` (deleted tile);
// - the prune path not bumping: none, as the pruned scene is unreachable and
//   the scene created after it takes a new revision.
describe("VectorDrapeResolver re-bake requests", () => {
  it("marks the atlas dirty for the handed slots on the first update, then not again while nothing changes", () => {
    const { resolver, scenes, handOver, dirtyMarks } = makeResolver();
    addScenes(scenes, [a1]);
    handOver(a1);

    resolver.update();
    expect(dirtyMarks()).toBe(1);

    resolver.update();
    handOver(a1);
    resolver.update();
    resolver.update();
    expect(dirtyMarks()).toBe(1);
  });

  it("marks nothing while no layer drapes the tile, even after a forced re-bake", () => {
    const { resolver, handOver, dirtyMarks } = makeResolver();

    resolver.update();
    handOver();
    resolver.update();
    resolver.invalidate();
    resolver.update();
    resolver.syncMaterialSlots();
    resolver.update();

    expect(dirtyMarks()).toBe(0);
  });

  it.each<[string, Source[], Source[]]>([
    ["a layer starts draping", [a1], [a1, b2]],
    ["a layer stops draping", [a1, b2], [a1]],
    ["the layers swap slots", [a1, b2], [b2, a1]],
    ["a layer gains a source", [a1], [a1, a2]],
    ["a layer loses a source", [a1, a2], [a1]],
    ["another layer takes the slot", [a1], [b1]],
    ["the source moves to another tile", [a1], [a2]],
    ["the source's uv offset x changes", [a1], [{ ...a1, uvOffset: [0.5, 0] }]],
    ["the source's uv offset y changes", [a1], [{ ...a1, uvOffset: [0, 0.5] }]],
    ["the source's uv scale x changes", [a1], [{ ...a1, uvScale: [0.5, 1] }]],
    ["the source's uv scale y changes", [a1], [{ ...a1, uvScale: [1, 0.5] }]],
    ["a uv value becomes NaN", [a1], [{ ...a1, uvOffset: [NaN, 0] }]],
    ["a NaN uv value becomes a number", [{ ...a1, uvScale: [NaN, 1] }], [a1]],
  ])("marks the atlas dirty once when %s", (_, before, after) => {
    const { resolver, scenes, handOver, dirtyMarks } = makeResolver();
    addScenes(scenes, [...before, ...after]);
    handOver(...before);
    resolver.update();
    expect(dirtyMarks()).toBe(1);

    handOver(...after);
    resolver.update();
    expect(dirtyMarks()).toBe(2);

    resolver.update();
    expect(dirtyMarks()).toBe(2);
  });

  it.each<[string, Source, Source]>([
    [
      "a uv value stays NaN",
      { ...a1, uvOffset: [NaN, 0] },
      { ...a1, uvOffset: [NaN, 0] },
    ],
    ["a uv value turns from 0 to -0", a1, { ...a1, uvOffset: [-0, 0] }],
    [
      "a uv value turns from -0 to 0",
      { ...a1, uvScale: [1, -0] },
      { ...a1, uvScale: [1, 0] },
    ],
  ])("does not mark the atlas dirty when %s", (_, before, after) => {
    const { resolver, scenes, handOver, dirtyMarks } = makeResolver();
    addScenes(scenes, [a1]);
    handOver(before);
    resolver.update();

    handOver(after);
    resolver.update();
    resolver.update();

    expect(dirtyMarks()).toBe(1);
  });

  // A source with a scene differs from another by the scene's revision,
  // which no other scene shares; without scenes only the layer id and the
  // tile handle tell them apart.
  it.each<[string, Source[], Source[]]>([
    ["another layer takes the slot", [a1], [b1]],
    ["the source moves to another tile", [a1], [a2]],
  ])(
    "marks the atlas dirty once when %s before any scene arrives",
    (_, before, after) => {
      const { resolver, handOver, dirtyMarks } = makeResolver();
      handOver(...before);
      resolver.update();

      handOver(...after);
      resolver.update();
      resolver.update();

      expect(dirtyMarks()).toBe(2);
    },
  );

  it("marks the atlas dirty once when a scene's revision changes", () => {
    const { resolver, scenes, handOver, dirtyMarks } = makeResolver();
    addScenes(scenes, [a1]);
    handOver(a1);
    resolver.update();

    scenes.markDirty(1n, "a");
    resolver.update();
    resolver.update();

    expect(dirtyMarks()).toBe(2);
  });

  it("marks the atlas dirty once when a scene's mesh count changes at the same revision", () => {
    const { resolver, scenes, handOver, dirtyMarks } = makeResolver();
    addScenes(scenes, [a1]);
    handOver(a1);
    resolver.update();

    scenes.findSceneByLayerId(1n, "a")?.add(polygonMesh());
    resolver.update();
    resolver.update();

    expect(dirtyMarks()).toBe(2);
  });

  it("marks the atlas dirty once when the scene of a later slot's later source changes", () => {
    const { resolver, scenes, handOver, dirtyMarks } = makeResolver();
    addScenes(scenes, [a1, b1, b2]);
    handOver(a1, b1, b2);
    resolver.update();

    scenes.markDirty(2n, "b");
    resolver.update();
    resolver.update();

    expect(dirtyMarks()).toBe(2);
  });

  it("marks the atlas dirty once when a source's scene appears", () => {
    const { resolver, scenes, handOver, dirtyMarks } = makeResolver();
    handOver(a1);
    resolver.update();
    expect(dirtyMarks()).toBe(1);

    scenes.add(1n, "a", polygonMesh(), 0);
    resolver.update();
    resolver.update();

    expect(dirtyMarks()).toBe(2);
  });

  it("marks the atlas dirty once when a source's scene disappears", () => {
    const { resolver, scenes, handOver, dirtyMarks } = makeResolver();
    const polygon = polygonMesh();
    scenes.add(1n, "a", polygon, 0);
    handOver(a1);
    resolver.update();

    scenes.removeMesh(1n, "a", polygon);
    expect(scenes.findSceneByLayerId(1n, "a")).toBeUndefined();
    resolver.update();
    resolver.update();

    expect(dirtyMarks()).toBe(2);
  });

  it.each([
    ["by another polygon", polygonMesh, polygonMesh],
    ["by a line", polygonMesh, lineMesh],
    ["by a polygon", lineMesh, polygonMesh],
  ])(
    "marks the atlas dirty once when a scene's only mesh is replaced %s between two renders",
    (_, before, after) => {
      const { resolver, scenes, handOver, dirtyMarks } = makeResolver();
      const old = before();
      scenes.add(1n, "a", old, 0);
      handOver(a1);
      resolver.update();

      // The last mesh leaving prunes the scene; the next one arrives in a
      // new scene with the old one's mesh count.
      scenes.removeMesh(1n, "a", old);
      scenes.add(1n, "a", after(), 0);
      resolver.update();
      resolver.update();

      expect(dirtyMarks()).toBe(2);
    },
  );

  it("marks the atlas dirty once when a tile's scenes are deleted and one is created again between two renders", () => {
    const { resolver, scenes, handOver, dirtyMarks } = makeResolver();
    scenes.add(1n, "a", polygonMesh(), 0);
    handOver(a1);
    resolver.update();

    scenes.delete(1n);
    scenes.add(1n, "a", polygonMesh(), 0);
    resolver.update();
    resolver.update();

    expect(dirtyMarks()).toBe(2);
  });

  it.each<[string, (resolver: VectorDrapeResolver) => void]>([
    ["invalidate", (r) => r.invalidate()],
    ["syncMaterialSlots", (r) => r.syncMaterialSlots()],
  ])(
    "marks the atlas dirty for the unchanged slots once after %s",
    (_, force) => {
      const { resolver, scenes, handOver, dirtyMarks } = makeResolver();
      addScenes(scenes, [a1, b2]);
      handOver(a1, b2);
      resolver.update();

      force(resolver);
      resolver.update();
      resolver.update();

      expect(dirtyMarks()).toBe(2);
    },
  );
});

describe("VectorDrapeResolver layer settings", () => {
  const SETTINGS: LayerSettings = {
    reflectivity: 0.1,
    roughness: 0.2,
    shininess: 30,
    specularStrength: 0.4,
    specular: true,
    emissiveColor: 0x123456,
    emissiveIntensity: 6,
    effectIdsMask: 7,
    waveExaggeration: 0.8,
    water: {} as WaterWaves,
  };
  /** `mesh` with the getters its enhancer would back answering `values`. */
  const withValues = <M extends Mesh>(
    mesh: M,
    { water, ...values }: Partial<LayerSettings>,
  ): M => {
    for (const [key, value] of Object.entries({
      ...values,
      waterWaves: water,
    })) {
      Object.defineProperty(mesh, key, { value });
    }
    return mesh;
  };

  it("hands a polygon layer's own settings and a line layer's emissive and effects", () => {
    const { resolver, scenes, handOver, renderVectorScenes } = makeResolver();
    const ctx = {} as ConstructorParameters<typeof PolygonMesh>[0];
    scenes.add(
      1n,
      "a",
      withValues(new PolygonMesh(ctx, "a") as unknown as Mesh, SETTINGS),
      0,
    );
    const { emissiveColor, emissiveIntensity, effectIdsMask } = SETTINGS;
    const own = { emissiveColor, emissiveIntensity, effectIdsMask };
    scenes.add(
      1n,
      "b",
      withValues(new PolylineMesh(ctx) as unknown as Mesh, own),
      0,
    );
    handOver(a1, b1);
    resolver.update();
    renderVectorScenes.mockReturnValue([new Texture(), new Texture()]);
    resolver.bake();

    // The vector region starts at slot 4.
    expect(resolver.layerSettings(4)).toEqual(SETTINGS);
    expect(resolver.layerSettings(5)).toEqual({
      ...DEFAULT_LAYER_SETTINGS,
      ...own,
    });

    // A slot the next bake draws nothing for has none.
    renderVectorScenes.mockReturnValue([null, new Texture()]);
    resolver.bake();
    expect(resolver.layerSettings(4)).toBeUndefined();
  });
});

describe("VectorDrapeResolver bake", () => {
  it("bakes every slot in one call and shows a slot on its texture only when the bake drew it", () => {
    const { resolver, scenes, handOver, material, renderVectorScenes } =
      makeResolver();
    addScenes(scenes, [a1, b2]);
    handOver(a1, b2);
    resolver.update();
    const drawn = new Texture();
    renderVectorScenes.mockReturnValue([drawn, null]);

    resolver.bake();

    expect(renderVectorScenes).toHaveBeenCalledOnce();
    const [slots, , options] = renderVectorScenes.mock.lastCall ?? [];
    expect((slots as { layerId: string }[]).map((s) => s.layerId)).toEqual([
      "a",
      "b",
    ]);
    expect(options).toEqual({ lineTexelsPerPixel: 1 });
    // The vector region is [4, 8): the drawn slot shows its bake, the rest
    // hide on the shared empty texture.
    const { shows, textures } = material.userData as unknown as {
      shows: { value: number[] };
      textures: { value: (Texture | undefined)[] };
    };
    expect(shows.value.slice(4, 8)).toEqual([1, 0, 0, 0]);
    expect(textures.value[4]).toBe(drawn);
    expect(textures.value[5]).toBeDefined();
    expect(textures.value[5]).not.toBe(drawn);
  });

  it("bakes pick ids without MSAA, returns the drawn slots as layers and leaves the material as the display bake bound it", () => {
    const { resolver, scenes, handOver, material, renderVectorScenes } =
      makeResolver();
    addScenes(scenes, [a1, b2]);
    handOver(a1, { ...b2, reproject: [0.25, 0.5] });
    resolver.update();
    renderVectorScenes.mockReturnValue([new Texture(), new Texture()]);
    resolver.bake();
    const bound = () =>
      Object.values(material.userData).map(({ value }) => [...value]);
    const before = bound();
    const drawn = new Texture();
    renderVectorScenes.mockReturnValue([null, drawn]);

    const layers = resolver.bakePick();

    expect(renderVectorScenes.mock.lastCall?.[2]).toEqual({
      antialias: false,
      lineTexelsPerPixel: 1,
    });
    // The vector region starts at slot 4; the second slot drew. The settings
    // give its texels a row, which the main shader takes for pickable.
    expect(layers).toMatchObject([
      {
        region: "vector",
        absSlot: 5,
        texture: drawn,
        opacity: 1,
        settings: DEFAULT_LAYER_SETTINGS,
        reproject: [0.25, 0.5],
      },
    ]);
    expect(bound()).toEqual(before);
  });

  it("picks the sources handed over since the last frame, which then still re-bakes the display", () => {
    const { resolver, scenes, handOver, dirtyMarks, renderVectorScenes } =
      makeResolver();
    addScenes(scenes, [a1, b2]);
    handOver(a1);
    resolver.update();
    handOver(b2);
    renderVectorScenes.mockReturnValue([null]);

    resolver.bakePick();

    const [slots] = renderVectorScenes.mock.lastCall ?? [];
    expect((slots as Slot[]).map((s) => s.layerId)).toEqual(["b"]);
    expect(dirtyMarks()).toBe(1);
    resolver.update();
    expect(dirtyMarks()).toBe(2);
  });
});

/** The slots the resolver reads; see `VectorSlot`. */
type Slot = {
  layerId: string;
  sources: {
    tileHandle: bigint;
    uvOffset: [number, number];
    uvScale: [number, number];
  }[];
};

/**
 * The resolver's re-bake inputs written out as one string: every slot's
 * layer and sources, each source's tile handle, uv offset and scale and its
 * scene's revision and mesh count, and whether a scene draws lines. The
 * resolver asks for a re-bake exactly when this string changes from the last update's,
 * or, after a forced re-bake, when it is not "". Numbers compare as their
 * strings do: NaN matches NaN, and -0 matches 0.
 */
function stringSignature(
  slots: readonly Slot[],
  scenes: TexturizedSceneByTileCoordinates,
): string {
  let zoomDependent = false;
  const slotsSig = slots
    .map((slot) => {
      const sourceSig = slot.sources
        .map((s) => {
          const scene = scenes.findSceneByLayerId(s.tileHandle, slot.layerId);
          if (scene?.hasZoomDependentMesh) zoomDependent = true;
          return `${s.tileHandle}@${s.uvOffset[0]},${s.uvOffset[1]},${s.uvScale[0]},${s.uvScale[1]}#${scene?.revision ?? -1}:${scene?.children.length ?? 0}`;
        })
        .join(",");
      return `${slot.layerId}[${sourceSig}]`;
    })
    .join("|");
  return zoomDependent ? `${slotsSig}~lines` : slotsSig;
}

/** A seeded generator of floats in [0, 1) (mulberry32). */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("VectorDrapeResolver re-bake requests against the string signature", () => {
  it("marks the atlas dirty on an update exactly when the string signature changed or a re-bake was forced, and whenever a draped scene was replaced by another", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const random = seededRandom(0x5eed);
    const pick = <T>(values: readonly T[]): T =>
      values[Math.floor(random() * values.length)];
    const layers = ["a", "b", "c"];
    const handles = [1n, 2n, 3n];
    // NaN and -0 among the uv values, which `!==` and `Object.is` compare
    // unlike their strings.
    const offsets = [0, -0, 0.5, NaN];
    const scales = [1, 0.5, -0, NaN];
    const probes = {
      bakes: 0,
      skips: 0,
      forcedEmpty: 0,
      lineOnly: 0,
      lineChanges: 0,
      nanKept: 0,
      signedZeroSwaps: 0,
      rebuilds: 0,
    };
    const mismatches: string[] = [];

    for (let run = 0; run < 150; run++) {
      // Two slots for three layers: the third is dropped at times.
      const { resolver, scenes, handOver, dirtyMarks } = makeResolver({
        slots: 2,
      });
      const meshes: { handle: bigint; layer: string; mesh: Mesh }[] = [];
      let handed: Source[] = [];
      // The scene and its mesh count of each draped `<handle>|<layer>` at
      // the last update.
      let draped = new Map<string, { scene: TileScene; count: number }>();
      let last = "";
      let forced = false;
      for (let step = 0; step < 60; step++) {
        const op = Math.floor(random() * 12);
        const handle = pick(handles);
        const layer = pick(layers);
        if (op === 0) {
          handed = Array.from({ length: Math.floor(random() * 5) }, () => ({
            layer: pick(layers),
            handle: pick(handles),
            uvOffset: [pick(offsets), pick(offsets)],
            uvScale: [pick(scales), pick(scales)],
          }));
          handOver(...handed);
        } else if (op === 1 && handed.length > 0) {
          // The same sources again, with at most one value of one changed.
          const i = Math.floor(random() * handed.length);
          const { uvOffset = [0, 0], uvScale = [1, 1] } = handed[i];
          const offset: [number, number] = [...uvOffset];
          const scale: [number, number] = [...uvScale];
          const field = Math.floor(random() * 7);
          if (field === 2) offset[0] = pick(offsets);
          if (field === 3) offset[1] = pick(offsets);
          if (field === 4) scale[0] = pick(scales);
          if (field === 5) scale[1] = pick(scales);
          for (const [a, b] of [
            [uvOffset[0], offset[0]],
            [uvOffset[1], offset[1]],
            [uvScale[0], scale[0]],
            [uvScale[1], scale[1]],
          ]) {
            if (a === b && !Object.is(a, b)) probes.signedZeroSwaps++;
          }
          const source = { ...handed[i], uvOffset: offset, uvScale: scale };
          if (field === 0) source.layer = pick(layers);
          if (field === 1) source.handle = pick(handles);
          handed = handed.map((s, j) => (j === i ? source : s));
          handOver(...handed);
        } else if (op === 2) {
          const mesh = random() < 0.5 ? polygonMesh() : lineMesh();
          mesh.visible = random() < 0.8;
          scenes.add(handle, layer, mesh, 0);
          meshes.push({ handle, layer, mesh });
        } else if (op === 3 && meshes.length > 0) {
          const [removed] = meshes.splice(
            Math.floor(random() * meshes.length),
            1,
          );
          scenes.removeMesh(removed.handle, removed.layer, removed.mesh);
        } else if (op === 4) {
          scenes.markDirty(handle, layer);
        } else if (op === 5) {
          scenes.findSceneByLayerId(handle, layer)?.add(polygonMesh());
        } else if (op === 6) {
          // A handed source's scene loses its meshes and gets one: when it
          // had one, the scene is pruned and created again with one mesh.
          const source = handed.length > 0 ? pick(handed) : { handle, layer };
          for (let i = meshes.length - 1; i >= 0; i--) {
            const { handle, layer, mesh } = meshes[i];
            if (handle !== source.handle || layer !== source.layer) continue;
            scenes.removeMesh(handle, layer, mesh);
            meshes.splice(i, 1);
          }
          const mesh = random() < 0.5 ? polygonMesh() : lineMesh();
          scenes.add(source.handle, source.layer, mesh, 0);
          meshes.push({ handle: source.handle, layer: source.layer, mesh });
        } else if (op === 7) {
          const force = Math.floor(random() * 3);
          if (force === 0) resolver.invalidate();
          if (force === 1) resolver.syncMaterialSlots();
          // A pick bake asks for no display bake.
          if (force === 2) {
            resolver.bakePick();
          } else {
            last = "";
            forced = true;
          }
        } else {
          const before = dirtyMarks();
          resolver.update();
          const slots = (resolver as unknown as { vectorSlots: Slot[] })
            .vectorSlots;
          const signature = stringSignature(slots, scenes);
          const expected = signature !== last;
          if (expected) probes.bakes++;
          else probes.skips++;
          if (forced && signature === "") probes.forcedEmpty++;
          if (!expected && signature.includes("NaN")) probes.nanKept++;
          if (
            expected &&
            last.endsWith("~lines") !== signature.endsWith("~lines") &&
            last.replace(/~lines$/, "") === signature.replace(/~lines$/, "")
          ) {
            probes.lineOnly++;
          }
          if (
            expected &&
            last.endsWith("~lines") !== signature.endsWith("~lines")
          ) {
            probes.lineChanges++;
          }
          if (dirtyMarks() - before !== (expected ? 1 : 0)) {
            mismatches.push(
              `run ${run}, step ${step}: ${dirtyMarks() - before}`,
            );
          }
          // A draped scene replaced by another re-bakes, whatever the string
          // says.
          const current = new Map<
            string,
            { scene: TileScene; count: number }
          >();
          for (const slot of slots) {
            for (const { tileHandle } of slot.sources) {
              const scene = scenes.findSceneByLayerId(tileHandle, slot.layerId);
              if (!scene) continue;
              const count = scene.children.length;
              current.set(`${tileHandle}|${slot.layerId}`, { scene, count });
            }
          }
          for (const [key, now] of current) {
            const was = draped.get(key);
            if (!was || was.scene === now.scene) continue;
            if (was.count === now.count) probes.rebuilds++;
            if (dirtyMarks() - before !== 1) {
              mismatches.push(`run ${run}, step ${step}: ${key} replaced`);
            }
          }
          draped = current;
          last = signature;
          forced = false;
        }
      }
    }

    expect(mismatches).toEqual([]);
    // Each kind of decision was reached.
    expect(probes.bakes).toBeGreaterThan(100);
    expect(probes.skips).toBeGreaterThan(100);
    expect(probes.forcedEmpty).toBeGreaterThan(0);
    // Every change of a scene takes a new revision, so the line flag never
    // changes alone.
    expect(probes.lineOnly).toBe(0);
    expect(probes.lineChanges).toBeGreaterThan(0);
    expect(probes.rebuilds).toBeGreaterThan(0);
    expect(probes.nanKept).toBeGreaterThan(0);
    expect(probes.signedZeroSwaps).toBeGreaterThan(0);
  });
});
