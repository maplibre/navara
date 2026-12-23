import type { LocalPoint } from "./walkArea";
import { EPSILON, offset, ZERO, type WalkField } from "./walkField";

export type WalkerOptions = {
  /** Radius of the cylinder the walker occupies, in metres. */
  radius: number;
  /** Metres per second. */
  maxSpeed: number;
  /**
   * Radius of the personal space it keeps from other walkers, in metres;
   * twice `radius` when omitted.
   */
  personalSpace?: number;
  /**
   * Whether a contact pushes it; `true` when omitted. One that is not
   * leaves the push to the other walker, and takes only what the other has
   * no room for.
   */
  pushable?: boolean;
};

export type Step = {
  /** Polygons the walker's centre entered this step. */
  entered: string[];
  /** Polygons the walker's centre left this step. */
  exited: string[];
  /** Whether the boundary pushed the walker back this step. */
  touching: boolean;
};

/**
 * A cylinder of `radius` walking in two dimensions, in metres from the
 * area's origin: it chases the velocity it is asked for, slides along the
 * field's boundary and, when it finds itself outside, stops and springs
 * back. Without a field it walks freely.
 */
export class AreaWalker {
  readonly radius: number;
  readonly maxSpeed: number;
  readonly personalSpace: number;
  readonly pushable: boolean;
  position: LocalPoint;
  velocity: LocalPoint = ZERO;
  field: WalkField | undefined;
  /** Polygons holding the walker's centre, updated by `step`. */
  inside: string[] = [];
  /** Whether the centre is off the standable ground, updated by `step`. */
  outside = false;

  constructor(position: LocalPoint, options: WalkerOptions, field?: WalkField) {
    this.position = position;
    this.radius = options.radius;
    this.maxSpeed = options.maxSpeed;
    this.personalSpace = options.personalSpace ?? 2 * options.radius;
    this.pushable = options.pushable ?? true;
    this.field = field;
  }

  /** The time to walk one radius: the unit of the walker's dynamics. */
  get period() {
    return this.radius / this.maxSpeed;
  }

  /** Moves for `dt` seconds (capped at the period) toward `wanted` metres per second. */
  step(wanted: LocalPoint, dt: number): Step {
    const T = this.period;
    dt = Math.min(dt, T);
    const field = this.field;
    const p = this.position;
    let v = this.velocity;

    let push = ZERO;
    this.outside = false;
    if (field) {
      const here = field.distance(p);
      // Outside once the centre itself is off the standable ground; the
      // overlap of the cylinder is for the contact below.
      this.outside = here.d > EPSILON;
      if (this.outside) wanted = ZERO;
      // Critically damped against the chase below; saturates where it
      // would bring the walker back faster than it walks.
      const k = 1 / (4 * T * T);
      const over = Math.min(Math.max(here.d + this.radius, 0), 4 * this.radius);
      push = offset(ZERO, here.normal, -k * over);
    }

    // Semi-implicit Euler: the new velocity moves the position.
    v = {
      east: v.east + ((wanted.east - v.east) / T + push.east) * dt,
      north: v.north + ((wanted.north - v.north) / T + push.north) * dt,
    };
    const speed = Math.hypot(v.east, v.north);
    if (speed > this.maxSpeed) {
      v = {
        east: (v.east * this.maxSpeed) / speed,
        north: (v.north * this.maxSpeed) / speed,
      };
    }
    this.velocity = v;
    const touching = this.settle({
      east: p.east + v.east * dt,
      north: p.north + v.north * dt,
    });
    const next = this.position;

    // Leaves half a radius late, so the polygon tests do not flicker.
    const now = field?.polygonsAt(next) ?? [];
    const near = field?.polygonsAt(next, this.radius / 2) ?? [];
    const entered = now.filter((name) => !this.inside.includes(name));
    const exited = this.inside.filter((name) => !near.includes(name));
    this.inside = [
      ...this.inside.filter((name) => near.includes(name)),
      ...entered,
    ];
    return { entered, exited, touching };
  }

  /**
   * Moves to `next`, kept out of the boundary while inside; whether the
   * boundary pushed back.
   */
  settle(next: LocalPoint) {
    let touching = false;
    const field = this.field;
    if (field && !this.outside) {
      // Once per edge of a corner: the first push can leave the other edge
      // overlapped. In a wedge too narrow for the cylinder the pushes
      // alternate, which walks it out to where it fits.
      for (let pass = 0; pass < 3; pass++) {
        const there = field.distance(next);
        if (there.d + this.radius <= 0) break;
        const n = there.normal;
        next = offset(there.foot, n, -this.radius);
        const v = this.velocity;
        const along = v.east * n.east + v.north * n.north;
        if (along > 0) this.velocity = offset(v, n, -along);
        touching = true;
      }
    }
    this.position = next;
    return touching;
  }
}

