import { describe, expect, it } from "vitest";

import { area, field, polygon, square } from "./areaFixture";
import type { LocalPoint } from "./walkArea";
import { bounds, buildWalkField, EPSILON, offset, ZERO } from "./walkField";

describe("buildWalkField", () => {
  it("is negative inside, positive outside, with the foot on the edge", () => {
    const f = field([polygon("plaza", [square(-10, -10, 10, 10)])]);
    expect(f.distance({ east: 8, north: 0 })).toEqual({
      d: -2,
      foot: { east: 10, north: 0 },
      normal: { east: 1, north: 0 },
    });
    expect(f.distance({ east: 13, north: 4 })).toEqual({
      d: 3,
      foot: { east: 10, north: 4 },
      normal: { east: 1, north: 0 },
    });
    expect(f.distance({ east: 13, north: 14 }).d).toBeCloseTo(5);
  });

  it("sees no boundary between polygons that touch or nearly touch", () => {
    const f = field([
      polygon("west", [square(-10, -5, 0, 5)]),
      polygon("east", [square(0.03, -5, 10, 5)]),
    ]);
    expect(f.distance({ east: -1, north: 0 }).d).toBe(-5);
    expect(f.distance({ east: 1, north: 0 }).d).toBe(-5);
    // In the gap itself the ground is standable too; the nearest boundary
    // is the corner of a polygon.
    expect(f.distance({ east: 0.015, north: 0 }).d).toBeCloseTo(-5, 3);
    expect(f.randomPoint(0.5)).toBeDefined();
  });

  it("bridges a gap between polygons painted over a blocked one", () => {
    const f = field([
      polygon("road", [square(-10, -5, 10, 5)], true),
      polygon("west", [square(-10, -5, 0, 5)], false, 1),
      polygon("east", [square(0.03, -5, 10, 5)], false, 1),
    ]);
    expect(f.distance({ east: 0.015, north: 0 }).d).toBeLessThan(0);
    // A crossing drawn 2 cm short of the road's edge still reaches the plaza.
    const g = field([
      polygon("plaza", [square(-10, -10, 10, 10)]),
      polygon("road", [square(-10, -2, 10, 2)], true, 1),
      polygon("crossing", [square(-1, -2, 1, 1.98)], false, 2),
    ]);
    expect(g.distance({ east: 0, north: 1.99 }).d).toBeLessThan(0);
    expect(g.distance({ east: 0, north: 2.1 }).d).toBeLessThan(0);
  });

  it("keeps a road blocked over the seam of the tiles under it", () => {
    const f = field([
      polygon("west", [square(-10, -5, 0, 5)]),
      polygon("east", [square(0.03, -5, 10, 5)]),
      polygon("road", [square(-10, -2, 10, 2)], true, 1),
    ]);
    expect(f.distance({ east: 0.015, north: 0 }).d).toBeGreaterThan(0);
    expect(f.distance({ east: 0.015, north: 3 }).d).toBeLessThan(0);
  });

  it("does not bridge outside a shared outer edge", () => {
    const f = field([
      polygon("a", [square(0, 0, 10, 10)]),
      polygon("b", [square(5, 0, 15, 10)]),
    ]);
    expect(f.distance({ east: 7, north: 10.02 }).d).toBeCloseTo(0.02);
  });

  it("walls off a gap wider than the epsilon", () => {
    const f = field([
      polygon("west", [square(-10, -5, 0, 5)]),
      polygon("east", [square(0.2, -5, 10, 5)]),
    ]);
    expect(f.distance({ east: -1, north: 0 }).d).toBe(-1);
  });

  it("treats a hole as outside", () => {
    const f = field([
      polygon("ring", [square(-10, -10, 10, 10), square(-2, -2, 2, 2)]),
    ]);
    const { d, foot, normal } = f.distance({ east: 0, north: 0 });
    expect(d).toBe(2);
    expect(offset(foot, normal, 2)).toEqual({ east: 0, north: 0 });
  });

  it("takes a blocked polygon away from the walkable one under it", () => {
    const f = field([
      polygon("plaza", [square(-10, -10, 10, 10)]),
      polygon("road", [square(-10, -2, 10, 2)], true, 1),
    ]);
    expect(f.distance({ east: 0, north: 1 })).toEqual({
      d: 1,
      foot: { east: 0, north: 2 },
      normal: { east: 0, north: -1 },
    });
    expect(f.distance({ east: 0, north: 5 })).toEqual({
      d: -3,
      foot: { east: 0, north: 2 },
      normal: { east: 0, north: -1 },
    });
  });

  it("ignores a repeated position in a ring", () => {
    const ring = square(-10, -10, 10, 10);
    const f = field([polygon("plaza", [[ring[0], ring[0], ...ring.slice(1)]])]);
    expect(f.distance({ east: 8, north: 0 }).d).toBe(-2);
    expect(f.polygonsAt({ east: 0, north: 0 })).toEqual(["plaza"]);
  });

  it("lets a later walkable polygon paint over a blocked one", () => {
    const f = field([
      polygon("plaza", [square(-10, -10, 10, 10)]),
      polygon("road", [square(-10, -2, 10, 2)], true, 1),
      polygon("crossing", [square(-1, -2, 1, 2)], false, 2),
    ]);
    expect(f.distance({ east: 0, north: 0 }).d).toBe(-1);
    expect(f.distance({ east: 5, north: 0 }).d).toBe(2);
  });

  it("names the polygons around a point, with a margin", () => {
    const f = field([
      polygon("plaza", [square(-10, -10, 10, 10)]),
      polygon("road", [square(-10, -2, 10, 2)], true, 1),
    ]);
    expect(f.polygonsAt({ east: 0, north: 0 })).toEqual(["plaza", "road"]);
    expect(f.polygonsAt({ east: 0, north: 3 })).toEqual(["plaza"]);
    expect(f.polygonsAt({ east: 0, north: 3 }, 1)).toEqual(["plaza", "road"]);
  });

  it("draws a random point inset from the boundary, or none when it cannot fit", () => {
    const f = field([polygon("plaza", [square(-10, -10, 10, 10)])]);
    for (let i = 0; i < 20; i++) {
      const p = f.randomPoint(1);
      expect(p && f.distance(p).d).toBeLessThanOrEqual(-1);
    }
    expect(f.randomPoint(11)).toBeUndefined();
  });

  it("draws random points over walkable polygons far apart, as likely as their area", () => {
    const f = field([
      polygon("here", [square(-5, -5, 5, 5)]),
      polygon("there", [square(990, -10, 1010, 10)]),
    ]);
    const n = 500;
    let there = 0;
    for (let i = 0; i < n; i++) {
      const p = f.randomPoint(0.5);
      expect(p).toBeDefined();
      if (p && p.east > 500) there++;
    }
    expect(there).toBeGreaterThan(0.65 * n);
    expect(there).toBeLessThan(0.92 * n);
  });

  it("draws a random point inside the named polygon", () => {
    const f = field([
      polygon("west", [square(-10, -5, 0, 5)]),
      polygon("east", [square(0, -5, 10, 5)]),
    ]);
    for (let i = 0; i < 20; i++) {
      const p = f.randomPoint(0.5, "east");
      expect(p && f.polygonsAt(p)).toEqual(["east"]);
      expect(p && f.distance(p).d).toBeLessThanOrEqual(-0.5);
    }
    expect(f.randomPoint(0.5, "nowhere")).toBeUndefined();
  });

  it("names the walkable polygons in paint order", () => {
    const f = field([
      polygon("plaza", [square(-10, -10, 10, 10)]),
      polygon("road", [square(-10, -2, 10, 2)], true),
      polygon("crossing", [square(-1, -2, 1, 2)]),
    ]);
    expect(f.walkable).toEqual(["plaza", "crossing"]);
  });

  it("draws a random point in one of the named polygons", () => {
    const f = field([
      polygon("west", [square(-10, -5, 0, 5)]),
      polygon("east", [square(5, -5, 10, 5)]),
    ]);
    const seen = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const at = f.randomPoint(0.5, ["west", "east"]);
      const names = at && f.polygonsAt(at);
      expect(names).toHaveLength(1);
      if (names) seen.add(names[0]);
    }
    expect([...seen].sort()).toEqual(["east", "west"]);
    expect(f.randomPoint(0.5, [])).toBeUndefined();
    expect(f.randomPoint(0.5, ["west", "nowhere"])).toBeUndefined();
  });

  it("joins the polygons a walker fits through where their outlines overlap", () => {
    const f = field([
      polygon("plaza", [square(-10, -10, 10, 10)]),
      polygon("road", [square(-10, -2, 10, 2)], true, 1),
      polygon("crossing", [square(-1, -2, 1, 2)], false, 2),
      polygon("far", [square(20, -5, 30, 5)]),
    ]);
    expect(f.island("plaza", 0.3)).toEqual(["plaza", "crossing"]);
    expect(f.island("crossing", 0.3)).toEqual(["crossing", "plaza"]);
    expect(f.island("far", 0.3)).toEqual(["far"]);
    // Too wide for the crossing.
    expect(f.island("plaza", 1.5)).toEqual(["plaza"]);
    expect(f.island("road", 0.3)).toEqual([]);
    expect(f.island("nowhere", 0.3)).toEqual([]);
  });

  it("joins polygons across a gap narrower than EPSILON, and through a third", () => {
    const f = field([
      polygon("west", [square(-10, -5, 0, 5)]),
      polygon("east", [square(0.03, -5, 10, 5)]),
      polygon("north", [square(5, 4, 10, 15)]),
    ]);
    expect(f.island("west", 0.5)).toEqual(["west", "east", "north"]);
  });

  it("does not join polygons where a blocked one covers their overlap", () => {
    const f = field([
      polygon("west", [square(-10, -5, 1, 5)]),
      polygon("east", [square(-1, -5, 10, 5)]),
      polygon("wall", [square(-1.5, -5, 1.5, 5)], true, 1),
    ]);
    expect(f.island("west", 0.3)).toEqual(["west"]);
  });

  it("finds a point by name", () => {
    const f = field([
      polygon("plaza", [square(-10, -10, 10, 10)]),
      {
        id: "s",
        name: "start",
        blocked: false,
        order: 0,
        kind: "point",
        position: { east: 1, north: 2 },
      },
    ]);
    expect(f.pointByName("start")).toEqual({ east: 1, north: 2 });
    expect(f.pointByName("goal")).toBeUndefined();
  });

  it("is nothing without a walkable polygon", () => {
    expect(
      buildWalkField(area([polygon("road", [square(0, 0, 1, 1)], true)])),
    ).toBeUndefined();
  });

  it("answers no boundary when a later blocked polygon covers the walkable one", () => {
    const f = field([
      polygon("plaza", [square(-10, -10, 10, 10)]),
      polygon("road", [square(-11, -11, 11, 11)], true, 1),
    ]);
    expect(f.distance({ east: 0, north: 0 })).toEqual({
      d: Infinity,
      foot: { east: 0, north: 0 },
      normal: ZERO,
    });
    expect(f.randomPoint(0.3)).toBeUndefined();
  });

  it("measures the box of a ring of two hundred thousand points", () => {
    const n = 200_000;
    const ring = Array.from({ length: n }, (_, i) => {
      const a = (2 * Math.PI * i) / n;
      return { east: 10 * Math.cos(a), north: 10 * Math.sin(a) };
    });
    ring.push(ring[0]);
    expect(bounds([ring]).east).toBeCloseTo(10);
  });

  it("keeps only the pieces of an edge that a blocked strip leaves as boundary", () => {
    const f = field([
      polygon("tile", [square(0, 0, 20, 20)]),
      polygon("road", [square(-5, 8, 25, 12)], true, 1),
    ]);
    // Beside the strip's end: the nearest boundary is where the tile's east
    // edge comes out from under the strip, not the tile's north edge.
    expect(f.distance({ east: 22, north: 10 }).d).toBeCloseTo(Math.hypot(2, 2));
  });

  it("finds the concave corner of two overlapping polygons", () => {
    const f = field([
      polygon("a", [square(0, 0, 10, 10)]),
      polygon("b", [square(5, 0, 15, 5)]),
    ]);
    const { d, foot } = f.distance({ east: 9.5, north: 4 });
    expect(d).toBeCloseTo(-Math.hypot(0.5, 1));
    expect(foot.east).toBeCloseTo(10);
    expect(foot.north).toBeCloseTo(5);
  });

  it("agrees with a brute force over the boundary sampled at 1 cm", () => {
    const features = [
      polygon("t00", [square(0, 0, 20, 20)]),
      polygon("t10", [square(20, 0, 40, 20)]),
      polygon("t01", [square(0, 20, 20, 40)]),
      polygon("t11", [square(20, 20, 40, 40)]),
      polygon("road", [square(-5, 18, 45, 22)], true, 1),
      polygon("crossing", [square(18, 18, 22, 22)], false, 2),
    ];
    const f = field(features);
    const polygons = features.flatMap((p) => (p.kind === "polygon" ? [p] : []));
    // Even-odd over the rings.
    const contains = (rings: LocalPoint[][], p: LocalPoint) => {
      let inside = false;
      for (const ring of rings) {
        for (let i = 0; i + 1 < ring.length; i++) {
          const a = ring[i];
          const b = ring[i + 1];
          if (a.north > p.north !== b.north > p.north) {
            const x =
              a.east +
              ((p.north - a.north) * (b.east - a.east)) / (b.north - a.north);
            if (p.east < x) inside = !inside;
          }
        }
      }
      return inside;
    };
    const standable = (p: LocalPoint) =>
      polygons.reduce(
        (on, g) => (contains(g.rings, p) ? !g.blocked : on),
        false,
      );
    // Every 1 cm of every edge whose two sides differ.
    const boundary: LocalPoint[] = [];
    for (const { rings } of polygons) {
      for (const ring of rings) {
        for (let i = 0; i + 1 < ring.length; i++) {
          const a = ring[i];
          const b = ring[i + 1];
          const length = Math.hypot(b.east - a.east, b.north - a.north);
          const normal = {
            east: (b.north - a.north) / length,
            north: (a.east - b.east) / length,
          };
          const steps = Math.ceil(length / 0.01);
          for (let k = 0; k < steps; k++) {
            const q = offset(
              a,
              { east: b.east - a.east, north: b.north - a.north },
              (k + 0.5) / steps,
            );
            if (
              standable(offset(q, normal, EPSILON)) !==
              standable(offset(q, normal, -EPSILON))
            )
              boundary.push(q);
          }
        }
      }
    }
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let i = 0; i < 200; i++) {
      const p = { east: -2 + random() * 44, north: -2 + random() * 44 };
      let truth = Infinity;
      for (const q of boundary) {
        truth = Math.min(truth, Math.hypot(p.east - q.east, p.north - q.north));
      }
      const { d } = f.distance(p);
      // The samples sit half a step from the true nearest point at worst.
      expect(Math.abs(Math.abs(d) - truth)).toBeLessThan(0.006);
      expect(d < 0).toBe(standable(p));
    }
  });

  it("keeps the quadrants two crossing roads leave", () => {
    const f = field([
      polygon("plaza", [square(-10, -10, 10, 10)]),
      polygon("north-south", [square(-2, -10, 2, 10)], true, 1),
      polygon("east-west", [square(-10, -2, 10, 2)], true, 1),
    ]);
    expect(f.distance({ east: 5, north: 5 }).d).toBe(-3);
    expect(f.randomPoint(0.3)).toBeDefined();
  });
});
