import * as fc from "fast-check";
import {
  LinearFilter,
  NearestFilter,
  NoColorSpace,
  SRGBColorSpace,
  type Texture,
  Vector4,
  type WebGLRenderTarget,
} from "three";
import { describe, expect, it, vi } from "vitest";

import {
  BakedRasterDrapeResolver,
  type RasterDrapeHost,
} from "./rasterDrapeResolver";

/** A raster tile Rust resolves for the baked layer `ordinal`: the fragment
 * `<ind>_<gen>` framed by `uvOffset`/`uvScale`. */
type Source = {
  ordinal: number;
  ind: number;
  gen?: number;
  uvOffset?: [number, number];
  uvScale?: [number, number];
};

/** The fragment id that keys a source's texture in `loadedTexs`. */
const fragmentId = ({ ind, gen = 0 }: Source) => `${ind}_${gen}`;

/** The wasm `RasterTileState` of a resolved source. */
function rasterTileState({
  ordinal,
  ind,
  gen = 0,
  uvOffset = [0, 0],
  uvScale = [1, 1],
}: Source) {
  return {
    layer_ordinal: ordinal,
    fragment_ind: ind,
    fragment_gen: gen,
    uv_offset: new Float32Array(uvOffset),
    uv_scale: new Float32Array(uvScale),
    reproject_terrain_lat: new Float32Array([]),
    free: vi.fn(),
  };
}

/**
 * A resolver whose material has `slots` raster slots, all baked
 * (fragment-less) until `syncMaterialSlots` says otherwise, and whose
 * resolve hands over `sources`, none of whose textures is loaded.
 */
function makeResolver({
  slots = 1,
  sources = [{ ordinal: 0, ind: 1 }],
}: { slots?: number; sources?: Source[] } = {}) {
  const textures: (Texture | null)[] = Array.from(
    { length: slots },
    () => null,
  );
  const userData = {
    textures: { value: textures },
    isHillshades: { value: [] as boolean[] },
    isElevationHeatmaps: { value: [] as boolean[] },
    elevationRGBScalersAndBoundaries: {
      value: Array.from({ length: slots }, () => new Vector4(0, 0, 0, 0)),
    },
  };
  const material = { userData };
  let handed = sources;
  let revision = 0;
  const loadedTexs = new Map<string, Texture>();
  const getRasterTileStates = vi.fn(() => handed.map(rasterTileState));
  const renderRasterTiles =
    vi.fn<RasterDrapeHost["compositor"]["renderRasterTiles"]>();
  const resolver = new BakedRasterDrapeResolver({
    handle: 1n,
    tileHandler: { rasterRevision: () => revision, getRasterTileStates },
    compositor: { renderRasterTiles, markDirty: vi.fn() },
    loadedTexs,
    textureOptions: {
      maxAnisotropy: 1,
      minFilter: LinearFilter,
      magFilter: LinearFilter,
      useMipmaps: false,
      maxTextures: 2 * slots + 2,
    },
    drapeRtSize: 512,
    texturizedSceneIndexFrom: slots,
    material: () => material,
    reportDrapeGpuBytes: vi.fn(),
  } as unknown as RasterDrapeHost);
  /** The material sync `setupTextures` runs; a fragment id backs a slot
   * directly, so only the slots without one are baked. */
  const syncMaterialSlots = (
    fragments: (string | null)[] = Array.from({ length: slots }, () => null),
  ) => resolver.syncMaterialSlots(fragments);
  syncMaterialSlots();
  return {
    resolver,
    textures,
    userData,
    loadedTexs,
    getRasterTileStates,
    renderRasterTiles,
    syncMaterialSlots,
    /** Resolve `sources` as Rust does, bumping the raster revision. */
    handOver(...next: Source[]) {
      handed = next;
      revision++;
    },
    load(...loaded: Source[]) {
      for (const s of loaded) loadedTexs.set(fragmentId(s), {} as Texture);
    },
    unload(...unloaded: Source[]) {
      for (const s of unloaded) loadedTexs.delete(fragmentId(s));
    },
    bakes: () => renderRasterTiles.mock.calls.length,
  };
}