/**
 * The walkers binned into square cells as wide as the longest reach between
 * two of them, so that every walker within reach of a point is in its cell
 * or the eight around it: a uniform grid, built again once they have moved.
 */
export class WalkerGrid {
  /** The largest personal space among the walkers. */
  readonly personalSpace: number;
  /** The largest radius among the walkers. */
  readonly radius: number;
  private readonly size: number;
  private readonly cells = new Map<number, number[]>();

  constructor(readonly walkers: AreaWalker[]) {
    let personalSpace = 0;
    let radius = 0;
    for (const walker of walkers) {
      personalSpace = Math.max(personalSpace, walker.personalSpace);
      radius = Math.max(radius, walker.radius);
    }
    this.personalSpace = personalSpace;
    this.radius = radius;
    this.size = Math.max(2 * personalSpace, 2 * radius) || 1;
    walkers.forEach((walker, i) => {
      const key = this.key(
        this.cell(walker.position.east),
        this.cell(walker.position.north),
      );
      const bin = this.cells.get(key);
      if (bin) bin.push(i);
      else this.cells.set(key, [i]);
    });
  }

  private cell(x: number) {
    return Math.floor(x / this.size);
  }

  // One number per cell, for cells within 2^19 of the origin on each axis.
  private key(cx: number, cy: number) {
    return (cx + 2 ** 19) * 2 ** 20 + cy + 2 ** 19;
  }

  /**
   * Calls `visit` with each walker, and its index, in the cells the square of
   * half-width `reach` around `p` touches: every walker within `reach`, and
   * some beyond it.
   */
  forEachNear(
    p: LocalPoint,
    reach: number,
    visit: (walker: AreaWalker, index: number) => void,
  ) {
    const east = this.cell(p.east + reach);
    const north = this.cell(p.north + reach);
    for (let cx = this.cell(p.east - reach); cx <= east; cx++) {
      for (let cy = this.cell(p.north - reach); cy <= north; cy++) {
        const bin = this.cells.get(this.key(cx, cy));
        if (bin) for (const i of bin) visit(this.walkers[i], i);
      }
    }
  }
}

/**
 * The velocity that keeps `walker` its personal space from the walkers of
 * `grid`: away from each one closer than their personal spaces add up to, up
 * to the walker's speed.
 */
export const separation = (
  walker: AreaWalker,
  grid: WalkerGrid,
): LocalPoint => {
  let east = 0;
  let north = 0;
  const reach = walker.personalSpace + grid.personalSpace;
  grid.forEachNear(walker.position, reach, (other) => {
    if (other === walker) return;
    const dx = walker.position.east - other.position.east;
    const dy = walker.position.north - other.position.north;
    const dist = Math.hypot(dx, dy);
    const reach = walker.personalSpace + other.personalSpace;
    if (dist === 0 || dist >= reach) return;
    const push = (((reach - dist) / reach) * walker.maxSpeed) / dist;
    east += dx * push;
    north += dy * push;
  });
  return { east, north };
};

/**
 * Pushes overlapping walkers apart and stops them closing in, once, after
 * they have all stepped: half each, or all of it to the pushable one, and
 * the rest to whichever the boundary leaves room for. Each pair is found
 * once, through a grid of the positions they stepped to.
 */
export const resolveContacts = (walkers: AreaWalker[]) => {
  const grid = new WalkerGrid(walkers);
  walkers.forEach((a, i) => {
    grid.forEachNear(a.position, a.radius + grid.radius, (b, j) => {
      if (j <= i) return;
      const reach = a.radius + b.radius;
      let east = b.position.east - a.position.east;
      let north = b.position.north - a.position.north;
      let dist = Math.hypot(east, north);
      if (dist >= reach) return;
      if (dist === 0) {
        // On the same spot: apart the way they came.
        east = a.velocity.east - b.velocity.east;
        north = a.velocity.north - b.velocity.north;
        dist = Math.hypot(east, north);
        if (dist === 0) return;
      }
      const n = { east: east / dist, north: north / dist };
      const left = () =>
        Math.max(
          0,
          reach -
            Math.hypot(
              b.position.east - a.position.east,
              b.position.north - a.position.north,
            ),
        );
      const share = a.pushable && b.pushable ? 2 : 1;
      if (a.pushable) a.settle(offset(a.position, n, -left() / share));
      if (b.pushable) b.settle(offset(b.position, n, left()));
      a.settle(offset(a.position, n, -left()));
      b.settle(offset(b.position, n, left()));
      const closing =
        (a.velocity.east - b.velocity.east) * n.east +
        (a.velocity.north - b.velocity.north) * n.north;
      if (closing > 0) {
        if (a.pushable) a.velocity = offset(a.velocity, n, -closing / share);
        if (b.pushable) b.velocity = offset(b.velocity, n, closing / share);
      }
    });
  });
};
