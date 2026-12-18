import { describe, expect, it } from "vitest";

import { DEFAULTS, readSettings, writeSettings } from "./settings";

const read = (query: string) => readSettings(new URLSearchParams(query));

describe("readSettings", () => {
  it("gives the default for a missing, empty or non-numeric count", () => {
    for (const query of ["", "trees=&maxPerTile=", "trees=abc&maxPerTile=x"]) {
      const { trees, maxPerTile } = read(query);
      expect({ query, trees, maxPerTile }).toEqual({
        query,
        trees: DEFAULTS.trees,
        maxPerTile: DEFAULTS.maxPerTile,
      });
    }
  });

  it("keeps counts in the limits, also for values that are not finite", () => {
    const limited = [
      "trees=200000",
      "trees=1e400",
      "trees=Infinity",
      "trees=-5&maxPerTile=1",
      "maxPerTile=1e400",
    ].map((query) => {
      const { trees, maxPerTile } = read(query);
      return { query, trees, maxPerTile };
    });
    expect(limited).toEqual([
      { query: "trees=200000", trees: 100_000, maxPerTile: 1024 },
      { query: "trees=1e400", trees: 100_000, maxPerTile: 1024 },
      { query: "trees=Infinity", trees: 100_000, maxPerTile: 1024 },
      { query: "trees=-5&maxPerTile=1", trees: 1, maxPerTile: 256 },
      { query: "maxPerTile=1e400", trees: 20_000, maxPerTile: 65_536 },
    ]);
  });

  it("with lods off, puts at least trees / 25 trees in a tile, however maxPerTile is written", () => {
    const tiles = ["256", "abc", "Infinity", "1e400", ""].map(
      (maxPerTile) =>
        read(`lods=off&trees=100000&maxPerTile=${maxPerTile}`).maxPerTile,
    );
    expect(tiles).toEqual([4000, 4000, 65_536, 65_536, 4000]);
  });

  it("reads triangles and draco only for levels made by the tool", () => {
    const made = ["off", "own", "made"].map((lods) => {
      const { triangles, draco } = read(
        `lods=${lods}&triangles=5000,500&draco=true`,
      );
      return { triangles, draco };
    });
    expect(made).toEqual([
      { triangles: [], draco: false },
      { triangles: [], draco: false },
      { triangles: [5000, 500], draco: true },
    ]);
  });
});

describe("writeSettings", () => {
  it("writes the same text for settings that build the same tileset", () => {
    expect(
      writeSettings({
        ...DEFAULTS,
        lods: "own",
        triangles: [5000],
        draco: true,
      }),
    ).toBe(writeSettings({ ...DEFAULTS, lods: "own", triangles: [] }));
    expect(writeSettings({ ...DEFAULTS, lods: "made", draco: false })).toBe(
      "model=oak_a&trees=20000&maxPerTile=1024&lods=made",
    );
  });

  it("reads back as the settings it wrote", () => {
    const settings = {
      ...DEFAULTS,
      model: "pine_a" as const,
      lods: "made" as const,
      triangles: [4000, 500],
      draco: true,
    };
    expect(read(writeSettings(settings))).toEqual(settings);
  });
});