describe("BakedRasterDrapeResolver.release", () => {
  it("frees the render targets and unbinds their slots", () => {
    const { resolver, textures } = makeResolver();
    resolver.update();
    expect(resolver.liveRenderTargetCount()).toBe(1);

    resolver.release();

    expect(resolver.liveRenderTargetCount()).toBe(0);
    expect(textures[0]).toBeNull();
  });

  it("allocates no render target on a material sync before the next update", () => {
    const { resolver, syncMaterialSlots } = makeResolver();
    resolver.update();
    resolver.release();

    syncMaterialSlots();

    expect(resolver.liveRenderTargetCount()).toBe(0);
  });

  it("bakes the resolved slots again on the next update without resolving them again", () => {
    const { resolver, textures, getRasterTileStates, renderRasterTiles } =
      makeResolver();
    resolver.update();
    resolver.release();

    resolver.update();

    expect(resolver.liveRenderTargetCount()).toBe(1);
    expect(textures[0]).not.toBeNull();
    expect(renderRasterTiles).toHaveBeenCalledTimes(2);
    expect(getRasterTileStates).toHaveBeenCalledTimes(1);
  });
});

describe("BakedRasterDrapeResolver kind flip", () => {
  it("bakes a layer that flips between color and heatmap into a new target of its kind, and disposes the old one", () => {
    const {
      resolver,
      textures,
      userData,
      renderRasterTiles,
      syncMaterialSlots,
    } = makeResolver();
    const target = () =>
      (resolver as unknown as { renderTargets: WebGLRenderTarget[] })
        .renderTargets[0];
    resolver.update();
    const color = target();
    expect(color.texture).toMatchObject({ colorSpace: SRGBColorSpace });

    // The layer becomes a heatmap (`updateLayer`): a value-preserving target.
    const disposeColor = vi.spyOn(color, "dispose");
    userData.isElevationHeatmaps.value[0] = true;
    syncMaterialSlots();
    resolver.update();
    const heatmap = target();
    expect(heatmap).not.toBe(color);
    expect(disposeColor).toHaveBeenCalledOnce();
    expect(heatmap.texture).toMatchObject({
      colorSpace: NoColorSpace,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      generateMipmaps: false,
    });
    expect(textures[0]).toBe(heatmap.texture);

    // And back to color.
    const disposeHeatmap = vi.spyOn(heatmap, "dispose");
    userData.isElevationHeatmaps.value[0] = false;
    syncMaterialSlots();
    resolver.update();
    expect(target()).not.toBe(heatmap);
    expect(disposeHeatmap).toHaveBeenCalledOnce();
    expect(target().texture).toMatchObject({ colorSpace: SRGBColorSpace });
    expect(textures[0]).toBe(target().texture);

    // Each flip bakes its layer once, as its new kind.
    expect(
      renderRasterTiles.mock.calls.map(
        ([slots]) =>
          (slots as { isElevationHeatmap: boolean }[])[0].isElevationHeatmap,
      ),
    ).toEqual([false, true, false]);
    expect(resolver.liveRenderTargetCount()).toBe(1);
  });
});

const s1: Source = { ordinal: 0, ind: 1 };
const s2: Source = { ordinal: 0, ind: 2 };

