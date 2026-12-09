// Faults planted by hand in pickOracle.ts, each caught here: judgePicks
// passing zero picks, ignoring settle, the tileset metadata mismatch or page
// problems; DEFAULT_BASE following main; checkPick taking the first equal
// row instead of any whose metadata matches. The featureIdSets check of
// `run` (not reached by unit tests) was seen failing on the debug/3dtiles
// page with the engine's content.featureIdSets dropped by hand: MultipleClasses
// reported 4 featureIdSets mismatches.
import { describe, expect, it } from "vitest";

import type { GltfContentInfo } from "../node/metadata.js";

import {
  checkPick,
  closestRowDiff,
  featureIdSetsDiff,
  DEFAULT_BASE,
  help,
  judgePicks,
  textureCoverage,
} from "./pickOracle.js";

describe("closestRowDiff", () => {
  it("names the keys that differ from the closest row", () => {
    const rows = [
      { id: 0, year: "2022", h: 1 },
      { id: 4, year: "2022", h: 2, n: null },
    ];
    expect(closestRowDiff({ id: 4, h: 2, n: 3 }, rows)).toEqual({
      year: ["(absent)", "2022"],
      n: [3, null],
    });
  });
});

const texture = (presentIds?: number[]) => ({
  extension: "EXT_mesh_features" as const,
  kind: "texture" as const,
  featureCount: 4,
  presentIds,
});

describe("textureCoverage", () => {
  const gltf = (sets: GltfContentInfo["featureIdSets"]): GltfContentInfo[] => [
    { uri: "a.gltf", tables: [], featureIdSets: sets },
  ];

  it("is undefined without texture sets", () => {
    expect(textureCoverage([], 3)).toBeUndefined();
  });

  it("fails when more features are picked than the textures hold", () => {
    expect(textureCoverage(gltf([texture([1, 2])]), 2)).toMatchObject({
      present: 2,
      hit: 2,
      ok: true,
    });
    expect(textureCoverage(gltf([texture([1, 2])]), 3)?.ok).toBe(false);
  });

  it("cannot judge undecoded textures or mixed sets", () => {
    expect(textureCoverage(gltf([texture()]), 9)?.ok).toBe(true);
    expect(
      textureCoverage(
        gltf([
          texture([1]),
          {
            extension: "EXT_mesh_features",
            kind: "attribute",
            featureCount: 9,
          },
        ]),
        5,
      )?.ok,
    ).toBe(true);
  });
});

describe("judgePicks", () => {
  const r = {
    settled: true,
    picked: 3,
    mismatches: 0,
    tilesetMismatch: false,
    problems: [] as string[],
  };

  it("passes when features were picked and all match", () => {
    expect(judgePicks(r)).toEqual({ verdict: "pass", reasons: [] });
  });

  it("is not run without a pick or when the view never settled", () => {
    expect(judgePicks({ ...r, picked: 0 })).toEqual({
      verdict: "not run",
      reasons: ["no feature picked"],
    });
    expect(judgePicks({ ...r, settled: false })).toEqual({
      verdict: "not run",
      reasons: ["did not settle"],
    });
  });

  it("fails on mismatches, tileset metadata and page problems", () => {
    expect(judgePicks({ ...r, mismatches: 2 }).reasons).toEqual([
      "2 mismatches",
    ]);
    expect(judgePicks({ ...r, picked: 0, tilesetMismatch: true })).toEqual({
      verdict: "fail",
      reasons: ["tileset metadata differs"],
    });
    expect(
      judgePicks({ ...r, problems: ["1 page error (first: boom)"] }).verdict,
    ).toBe("fail");
  });
});

describe("pick-oracle defaults and help", () => {
  it("pins the default --base to a CesiumJS commit", () => {
    expect(DEFAULT_BASE).toMatch(
      /^https:\/\/raw\.githubusercontent\.com\/CesiumGS\/cesium\/[0-9a-f]{40}\/Specs\/Data\/Cesium3DTiles$/,
    );
  });

  it("says which contents the oracle does not follow", () => {
    expect(help).toMatch(/external tilesets/);
    expect(help).toMatch(/CMPT/);
  });
});

describe("checkPick", () => {
  const entity = (code: number) => ({ class: "c", properties: { code } });
  const rows = [
    { row: { id: 1 }, uri: "a.b3dm", expected: { content: entity(1) } },
    { row: { id: 1 }, uri: "b.b3dm", expected: { content: entity(2) } },
    { row: { id: 2 }, uri: "b.b3dm", expected: { content: entity(2) } },
  ];
  const picked = (id: number, code: number) => ({
    batchId: 9,
    id,
    content: { metadata: { content: entity(code) } },
  });

  it("matches a pick on the second content holding an equal row", () => {
    expect(checkPick(picked(1, 2), rows)).toEqual({
      row: 1,
      metaChecked: 1,
      bad: [],
    });
  });

  it("reports the first equal row's metadata when none matches", () => {
    expect(checkPick(picked(1, 3), rows)).toMatchObject({
      row: 0,
      bad: [{ kind: "meta.content", uri: "a.b3dm" }],
    });
  });

  it("reports a pick that equals no row, and properties without a batch table", () => {
    expect(checkPick(picked(5, 1), rows)).toMatchObject({
      row: -1,
      bad: [{ kind: "row", closest: { id: [5, 1] } }],
    });
    expect(checkPick({ batchId: 1, id: 5 }, []).bad).toEqual([
      { kind: "row", got: { id: 5 }, want: "(no batch table)" },
    ]);
    expect(checkPick({ batchId: 1 }, []).bad).toEqual([]);
  });
});

describe("featureIdSetsDiff", () => {
  const gltf = (declaredLabels: string[]): GltfContentInfo => ({
    uri: "a.glb",
    tables: [],
    featureIdSets: [],
    declaredLabels,
  });

  it("accepts the declared labels in any order, whatever their counts", () => {
    const content = {
      featureIdSets: [
        { label: "b", featureCount: 1 },
        { label: "a", featureCount: 9 },
      ],
    };
    expect(featureIdSetsDiff(content, gltf(["a", "b"]))).toBeUndefined();
    expect(featureIdSetsDiff(content, gltf(["b", "a"]))).toBeUndefined();
    expect(featureIdSetsDiff({}, gltf([]))).toBeUndefined();
  });

  it("reports a missing, extra or absent label", () => {
    const one = { featureIdSets: [{ label: "a", featureCount: 1 }] };
    expect(featureIdSetsDiff(one, gltf(["a", "b"]))).toEqual({
      kind: "featureIdSets",
      uri: "a.glb",
      got: ["a"],
      want: ["a", "b"],
    });
    expect(featureIdSetsDiff(one, gltf(["b"]))).toMatchObject({
      got: ["a"],
      want: ["b"],
    });
    expect(featureIdSetsDiff(one, gltf([]))).toMatchObject({
      got: ["a"],
      want: [],
    });
    expect(featureIdSetsDiff(undefined, gltf(["a"]))).toMatchObject({
      got: [],
      want: ["a"],
    });
  });
});
