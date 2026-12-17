import { LinearFilter, type Texture } from "three";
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
  };
  const material = { userData };
  let handed = sources;
  let revision = 0;
  const loadedTexs = new Map<string, Texture>();
  const getRasterTileStates = vi.fn(() => handed.map(rasterTileState));
  const renderRasterTiles = vi.fn();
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

const s1: Source = { ordinal: 0, ind: 1 };
const s2: Source = { ordinal: 0, ind: 2 };

// Faults planted by hand in `rasterDrapeResolver.ts` and `drapeResolver.ts`,
// and the tests here that failed on each:
// - one bake input left out (fragment id, each uv value, the loaded bit),
//   only a slot's first source compared, a slot's sources not delimited
//   from the next slot's, a shorter set not counted as a change, values
//   never stored, `clear` forgetting nothing, a forced re-bake
//   (`invalidate`, `release`, a changed slot pairing) not clearing, a
//   refresh not un-settling: the example for that input or step, and the
//   property;
// - NaN never matching or matching any number, `Object.is` for -0: the NaN
//   and -0 examples and the property;
// - the inputs compared while settled, or never settling: the example of a
//   texture vanishing after every one was baked, and the property;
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

describe("BakedRasterDrapeResolver re-bake against the string signature", () => {
  it("re-bakes on an update exactly when the string signature, computed while the slots are not settled, changed or a re-bake was forced", () => {
    const random = seededRandom(0x5eed);
    const pick = <T>(values: readonly T[]): T =>
      values[Math.floor(random() * values.length)];
    const SLOTS = 3;
    const ordinals = [0, 1, 2];
    const inds = [1, 2, 3];
    const gens = [0, 1];
    // NaN and -0 among the uv values, which `!==` and `Object.is` compare
    // unlike their strings.
    const offsets = [0, -0, 0.5, NaN];
    const scales = [1, 0.5, -0, NaN];
    const randomSource = (): Source => ({
      ordinal: pick(ordinals),
      ind: pick(inds),
      gen: pick(gens),
      uvOffset: [pick(offsets), pick(offsets)],
      uvScale: [pick(scales), pick(scales)],
    });
    const probes = {
      bakes: 0,
      skips: 0,
      unbaked: 0,
      forcedSame: 0,
      settledStale: 0,
      nanKept: 0,
      signedZeroSwaps: 0,
    };
    const mismatches: string[] = [];

    for (let run = 0; run < 150; run++) {
      const r = makeResolver({ slots: SLOTS, sources: [] });
      const gate = r.resolver as unknown as GateState;
      const pairing = () =>
        `${gate.bakedSlotIndices.join()}/${gate.bakedSlotIsHeatmap.join()}`;
      let handed: Source[] = [];
      let revision = 0;
      // The old gate: the last string it computed, whether it stopped
      // computing one, and the revision of its last refresh.
      let last = "";
      let settled = false;
      let refreshed = -1;
      // The string before the last forced re-bake, while no update ran.
      let beforeForce: string | undefined;
      const force = () => {
        beforeForce ??= last;
        last = "";
        settled = false;
      };
      for (let step = 0; step < 60; step++) {
        const op = Math.floor(random() * 12);
        if (op === 0) {
          handed = Array.from(
            { length: Math.floor(random() * 5) },
            randomSource,
          );
          r.handOver(...handed);
          revision++;
        } else if (op === 1 && handed.length > 0) {
          // The same sources again, with at most one value of one changed.
          const i = Math.floor(random() * handed.length);
          const { uvOffset = [0, 0], uvScale = [1, 1] } = handed[i];
          const offset: [number, number] = [...uvOffset];
          const scale: [number, number] = [...uvScale];
          const field = Math.floor(random() * 8);
          if (field === 3) offset[0] = pick(offsets);
          if (field === 4) offset[1] = pick(offsets);
          if (field === 5) scale[0] = pick(scales);
          if (field === 6) scale[1] = pick(scales);
          for (const [a, b] of [
            [uvOffset[0], offset[0]],
            [uvOffset[1], offset[1]],
            [uvScale[0], scale[0]],
            [uvScale[1], scale[1]],
          ]) {
            if (a === b && !Object.is(a, b)) probes.signedZeroSwaps++;
          }
          const source = { ...handed[i], uvOffset: offset, uvScale: scale };
          if (field === 0) source.ordinal = pick(ordinals);
          if (field === 1) source.ind = pick(inds);
          if (field === 2) source.gen = pick(gens);
          handed = handed.map((s, j) => (j === i ? source : s));
          r.handOver(...handed);
          revision++;
        } else if (op === 2) {
          r.handOver(...handed);
          revision++;
        } else if (op === 3) {
          r.load({ ordinal: 0, ind: pick(inds), gen: pick(gens) });
        } else if (op === 4) {
          r.unload({ ordinal: 0, ind: pick(inds), gen: pick(gens) });
        } else if (op === 5) {
          const was = pairing();
          r.userData.isHillshades.value = ordinals.map(() => random() < 0.2);
          r.userData.isElevationHeatmaps.value = ordinals.map(
            () => random() < 0.3,
          );
          r.syncMaterialSlots(
            Array.from({ length: SLOTS }, () =>
              random() < 0.25 ? "9_0" : null,
            ),
          );
          if (pairing() !== was) force();
        } else if (op === 6) {
          if (random() < 0.5) {
            r.resolver.invalidate();
            force();
          } else {
            // `release` frees the render targets, if any, and only then
            // forces a re-bake.
            const live = r.resolver.liveRenderTargetCount();
            r.resolver.release();
            if (live > 0) force();
          }
        } else {
          const before = r.bakes();
          r.resolver.update();
          let expected = false;
          if (gate.bakedSlotIndices.length === 0) {
            probes.unbaked++;
          } else {
            if (revision !== refreshed) {
              refreshed = revision;
              settled = false;
            }
            const signature = stringSignature(gate, r.loadedTexs);
            if (settled) {
              if (signature !== last) probes.settledStale++;
            } else {
              expected = signature !== last;
              if (expected && signature === beforeForce) probes.forcedSame++;
              if (!expected && signature.includes("NaN")) probes.nanKept++;
              last = signature;
              settled = allTexturesLoaded(gate, r.loadedTexs);
              beforeForce = undefined;
            }
          }
          if (expected) probes.bakes++;
          else probes.skips++;
          if (r.bakes() - before !== (expected ? 1 : 0)) {
            mismatches.push(`run ${run}, step ${step}: ${r.bakes() - before}`);
          }
        }
      }
    }

    expect(mismatches).toEqual([]);
    // Each kind of decision was reached.
    expect(probes.bakes).toBeGreaterThan(100);
    expect(probes.skips).toBeGreaterThan(100);
    expect(probes.unbaked).toBeGreaterThan(0);
    expect(probes.forcedSame).toBeGreaterThan(0);
    expect(probes.settledStale).toBeGreaterThan(0);
    expect(probes.nanKept).toBeGreaterThan(0);
    expect(probes.signedZeroSwaps).toBeGreaterThan(0);
  });
});