describe("BakedRasterDrapeResolver no-data underlay", () => {
  const gsi = {
    decoder: new Vector4(65536, 256, 1, 8388608),
    rgb: [128, 0, 0],
  };
  const mapbox = {
    decoder: new Vector4(65536, 256, 1, 10000),
    rgb: [0, 39, 16],
  };
  const terrarium = {
    decoder: new Vector4(256, 1, 1 / 256, 0),
    rgb: [0, 0, 0],
  };

  it("paints the GSI no-data color both while the source decodes and when it arrives", () => {
    const r = makeResolver();
    r.userData.isElevationHeatmaps.value[0] = true;
    r.userData.elevationRGBScalersAndBoundaries.value[0] = gsi.decoder;
    r.syncMaterialSlots();
    r.resolver.update();
    r.load(s1);
    r.resolver.update();

    expect(
      r.renderRasterTiles.mock.calls.map(([slots]) => slots[0]),
    ).toMatchObject([
      { noDataColor: gsi.rgb, sources: [] },
      { noDataColor: gsi.rgb, sources: [{ texture: r.loadedTexs.get("1_0") }] },
    ]);
  });

  it("uses the material slot for each heatmap even when direct and hillshade slots precede them", () => {
    for (const layers of [
      [gsi, mapbox, terrarium],
      [terrarium, gsi, mapbox],
    ]) {
      const sources = layers.map((_, ordinal) => ({
        ordinal,
        ind: ordinal + 1,
      }));
      const r = makeResolver({ slots: 5, sources });
      r.userData.isHillshades.value[1] = true;
      layers.forEach(({ decoder }, i) => {
        r.userData.isElevationHeatmaps.value[i + 2] = true;
        r.userData.elevationRGBScalersAndBoundaries.value[i + 2] = decoder;
      });
      r.syncMaterialSlots(["9_0", null, null, null, null]);
      r.load(...sources);
      r.resolver.update();

      const [slots] = r.renderRasterTiles.mock.calls[0];
      expect(slots.map((slot) => slot?.noDataColor)).toEqual(
        layers.map((layer) => layer.rgb),
      );
    }
  });

  it("skips the underlay for a color layer and a heatmap with no representable boundary", () => {
    const r = makeResolver({ slots: 2, sources: [s1, { ordinal: 1, ind: 2 }] });
    r.userData.isElevationHeatmaps.value[1] = true;
    r.userData.elevationRGBScalersAndBoundaries.value[1].set(1, 1, 1, 100000);
    r.syncMaterialSlots();
    r.resolver.update();

    const [slots] = r.renderRasterTiles.mock.calls[0];
    expect(slots).toMatchObject([
      { isElevationHeatmap: false, noDataColor: undefined },
      { isElevationHeatmap: true, noDataColor: undefined },
    ]);
  });
});

