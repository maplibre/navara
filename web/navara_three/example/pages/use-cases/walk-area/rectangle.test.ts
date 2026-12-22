import { describe, expect, it } from "vitest";

import { nextDraft, rectangleRing } from "./rectangle";
import { metresPerDegree } from "./walkArea";

const centre = { lng: 139.7, lat: 35.66 };
const scale = metresPerDegree(centre.lat);
const toMetres = ([lng, lat]: number[]) => [
  (lng - centre.lng) * scale.lng,
  (lat - centre.lat) * scale.lat,
];

describe("rectangleRing", () => {
  it("puts each edge at its distance from the centre", () => {
    const ring = rectangleRing({
      ...centre,
      heading: 0,
      north: 15,
      south: 5,
      east: 20,
      west: 10,
    });
    expect(ring).toHaveLength(5);
    expect(ring[4]).toEqual(ring[0]);
    const [nw, sw, se, ne] = ring.map(toMetres);
    expect(nw[0]).toBeCloseTo(-10, 1);
    expect(nw[1]).toBeCloseTo(15, 1);
    expect(sw[1]).toBeCloseTo(-5, 1);
    expect(se[0]).toBeCloseTo(20, 1);
    expect(ne[1]).toBeCloseTo(15, 1);
  });

  it("turns clockwise from north", () => {
    // Heading 90: the rectangle's north points east, so the NE corner lies
    // 15 m east and 20 m south of the centre.
    const ring = rectangleRing({
      ...centre,
      heading: 90,
      north: 15,
      south: 15,
      east: 20,
      west: 20,
    });
    const ne = toMetres(ring[3]);
    expect(ne[0]).toBeCloseTo(15, 1);
    expect(ne[1]).toBeCloseTo(-20, 1);
  });
});

describe("nextDraft", () => {
  it("skips the numbers whose id or name a feature already has", () => {
    const geometry = { type: "Point" as const, coordinates: [0, 0] };
    const features = [
      {
        type: "Feature" as const,
        id: "draft-1",
        properties: { name: "a" },
        geometry,
      },
      {
        type: "Feature" as const,
        id: "x",
        properties: { name: "polygon-2" },
        geometry,
      },
    ];
    expect(nextDraft(features, 0)).toBe(3);
    expect(nextDraft(features, 3)).toBe(4);
  });
});
