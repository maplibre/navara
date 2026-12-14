import { describe, expect, it } from "vitest";

import { triangleModel } from "./__fixtures__/triangleModel";
import { buildScatterTiles } from "./scatterTiles";

const point = (lng: number, properties: Record<string, unknown>) => ({
  type: "Feature",
  geometry: { type: "Point", coordinates: [lng, 35.68] },
  properties,
});

const geojson = JSON.stringify({
  type: "FeatureCollection",
  features: [
    point(139.75, { attrs: { leaf: "needle" }, id: 1 }),
    point(139.7501, { attrs: { leaf: "broad" }, id: 2 }),
    point(139.7502, { attrs: { leaf: "cactus" }, id: 3 }),
  ],
});

describe("buildScatterTiles", () => {
  it("returns the files and what the tileset holds", () => {
    const result = buildScatterTiles(
      geojson,
      [triangleModel(), triangleModel()],
      {
        models: [
          { url: "models/pine.glb", values: ["needle"] },
          { url: "models/oak.glb", values: ["broad"] },
        ],
        modelProperty: ["attrs", "leaf"],
        properties: ["id"],
      },
    );
    expect([...result.files.keys()].sort()).toEqual([
      "oak/0/0_0.glb",
      "oak/tileset.json",
      "pine/0/0_0.glb",
      "pine/tileset.json",
      "tileset.json",
    ]);
    expect(result.files.get("tileset.json")).toBeInstanceOf(Uint8Array);
    expect(result.models.map((m) => [m.directory, m.instances])).toEqual([
      ["pine", 1],
      ["oak", 1],
    ]);
    expect(result.properties).toEqual([
      { id: "id", source: "id", type: "number", hasMissing: false },
    ]);
    expect(result.unplaced).toBe(1);
    expect(result.skipped).toBe(0);
  });

  it("throws the engine's error as an Error", () => {
    expect(() =>
      buildScatterTiles(geojson, [triangleModel()], {
        url: "a.glb",
        modelproperty: "typo",
      } as never),
    ).toThrow(/unknown field `modelproperty`/);
    expect(() =>
      buildScatterTiles(geojson, [new Uint8Array(4)], { url: "a.glb" }),
    ).toThrow("a.glb: not a GLB file");
  });
});