// Faults planted by hand in `rasterDrapeResolver.ts` and `drapeResolver.ts`,
// and the tests here that failed on each (the property at its PR seed):
// - one bake input left out (fragment id, each uv value, the loaded bit),
//   only a slot's first source compared, a slot's sources not delimited
//   from the next slot's, a shorter set not counted as a change, values
//   never stored, `clear` forgetting nothing, a forced re-bake
//   (`invalidate`, `release`, a changed slot pairing) not clearing, a
//   refresh not un-settling, the guard for a slot without sources removed:
//   the example for that input or step, and the property;
// - NaN never matching or matching any number, `Object.is` for -0: the NaN
//   and -0 examples and the property;
// - the inputs compared while settled, or never settling: the example of a
//   texture vanishing after every one was baked, and the property;
// - the sources of slots past the baked ones compared: the property;
// - the absolute slot or the heatmap flag left out: none, as either changes
//   only with the slot pairing, which forces a re-bake on its own.
describe("BakedRasterDrapeResolver re-bake", () => {
  it("bakes the resolved slots on the first update, then not again while nothing changes", () => {
    const { resolver, handOver, load, syncMaterialSlots, bakes } = makeResolver(
      { sources: [s1] },
    );
    load(s1);

    resolver.update();
    expect(bakes()).toBe(1);

    resolver.update();
    handOver(s1);
    resolver.update();
    syncMaterialSlots();
    resolver.update();
    expect(bakes()).toBe(1);
  });

  it("bakes nothing while no raster slot is baked, even after a forced re-bake", () => {
    const { resolver, syncMaterialSlots, bakes } = makeResolver();
    syncMaterialSlots(["9_0"]);

    resolver.update();
    resolver.invalidate();
    resolver.update();
    resolver.release();
    resolver.update();

    expect(bakes()).toBe(0);
  });

  it("does not re-bake while a source's texture keeps decoding", () => {
    const { resolver, load, bakes } = makeResolver({ sources: [s1, s2] });
    load(s1);

    resolver.update();
    resolver.update();
    resolver.update();

    expect(bakes()).toBe(1);
  });

  it.each<[string, Source[], Source[]]>([
    ["a source is added", [s1], [s1, s2]],
    ["a source is removed", [s1, s2], [s1]],
    ["the last slot loses its only source", [s1, { ...s2, ordinal: 1 }], [s1]],
    ["the sources swap order", [s1, s2], [s2, s1]],
    ["the fragment index changes", [s1], [{ ...s1, ind: 3 }]],
    ["the fragment generation changes", [s1], [{ ...s1, gen: 1 }]],
    ["the uv offset x changes", [s1], [{ ...s1, uvOffset: [0.5, 0] }]],
    ["the uv offset y changes", [s1], [{ ...s1, uvOffset: [0, 0.5] }]],
    ["the uv scale x changes", [s1], [{ ...s1, uvScale: [0.5, 1] }]],
    ["the uv scale y changes", [s1], [{ ...s1, uvScale: [1, 0.5] }]],
    ["a uv value becomes NaN", [s1], [{ ...s1, uvOffset: [NaN, 0] }]],
    ["a NaN uv value becomes a number", [{ ...s1, uvScale: [NaN, 1] }], [s1]],
    [
      "the layer's sources move to the next slot",
      [s1],
      [{ ...s1, ordinal: 1 }],
    ],
    [
      "a later source moves to the next slot",
      [s1, s2],
      [s1, { ...s2, ordinal: 1 }],
    ],
  ])("re-bakes once when %s", (_, before, after) => {
    const { resolver, handOver, load, bakes } = makeResolver({
      slots: 2,
      sources: before,
    });
    load(...before, ...after);
    resolver.update();
    expect(bakes()).toBe(1);

    handOver(...after);
    resolver.update();
    expect(bakes()).toBe(2);

    resolver.update();
    expect(bakes()).toBe(2);
  });

  it.each<[string, Source, Source]>([
    ["Rust resolves the same source again", s1, s1],
    [
      "a uv value stays NaN",
      { ...s1, uvOffset: [NaN, 0] },
      { ...s1, uvOffset: [NaN, 0] },
    ],
    ["a uv value turns from 0 to -0", s1, { ...s1, uvOffset: [-0, 0] }],
    [
      "a uv value turns from -0 to 0",
      { ...s1, uvScale: [1, -0] },
      { ...s1, uvScale: [1, 0] },
    ],
  ])("does not re-bake when %s", (_, before, after) => {
    const { resolver, handOver, load, bakes } = makeResolver({
      sources: [before],
    });
    load(before);
    resolver.update();

    handOver(after);
    resolver.update();
    resolver.update();

    expect(bakes()).toBe(1);
  });

  it("re-bakes once when a source's texture arrives", () => {
    const { resolver, load, bakes } = makeResolver({ sources: [s1, s2] });
    load(s1);
    resolver.update();

    load(s2);
    resolver.update();
    resolver.update();

    expect(bakes()).toBe(2);
  });

  it("re-bakes once when a texture vanishes while another source's is still decoding", () => {
    const { resolver, load, unload, bakes } = makeResolver({
      sources: [s1, s2],
    });
    load(s1);
    resolver.update();

    unload(s1);
    resolver.update();
    resolver.update();

    expect(bakes()).toBe(2);
  });

  it("does not re-bake when a texture vanishes after every source's was baked, until Rust resolves the slots again", () => {
    const { resolver, handOver, load, unload, bakes } = makeResolver({
      sources: [s1],
    });
    load(s1);
    resolver.update();

    unload(s1);
    resolver.update();
    expect(bakes()).toBe(1);

    handOver(s1);
    resolver.update();
    resolver.update();
    expect(bakes()).toBe(2);
  });

  it.each<[string, (r: ReturnType<typeof makeResolver>) => void]>([
    ["invalidate", ({ resolver }) => resolver.invalidate()],
    ["release", ({ resolver }) => resolver.release()],
    [
      "a material sync turns a slot into a heatmap and another turns it back",
      ({ userData, syncMaterialSlots }) => {
        userData.isElevationHeatmaps.value = [true];
        syncMaterialSlots();
        userData.isElevationHeatmaps.value = [];
        syncMaterialSlots();
      },
    ],
    [
      "a material sync backs the slot by a fragment and another bakes it again",
      ({ syncMaterialSlots }) => {
        syncMaterialSlots(["9_0", null]);
        syncMaterialSlots([null, null]);
      },
    ],
  ])("re-bakes the unchanged slots once after %s", (_, force) => {
    const r = makeResolver({ slots: 2, sources: [s1, { ...s2, ordinal: 1 }] });
    r.load(s1, s2);
    r.resolver.update();

    force(r);
    r.resolver.update();
    r.resolver.update();

    expect(r.bakes()).toBe(2);
  });
});

