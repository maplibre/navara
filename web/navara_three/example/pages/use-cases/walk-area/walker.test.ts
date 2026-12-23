import { describe, expect, it } from "vitest";

import { field, polygon, square } from "./areaFixture";
import type { LocalPoint } from "./walkArea";
import {
  AreaWalker,
  resolveContacts,
  separation,
  type Step,
  WalkerGrid,
} from "./walker";
import { EPSILON, ZERO } from "./walkField";

const person = { radius: 0.3, maxSpeed: 1.4 };
const plaza = () => field([polygon("plaza", [square(-5, -5, 5, 5)])]);

// Walks for `seconds` at the longest allowed step, and checks every step.
const walk = (
  walker: AreaWalker,
  wanted: LocalPoint,
  seconds: number,
  each: (step: Step) => void = () => {},
) => {
  const dt = walker.period;
  for (let t = 0; t < seconds; t += dt) each(walker.step(wanted, dt));
};

// Walks a crowd for `seconds` as the page does: every wish first, with the
// separation added and capped at the walker's speed, then the steps, then
// the contacts; and checks every frame.
const walkCrowd = (
  walkers: AreaWalker[],
  wants: LocalPoint[],
  seconds: number,
  each: () => void = () => {},
) => {
  const dt = walkers[0].period;
  for (let t = 0; t < seconds; t += dt) {
    const grid = new WalkerGrid(walkers);
    const wanted = walkers.map((walker, i) => {
      const apart = separation(walker, grid);
      const v = {
        east: wants[i].east + apart.east,
        north: wants[i].north + apart.north,
      };
      const speed = Math.hypot(v.east, v.north);
      const scale = speed > walker.maxSpeed ? walker.maxSpeed / speed : 1;
      return { east: v.east * scale, north: v.north * scale };
    });
    walkers.forEach((walker, i) => walker.step(wanted[i], dt));
    resolveContacts(walkers);
    each();
  }
};

const gap = ([a, b]: AreaWalker[]) =>
  Math.hypot(
    a.position.east - b.position.east,
    a.position.north - b.position.north,
  );

