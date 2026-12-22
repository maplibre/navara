import type { Geometry } from "geojson";
import { describe, expect, it } from "vitest";

import { loadWalkArea } from "./walkArea";

const feature = (
  id: string,
  name: string,
  geometry: Geometry,
  extra: Record<string, unknown> = {},
) => ({ type: "Feature", id, properties: { name, ...extra }, geometry });

const square = (
  west: number,
  south: number,
  east: number,
  north: number,
): Geometry => ({
  type: "Polygon",
  coordinates: [
    [
      [west, north],
      [west, south],
      [east, south],
      [east, north],
      [west, north],
    ],
  ],
});

const collection = (...features: unknown[]) => ({
  type: "FeatureCollection",
  features,
});

describe("loadWalkArea", () => {
  it("converts to metres around the centre of the bbox", () => {
    // 0.000442° of longitude and 0.00027° of latitude near 35.66°N are 40 × 30 m.
    const { area, bounds } = loadWalkArea(
      collection(
        feature("a", "tile", square(139.7001, 35.659, 139.700542, 35.65927)),
      ),
    );
    expect(bounds).toEqual({
      west: 139.7001,
      south: 35.659,
      east: 139.700542,
      north: 35.65927,
    });
    expect(area.origin.lng).toBeCloseTo(139.700321, 6);
    expect(area.origin.lat).toBeCloseTo(35.659135, 6);
    const tile = area.features[0];
    if (tile.kind !== "polygon") throw new Error("expected a polygon");
    const east = tile.rings[0].map((p) => p.east);
    const north = tile.rings[0].map((p) => p.north);
    expect(Math.min(...east)).toBeCloseTo(-20, 0);
    expect(Math.max(...east)).toBeCloseTo(20, 0);
    expect(Math.min(...north)).toBeCloseTo(-15, 0);
    expect(Math.max(...north)).toBeCloseTo(15, 0);
  });

  it("measures from a given origin instead", () => {
    const { area } = loadWalkArea(
      collection(
        feature("a", "tile", square(139.7001, 35.659, 139.700542, 35.65927)),
      ),
      { lng: 139.7001, lat: 35.659 },
    );
    expect(area.origin).toEqual({ lng: 139.7001, lat: 35.659 });
    const tile = area.features[0];
    if (tile.kind !== "polygon") throw new Error("expected a polygon");
    expect(Math.min(...tile.rings[0].map((p) => p.east))).toBeCloseTo(0, 6);
    expect(Math.min(...tile.rings[0].map((p) => p.north))).toBeCloseTo(0, 6);
  });

  it("defaults blocked to false and order to 0, absent or null", () => {
    const point = {
      type: "Point",
      coordinates: [139.7, 35.66],
    } satisfies Geometry;
    const { area, geojson } = loadWalkArea(
      collection(
        feature("a", "start", point),
        feature("b", "goal", point, { blocked: null, order: null }),
      ),
    );
    for (const f of area.features) {
      expect(f).toMatchObject({ kind: "point", blocked: false, order: 0 });
    }
    expect(geojson.features[0].properties).toEqual({
      name: "start",
      blocked: false,
      order: 0,
    });
  });

  it("sorts by order, then by id", () => {
    const point = {
      type: "Point",
      coordinates: [139.7, 35.66],
    } satisfies Geometry;
    const { area } = loadWalkArea(
      collection(
        feature("z", "z0", point),
        feature("b", "b1", point, { order: 1 }),
        feature("a", "a0", point),
      ),
    );
    expect(area.features.map((f) => f.name)).toEqual(["a0", "z0", "b1"]);
  });

  it("leaves out lines and zero-area polygons by name", () => {
    const { area, geojson, skipped } = loadWalkArea(
      collection(
        feature("a", "tile", square(139.7, 35.66, 139.7001, 35.6601)),
        feature("b", "edge", {
          type: "LineString",
          coordinates: [
            [139.7, 35.66],
            [139.7001, 35.66],
          ],
        }),
        feature("c", "flat", square(139.7, 35.66, 139.7001, 35.66)),
      ),
    );
    expect(area.features.map((f) => f.name)).toEqual(["tile"]);
    expect(geojson.features.map((f) => f.id)).toEqual(["a"]);
    expect(skipped).toEqual([
      { name: "edge", reason: "LineString geometry" },
      { name: "flat", reason: "zero-area polygon" },
    ]);
  });

  it("rejects a malformed collection", () => {
    const point = {
      type: "Point",
      coordinates: [139.7, 35.66],
    } satisfies Geometry;
    expect(() => loadWalkArea({ type: "Feature" })).toThrow(
      "not a GeoJSON FeatureCollection",
    );
    expect(() => loadWalkArea(collection())).toThrow(
      "no Point or Polygon feature",
    );
    expect(() =>
      loadWalkArea(
        collection({
          type: "Feature",
          id: "a",
          properties: {},
          geometry: point,
        }),
      ),
    ).toThrow("properties.name");
    expect(() =>
      loadWalkArea(collection(feature("a", "tile", point, { blocked: "yes" }))),
    ).toThrow("blocked is not a boolean");
    expect(() =>
      loadWalkArea(
        collection(
          feature("a", "open", {
            type: "Polygon",
            coordinates: [
              [
                [139.7, 35.66],
                [139.7, 35.6601],
                [139.7001, 35.6601],
                [139.7001, 35.66],
              ],
            ],
          }),
        ),
      ),
    ).toThrow("ring is not closed");
  });

  it("loads or throws its own error, whatever corruption a collection has", () => {
    // mulberry32, so a failure replays.
    let seed = 7;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)];
    const junk = () =>
      pick<unknown>([
        null,
        undefined,
        0,
        -1,
        1e9,
        NaN,
        "",
        "x",
        true,
        [],
        {},
        [[]],
        [1, 2],
      ]);
    const isPlainObject = (value: unknown): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value);
    // One node of the tree replaced by junk, dropped, duplicated or corrupted deeper.
    const corrupt = (value: unknown): unknown => {
      if (random() < 0.2) return junk();
      if (Array.isArray(value)) {
        if (value.length === 0) return junk();
        const i = Math.floor(random() * value.length);
        const r = random();
        if (r < 0.15) return value.filter((_, j) => j !== i);
        if (r < 0.3) return [...value, value[i]];
        return value.map((v, j) => (j === i ? corrupt(v) : v));
      }
      if (isPlainObject(value)) {
        const entries = Object.entries(value);
        if (entries.length === 0) return junk();
        const key = pick(entries)[0];
        if (random() < 0.2) {
          return Object.fromEntries(entries.filter(([k]) => k !== key));
        }
        return Object.fromEntries(
          entries.map(([k, v]) => [k, k === key ? corrupt(v) : v]),
        );
      }
      return junk();
    };
    const sample = collection(
      feature("a", "tile", square(139.7, 35.66, 139.7005, 35.6603)),
      feature("b", "start", {
        type: "Point",
        coordinates: [139.7002, 35.6601],
      }),
    );
    // Inputs that threw anything but the loader's own Error.
    const crashes: unknown[] = [];
    for (let i = 0; i < 500; i++) {
      const input = corrupt(sample);
      try {
        loadWalkArea(input);
      } catch (error) {
        if (Object.getPrototypeOf(error) !== Error.prototype)
          crashes.push(input);
      }
    }
    expect(crashes).toEqual([]);
  });

  it("takes a ring of two hundred thousand positions", () => {
    const n = 200_000;
    const ring = Array.from({ length: n }, (_, i) => {
      const a = (2 * Math.PI * i) / n;
      return [139.7 + 0.001 * Math.cos(a), 35.66 + 0.001 * Math.sin(a)];
    });
    ring.push(ring[0]);
    const { bounds } = loadWalkArea(
      collection(
        feature("big", "ring", { type: "Polygon", coordinates: [ring] }),
      ),
    );
    expect(bounds.east).toBeCloseTo(139.701, 5);
  });
});