/** The slots the resolver reads; see `RasterSlot`. */
type Slot = {
  sources: {
    fragmentId: string;
    uvOffset: [number, number];
    uvScale: [number, number];
  }[];
};

/** The resolver's state the re-bake depends on. */
type GateState = {
  bakedSlotIndices: number[];
  bakedSlotIsHeatmap: boolean[];
  rasterSlots: (Slot | undefined)[];
};

/**
 * The resolver's re-bake inputs written out as one string: every baked
 * slot's absolute index and heatmap flag, then per source its fragment id,
 * uv offset and scale, and whether its texture is loaded. The resolver
 * computes it on an update until every resolved texture is loaded, and
 * again after Rust resolves the slots, a forced re-bake or a change of the
 * slot pairing; it re-bakes exactly when the string differs from the last
 * one it computed, or, after a forced re-bake, from "". Numbers compare as
 * their strings do: NaN matches NaN, and -0 matches 0.
 */
function stringSignature(
  { bakedSlotIndices, bakedSlotIsHeatmap, rasterSlots }: GateState,
  loadedTexs: ReadonlyMap<string, Texture>,
): string {
  return bakedSlotIndices
    .map((absSlot, ordinal) => {
      const sourceSig = rasterSlots[ordinal]?.sources
        .map(
          (s) =>
            `${s.fragmentId}@${s.uvOffset[0]},${s.uvOffset[1]},${s.uvScale[0]},${s.uvScale[1]}#${loadedTexs.has(s.fragmentId) ? 1 : 0}`,
        )
        .join(",");
      return `${absSlot}:${bakedSlotIsHeatmap[ordinal] ? 1 : 0}[${sourceSig ?? ""}]`;
    })
    .join("|");
}

/** Whether every resolved source's texture is loaded, baked slot or not. */
function allTexturesLoaded(
  { rasterSlots }: GateState,
  loadedTexs: ReadonlyMap<string, Texture>,
): boolean {
  return rasterSlots.every(
    (slot) => !slot || slot.sources.every((s) => loadedTexs.has(s.fragmentId)),
  );
}

/** A uv value of a source. */
type UvField = "offsetX" | "offsetY" | "scaleX" | "scaleY";

/** A value of a source that Rust may change between two resolves. */
type Field = "ordinal" | "ind" | "gen" | UvField;

/** The material's raster slots as `setupTextures` syncs them. */
type Material = {
  fragments: (string | null)[];
  hillshades: boolean[];
  heatmaps: boolean[];
};

/** What the outside world does to a tile's raster drape; see `explore`. */
type Action =
  /** Rust resolves these sources, bumping the raster revision. */
  | { kind: "Resolve"; sources: Source[] }
  /** Rust resolves the same sources with one value of one changed; when
   * `framed`, between two updates. */
  | { kind: "Change"; at: number; field: Field; value: number; framed: boolean }
  /** Rust resolves the same sources with one uv value negated: 0 and -0
   * swap, and NaN stays NaN; when `framed`, between two updates. */
  | { kind: "Negate"; at: number; field: UvField; framed: boolean }
  /** Rust resolves the same sources again. */
  | { kind: "ResolveAgain" }
  | { kind: "Load"; ind: number; gen: number }
  /** Every resolved source's texture finishes decoding. */
  | { kind: "LoadAll" }
  /** `LoadAll`, then `Update`, after which the gate stops comparing. */
  | { kind: "Settle" }
  | { kind: "Unload"; ind: number; gen: number }
  /** The texture of the `at`-th resolved source is dropped. */
  | { kind: "UnloadResolved"; at: number }
  /** `Settle`, then the texture of the `at`-th resolved source is dropped
   * and the tile updates. */
  | { kind: "Evict"; at: number }
  /** `setupTextures` syncs the material's raster slots, and with `back`
   * syncs the previous ones again before the next update, as a layer that
   * flips its kind and back between two renders does. */
  | ({ kind: "Sync"; back: boolean } & Material)
  | { kind: "Invalidate" }
  | { kind: "Release" }
  | { kind: "Update" };