describe("AreaWalker", () => {
  it("stops at the wall and never leaves the region", () => {
    const f = plaza();
    const walker = new AreaWalker({ east: 0, north: 0 }, person, f);
    walk(walker, { east: person.maxSpeed, north: 0 }, 10, () => {
      expect(f.distance(walker.position).d + person.radius).toBeLessThanOrEqual(
        EPSILON,
      );
      expect(walker.outside).toBe(false);
    });
    expect(walker.position.east).toBeCloseTo(5 - person.radius);
    expect(walker.position.north).toBeCloseTo(0);
    expect(walker.velocity.east).toBe(0);
  });

  it("slides along the wall into the corner", () => {
    const walker = new AreaWalker({ east: 4, north: 0 }, person, plaza());
    const s = person.maxSpeed / Math.SQRT2;
    walk(walker, { east: s, north: s }, 10);
    expect(walker.position.east).toBeCloseTo(5 - person.radius);
    expect(walker.position.north).toBeCloseTo(5 - person.radius);
  });

  it("ignores its wish while outside and springs back in", () => {
    const f = plaza();
    const walker = new AreaWalker({ east: 7, north: 0 }, person, f);
    let farthest = 0;
    walk(walker, { east: person.maxSpeed, north: 0 }, 1, () => {
      farthest = Math.max(farthest, walker.position.east);
    });
    expect(walker.outside).toBe(true);
    expect(farthest).toBeLessThanOrEqual(7);
    walk(walker, { east: person.maxSpeed, north: 0 }, 30);
    expect(walker.outside).toBe(false);
    expect(f.distance(walker.position).d + person.radius).toBeLessThanOrEqual(
      EPSILON,
    );
  });

  it("reports the polygons it enters and leaves, leaving late", () => {
    const f = field([
      polygon("west", [square(-10, -5, 0, 5)]),
      polygon("east", [square(0, -5, 10, 5)]),
    ]);
    const walker = new AreaWalker({ east: -1, north: 0 }, person, f);
    const log: string[] = [];
    walk(walker, { east: person.maxSpeed, north: 0 }, 3, (step) => {
      log.push(
        ...step.entered.map((n) => `+${n}`),
        ...step.exited.map((n) => `-${n}`),
      );
    });
    expect(log).toEqual(["+west", "+east", "-west"]);
    expect(walker.inside).toEqual(["east"]);
  });

  it("is squeezed out of a wedge too narrow for it", () => {
    // 0.2 m wide at the west end, 2 m at the east end: it fits from east -5.6.
    const f = field([
      polygon("wedge", [
        [
          { east: -10, north: 0 },
          { east: -10, north: 0.2 },
          { east: 10, north: 2 },
          { east: 10, north: 0 },
          { east: -10, north: 0 },
        ],
      ]),
    ]);
    const walker = new AreaWalker({ east: -8, north: 0.19 }, person, f);
    const over = () => f.distance(walker.position).d + person.radius;
    const before = over();
    walk(walker, { east: 0, north: 0 }, 20);
    expect(walker.position.east).toBeGreaterThan(-7);
    expect(over()).toBeLessThan(before);
    expect(walker.outside).toBe(false);
  });

  it("crosses the gap between two polygons without a jump", () => {
    const tiles = [
      polygon("west", [square(-10, -5, 0, 5)]),
      polygon("east", [square(0.03, -5, 10, 5)]),
    ];
    const bare = field(tiles);
    // The same seam over a road the tiles are painted over.
    const overRoad = field([
      polygon("road", [square(-10, -5, 10, 5)], true, -1),
      ...tiles,
    ]);
    for (const f of [bare, overRoad]) {
      const walker = new AreaWalker({ east: -0.5, north: 0 }, person, f);
      const dt = 1 / 60;
      for (let t = 0; t < 2; t += dt) {
        const before = walker.position;
        const step = walker.step({ east: person.maxSpeed, north: 0 }, dt);
        const moved = Math.hypot(
          walker.position.east - before.east,
          walker.position.north - before.north,
        );
        expect(moved).toBeLessThanOrEqual(person.maxSpeed * dt + 1e-9);
        expect(step.touching).toBe(false);
        expect(walker.outside).toBe(false);
      }
      expect(walker.position.east).toBeGreaterThan(1);
    }
  });

  it("keeps its radius from the concave corner of two overlapping polygons", () => {
    const f = field([
      polygon("a", [square(0, 0, 10, 10)]),
      polygon("b", [square(5, 0, 15, 5)]),
    ]);
    const walker = new AreaWalker({ east: 9, north: 4 }, person, f);
    // The quadrant beyond the corner (10, 5) is off the field: the cylinder
    // never reaches it.
    walk(walker, { east: 1, north: 1 }, 3, () => {
      const { east, north } = walker.position;
      const toCorner = Math.hypot(
        Math.max(0, 10 - east),
        Math.max(0, 5 - north),
      );
      expect(toCorner).toBeGreaterThanOrEqual(person.radius - 1e-6);
    });
  });

  it("walks freely without a field", () => {
    const walker = new AreaWalker({ east: 0, north: 0 }, person);
    walk(walker, { east: 0, north: person.maxSpeed }, 10);
    expect(walker.position.north).toBeGreaterThan(10);
    expect(walker.inside).toEqual([]);
  });

  it("is no longer outside once its field is taken away", () => {
    const walker = new AreaWalker({ east: 7, north: 0 }, person, plaza());
    walker.step({ east: 0, north: 0 }, walker.period);
    expect(walker.outside).toBe(true);
    walker.field = undefined;
    walker.step({ east: 0, north: 0 }, walker.period);
    expect(walker.outside).toBe(false);
  });

  it("caps a step at the time to walk one radius", () => {
    const walker = new AreaWalker({ east: 0, north: 0 }, person);
    walker.velocity = { east: person.maxSpeed, north: 0 };
    walker.step({ east: person.maxSpeed, north: 0 }, 60);
    expect(walker.position.east).toBeCloseTo(person.radius);
  });

  it("meets another walker head-on without overlapping or passing through", () => {
    const f = plaza();
    const body = { ...person, personalSpace: person.radius };
    const walkers = [
      new AreaWalker({ east: -2, north: 0 }, body, f),
      new AreaWalker({ east: 2, north: 0 }, body, f),
    ];
    const reach = 2 * person.radius;
    walkCrowd(
      walkers,
      [
        { east: person.maxSpeed, north: 0 },
        { east: -person.maxSpeed, north: 0 },
      ],
      5,
      () => {
        expect(gap(walkers)).toBeGreaterThanOrEqual(reach - 1e-9);
      },
    );
    expect(gap(walkers)).toBeCloseTo(reach);
    expect(walkers[0].position.east).toBeLessThan(walkers[1].position.east);
  });

  it("moves apart from a walker inside its personal space, even when idle", () => {
    const f = plaza();
    const walkers = [
      new AreaWalker({ east: -0.4, north: 0 }, person, f),
      new AreaWalker({ east: 0.4, north: 0 }, person, f),
    ];
    const still = [ZERO, ZERO];
    walkCrowd(walkers, still, 3);
    expect(gap(walkers)).toBeGreaterThan(0.9);
    expect(gap(walkers)).toBeLessThanOrEqual(2 * walkers[0].personalSpace);
  });

  it("passes a standing walker off its line without touching it", () => {
    const f = plaza();
    const walkers = [
      new AreaWalker({ east: -2, north: 0 }, person, f),
      new AreaWalker({ east: 0, north: 0.3 }, person, f),
    ];
    let closest = Infinity;
    walkCrowd(walkers, [{ east: person.maxSpeed, north: 0 }, ZERO], 4, () => {
      closest = Math.min(closest, gap(walkers));
    });
    expect(closest).toBeGreaterThan(2 * person.radius);
    expect(walkers[0].position.east).toBeGreaterThan(2);
  });

  it("stays out of the wall when another walker pushes it there", () => {
    const f = plaza();
    const wall = 5 - person.radius;
    const walkers = [
      new AreaWalker({ east: wall, north: 0 }, person, f),
      new AreaWalker({ east: 3, north: 0 }, person, f),
    ];
    walkCrowd(walkers, [ZERO, { east: person.maxSpeed, north: 0 }], 5, () => {
      expect(
        f.distance(walkers[0].position).d + person.radius,
      ).toBeLessThanOrEqual(1e-9);
      expect(gap(walkers)).toBeGreaterThanOrEqual(2 * person.radius - 1e-9);
    });
    expect(walkers[1].position.east).toBeCloseTo(wall - 2 * person.radius);
  });

  it("walks as if alone through a pushable walker when it is not pushable", () => {
    const f = plaza();
    const body = { ...person, personalSpace: person.radius };
    const ahead = { east: person.maxSpeed, north: 0 };
    const walkers = [
      new AreaWalker({ east: -2, north: 0 }, { ...body, pushable: false }, f),
      new AreaWalker({ east: 0, north: 0 }, body, f),
    ];
    const alone = new AreaWalker({ east: -2, north: 0 }, body, f);
    walk(alone, ahead, 4);
    walkCrowd(walkers, [ahead, ZERO], 4, () => {
      expect(gap(walkers)).toBeGreaterThanOrEqual(2 * person.radius - 1e-9);
    });
    expect(walkers[0].position.east).toBeCloseTo(alone.position.east, 9);
    expect(walkers[0].position.north).toBeCloseTo(0, 9);
    expect(walkers[1].position.east).toBeGreaterThan(walkers[0].position.east);
  });

  it("is pushed back, though not pushable, by a walker with no room to yield", () => {
    const f = plaza();
    const wall = 5 - person.radius;
    const walkers = [
      new AreaWalker({ east: 3, north: 0 }, { ...person, pushable: false }, f),
      new AreaWalker({ east: wall, north: 0 }, person, f),
    ];
    walkCrowd(walkers, [{ east: person.maxSpeed, north: 0 }, ZERO], 5, () => {
      expect(
        f.distance(walkers[1].position).d + person.radius,
      ).toBeLessThanOrEqual(1e-9);
      expect(gap(walkers)).toBeGreaterThanOrEqual(2 * person.radius - 1e-9);
    });
    expect(walkers[0].position.east).toBeCloseTo(wall - 2 * person.radius);
  });
});

describe("WalkerGrid", () => {
  it("visits every walker within reach of a point once, and only ones nearby", () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const walkers = Array.from(
      { length: 200 },
      () =>
        new AreaWalker(
          { east: random() * 40 - 20, north: random() * 40 - 20 },
          { ...person, personalSpace: 0.3 + random() },
        ),
    );
    const grid = new WalkerGrid(walkers);
    for (const walker of walkers) {
      const reach = walker.personalSpace + grid.personalSpace;
      const found = new Set<AreaWalker>();
      grid.forEachNear(walker.position, reach, (other, index) => {
        expect(walkers[index]).toBe(other);
        expect(found.has(other)).toBe(false);
        found.add(other);
      });
      const distance = (other: AreaWalker) =>
        Math.hypot(
          other.position.east - walker.position.east,
          other.position.north - walker.position.north,
        );
      const within = walkers.filter((other) => distance(other) <= reach);
      const far = walkers.filter((other) => distance(other) > 5 * reach);
      expect(within.every((other) => found.has(other))).toBe(true);
      expect(far.some((other) => found.has(other))).toBe(false);
    }
  });
});