const SLOTS = 3;
const ordinals = fc.constantFrom(0, 1, 2);
const inds = fc.constantFrom(1, 2, 3);
const gens = fc.constantFrom(0, 1, 2);
// NaN and -0 among the uv values, which `!==` and `Object.is` compare
// unlike their strings.
const offsets = fc.constantFrom(0, -0, 0.5, NaN);
const scales = fc.constantFrom(1, 0.5, 0, -0, NaN);
const rarely = <T>(often: T, rare: T, weight: number) =>
  fc.oneof(
    { weight, arbitrary: fc.constant(often) },
    { weight: 1, arbitrary: fc.constant(rare) },
  );
const source: fc.Arbitrary<Source> = fc.record({
  ordinal: ordinals,
  ind: inds,
  gen: gens,
  uvOffset: fc.tuple(offsets, offsets),
  uvScale: fc.tuple(scales, scales),
});
const change = (field: Field, value: fc.Arbitrary<number>) =>
  fc.record({
    kind: fc.constant("Change" as const),
    at: fc.nat({ max: 3 }),
    field: fc.constant(field),
    value,
    framed: rarely(true, false, 3),
  });
const perSlot = <T>(value: fc.Arbitrary<T>) => fc.tuple(value, value, value);
const action: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("Resolve" as const),
      sources: fc.array(source, { maxLength: 4 }),
    }),
  },
  {
    weight: 10,
    arbitrary: fc.oneof(
      change("ordinal", ordinals),
      change("ind", inds),
      change("gen", gens),
      change("offsetX", offsets),
      change("offsetY", offsets),
      change("scaleX", scales),
      change("scaleY", scales),
    ),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("Negate" as const),
      at: fc.nat({ max: 3 }),
      field: fc.constantFrom<UvField>("offsetX", "offsetY", "scaleX", "scaleY"),
      framed: rarely(true, false, 3),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "ResolveAgain" as const }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("Load" as const),
      ind: inds,
      gen: gens,
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "LoadAll" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "Settle" as const }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("Unload" as const),
      ind: inds,
      gen: gens,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("UnloadResolved" as const),
      at: fc.nat({ max: 3 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("Evict" as const),
      at: fc.nat({ max: 3 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("Sync" as const),
      back: fc.boolean(),
      fragments: perSlot(rarely<string | null>(null, "9_0", 3)),
      hillshades: perSlot(rarely(false, true, 4)),
      heatmaps: perSlot(rarely(false, true, 2)),
    }),
  },
  {
    // Every slot backed by a fragment: no slot is baked.
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("Sync" as const),
      back: fc.boolean(),
      fragments: fc.constant<(string | null)[]>(["9_0", "9_0", "9_0"]),
      hillshades: perSlot(fc.constant(false)),
      heatmaps: perSlot(fc.constant(false)),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "Invalidate" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "Release" as const }) },
  { weight: 20, arbitrary: fc.constant({ kind: "Update" as const }) },
);

/** What forces a re-bake whatever the inputs. */
type Cause = "invalidate" | "release" | "pairing";

/** States a run reached, for the reachability check: besides each kind of
 * decision, a re-bake decided by one input alone (`alone:`), and a forced
 * re-bake by one cause alone whose inputs had not changed (`forced:`). */
type Reached =
  | "baked"
  | "skipped"
  | "unbaked"
  | "settledStale"
  | "nanKept"
  | "signedZeroSwap"
  | `alone:${Field | "loaded"}`
  | `forced:${Cause}`;

const REACHED: Reached[] = [
  "baked",
  "skipped",
  "unbaked",
  "settledStale",
  "nanKept",
  "signedZeroSwap",
  "alone:ordinal",
  "alone:ind",
  "alone:gen",
  "alone:offsetX",
  "alone:offsetY",
  "alone:scaleX",
  "alone:scaleY",
  "alone:loaded",
  "forced:invalidate",
  "forced:release",
  "forced:pairing",
];

/**
 * Applies `actions` to a resolver with three raster slots and checks, on
 * every update, that it bakes exactly when the old gate would: computing
 * the string signature while not settled (from the first update, and again
 * after a resolve, a forced re-bake or a changed slot pairing, until every
 * resolved texture is loaded), and baking when it differs from the last one
 * computed, or, after a forced re-bake, from "".
 */
function explore(actions: readonly Action[], reached: Set<Reached>): void {
  const r = makeResolver({ slots: SLOTS, sources: [] });
  const gate = r.resolver as unknown as GateState;
  const pairing = () =>
    `${gate.bakedSlotIndices.join()}/${gate.bakedSlotIsHeatmap.join()}`;
  let handed: Source[] = [];
  let material: Material = {
    fragments: [null, null, null],
    hillshades: [false, false, false],
    heatmaps: [false, false, false],
  };
  let revision = 0;
  // The old gate: the last string it computed, whether it stopped computing
  // one, and the revision of its last refresh.
  let last = "";
  let settled = false;
  let refreshed = -1;
  // The string before the first forced re-bake since the gate last
  // computed one, and what changed since then.
  let beforeForce: string | undefined;
  const since = new Set<Field | "loaded" | "resolve" | Cause>();
  const force = (cause: Cause) => {
    beforeForce ??= last;
    last = "";
    settled = false;
    since.add(cause);
  };
  const resolve = (sources: Source[]) => {
    handed = sources;
    r.handOver(...handed);
    revision++;
  };
  /** Resolves the same sources with the `at`-th one's `field` set to
   * `next` of its value. */
  const changeOne = (
    at: number,
    field: Field,
    next: (old: number) => number,
  ) => {
    if (handed.length === 0) return;
    const i = at % handed.length;
    const {
      ordinal,
      ind,
      gen = 0,
      uvOffset = [0, 0],
      uvScale = [1, 1],
    } = handed[i];
    const v: Record<Field, number> = {
      ordinal,
      ind,
      gen,
      offsetX: uvOffset[0],
      offsetY: uvOffset[1],
      scaleX: uvScale[0],
      scaleY: uvScale[1],
    };
    const old = v[field];
    v[field] = next(old);
    if (old === v[field] && !Object.is(old, v[field])) {
      reached.add("signedZeroSwap");
    }
    if (String(old) !== String(v[field])) since.add(field);
    const s: Source = {
      ordinal: v.ordinal,
      ind: v.ind,
      gen: v.gen,
      uvOffset: [v.offsetX, v.offsetY],
      uvScale: [v.scaleX, v.scaleY],
    };
    resolve(handed.map((h, j) => (j === i ? s : h)));
  };
  /** Loads or unloads textures, noting a change of what is loaded. */
  const loading = (apply: () => void) => {
    const was = [...r.loadedTexs.keys()].sort().join();
    apply();
    if ([...r.loadedTexs.keys()].sort().join() !== was) since.add("loaded");
  };
  const sync = (next: Material) => {
    const was = pairing();
    r.userData.isHillshades.value = next.hillshades;
    r.userData.isElevationHeatmaps.value = next.heatmaps;
    r.syncMaterialSlots(next.fragments);
    material = next;
    if (pairing() !== was) force("pairing");
  };
  const update = (step: number) => {
    const before = r.bakes();
    r.resolver.update();
    let expected = false;
    if (gate.bakedSlotIndices.length === 0) {
      reached.add("unbaked");
    } else {
      if (revision !== refreshed) {
        refreshed = revision;
        settled = false;
      }
      const signature = stringSignature(gate, r.loadedTexs);
      if (settled) {
        if (signature !== last) reached.add("settledStale");
      } else {
        expected = signature !== last;
        if (!expected && signature.includes("NaN")) reached.add("nanKept");
        const [only] = since;
        if (expected && since.size === 1) {
          if (
            only === "invalidate" ||
            only === "release" ||
            only === "pairing"
          ) {
            if (signature === beforeForce) reached.add(`forced:${only}`);
          } else if (only !== "resolve") {
            reached.add(`alone:${only}`);
          }
        }
        last = signature;
        settled = allTexturesLoaded(gate, r.loadedTexs);
        beforeForce = undefined;
        since.clear();
      }
    }
    reached.add(expected ? "baked" : "skipped");
    expect(r.bakes() - before, `bakes on the update at ${step}`).toBe(
      expected ? 1 : 0,
    );
  };
  actions.forEach((a, step) => {
    switch (a.kind) {
      case "Resolve":
        resolve(a.sources);
        since.add("resolve");
        break;
      case "Change":
        if (a.framed) update(step);
        changeOne(a.at, a.field, () => a.value);
        if (a.framed) update(step);
        break;
      case "Negate":
        if (a.framed) update(step);
        changeOne(a.at, a.field, (old) => -old);
        if (a.framed) update(step);
        break;
      case "ResolveAgain":
        resolve(handed);
        break;
      case "Load":
        loading(() => r.load({ ordinal: 0, ind: a.ind, gen: a.gen }));
        break;
      case "LoadAll":
        loading(() => r.load(...handed));
        break;
      case "Unload":
        loading(() => r.unload({ ordinal: 0, ind: a.ind, gen: a.gen }));
        break;
      case "UnloadResolved":
        if (handed.length === 0) break;
        loading(() => r.unload(handed[a.at % handed.length]));
        break;
      case "Sync": {
        const previous = material;
        sync(a);
        if (a.back) sync(previous);
        break;
      }
      case "Invalidate":
        r.resolver.invalidate();
        force("invalidate");
        break;
      case "Release": {
        // `release` frees the render targets, if any, and only then forces
        // a re-bake.
        const live = r.resolver.liveRenderTargetCount();
        r.resolver.release();
        if (live > 0) force("release");
        break;
      }
      case "Settle":
        loading(() => r.load(...handed));
        update(step);
        break;
      case "Evict":
        loading(() => r.load(...handed));
        update(step);
        if (handed.length > 0) {
          loading(() => r.unload(handed[a.at % handed.length]));
        }
        update(step);
        break;
      case "Update":
        update(step);
        break;
    }
  });
}

const PR_SEED = 20261217;
const runs = Number(process.env.FC_NUM_RUNS ?? 256);
const seed = Number(process.env.FC_SEED ?? PR_SEED);

/**
 * Every update re-bakes exactly when the old string signature would have
 * made it, over random sequences of resolves, texture loads and unloads,
 * material syncs and forced re-bakes (see `explore`). Run deeper with
 * `FC_NUM_RUNS=2000 FC_SEED=<n>`.
 */
describe("BakedRasterDrapeResolver re-bake against the string signature", () => {
  it("re-bakes on an update exactly when the string signature, computed while the slots are not settled, changed or a re-bake was forced", async () => {
    const counts = new Map<Reached, number>();
    await fc.assert(
      fc.property(
        fc.array(action, { maxLength: 48, size: "max" }),
        (actions) => {
          const reached = new Set<Reached>();
          explore(actions, reached);
          for (const state of reached) {
            counts.set(state, (counts.get(state) ?? 0) + 1);
          }
        },
      ),
      { seed, numRuns: runs },
    );
    // Reachability: a decision no case reaches is not checked.
    console.info(
      "raster drape re-bake reached",
      Object.fromEntries(
        REACHED.map((state) => [state, counts.get(state) ?? 0]),
      ),
    );
    for (const state of REACHED) {
      expect(
        counts.get(state) ?? 0,
        `reached ${state} in ${runs} runs`,
      ).toBeGreaterThanOrEqual(Math.max(1, Math.floor(runs / 32)));
    }
  });
});
