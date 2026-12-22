import type { LocalPoint, WalkArea } from "./walkArea";

export type Distance = {
  /** Signed distance to the boundary of the standable region, negative inside. */
  d: number;
  /** The nearest point of the boundary. */
  foot: LocalPoint;
  /** Unit vector out of the region at `foot`; zero when no boundary was found. */
  normal: LocalPoint;
};

/**
 * Rectangles drawn side by side in the CMS leave gaps of a few centimetres;
 * a gap this narrow with walkable ground on both sides is standable, and an
 * edge with standable ground on both sides is no boundary.
 */
export const EPSILON = 0.05;

/**
 * Where a walker may stand: the area's polygons painted in order, a walkable
 * one adding its interior and a blocked one taking its interior away, each
 * over whatever came before it.
 */
export type WalkField = {
  /** Distance to the boundary of the standable region. */
  distance: (p: LocalPoint) => Distance;
  /** Names of the polygons whose outline holds `p`, up to `margin` outside it. */
  polygonsAt: (p: LocalPoint, margin?: number) => string[];
  /**
   * A point at least `inset` inside the region, in the named polygon, or in
   * one of the named polygons as likely as its area, when given; nothing when
   * none fits or a name is not walkable.
   */
  randomPoint: (
    inset: number,
    within?: string | string[],
  ) => LocalPoint | undefined;
  pointByName: (name: string) => LocalPoint | undefined;
  /** The names of the walkable polygons, in paint order. */
  walkable: string[];
  /**
   * The names of the walkable polygons a walker of radius `inset` reaches
   * from the named one through where their outlines overlap, the named one
   * first; none for a name that is not walkable.
   */
  island: (name: string, inset: number) => string[];
};

type Polygon = Extract<WalkArea["features"][number], { kind: "polygon" }>;
type Bounds = { west: number; south: number; east: number; north: number };
type Edge = { a: LocalPoint; b: LocalPoint; normal: LocalPoint };
type Outline = { polygon: Polygon; edges: Edge[] };

const RANDOM_TRIES = 64;
// Probes per side over where the boxes of two polygons overlap.
const JOIN_PROBES = 16;
export const ZERO: LocalPoint = { east: 0, north: 0 };

/** The box around `rings`. */
export const bounds = (rings: LocalPoint[][]): Bounds => {
  const box = {
    west: Infinity,
    south: Infinity,
    east: -Infinity,
    north: -Infinity,
  };
  for (const ring of rings) {
    for (const p of ring) {
      box.west = Math.min(box.west, p.east);
      box.south = Math.min(box.south, p.north);
      box.east = Math.max(box.east, p.east);
      box.north = Math.max(box.north, p.north);
    }
  }
  return box;
};

/** `p` moved `scale` times `by`. */
export const offset = (
  p: LocalPoint,
  by: LocalPoint,
  scale: number,
): LocalPoint => ({
  east: p.east + by.east * scale,
  north: p.north + by.north * scale,
});

/** The rings' edges with their outward normals; a repeated position makes no edge. */
export const edges = (rings: LocalPoint[][]): Edge[] =>
  rings.flatMap((ring) =>
    ring.slice(0, -1).flatMap((a, i) => {
      const b = ring[i + 1];
      const length = Math.hypot(b.east - a.east, b.north - a.north);
      if (length === 0) return [];
      return [
        {
          a,
          b,
          normal: {
            east: (b.north - a.north) / length,
            north: 0 - (b.east - a.east) / length,
          },
        },
      ];
    }),
  );

const along = (a: LocalPoint, b: LocalPoint, t: number): LocalPoint => ({
  east: a.east + t * (b.east - a.east),
  north: a.north + t * (b.north - a.north),
});

// The nearest point of the segment and the distance to it.
const foot = ({ a, b }: Edge, p: LocalPoint) => {
  const east = b.east - a.east;
  const north = b.north - a.north;
  const t = Math.min(
    1,
    Math.max(
      0,
      ((p.east - a.east) * east + (p.north - a.north) * north) /
        (east * east + north * north),
    ),
  );
  const q = along(a, b, t);
  return { q, dist: Math.hypot(p.east - q.east, p.north - q.north) };
};

// The fractions along `edge` where `other` crosses its line or the probe
// lines an epsilon to either side: the ground at the probes changes nowhere
// else.
const cuts = (edge: Edge, other: Edge, into: number[]) => {
  const ex = edge.b.east - edge.a.east;
  const ey = edge.b.north - edge.a.north;
  const ox = other.b.east - other.a.east;
  const oy = other.b.north - other.a.north;
  const den = ex * oy - ey * ox;
  if (den === 0) return;
  for (const side of [-1, 0, 1]) {
    const dx = other.a.east - edge.a.east - side * EPSILON * edge.normal.east;
    const dy =
      other.a.north - edge.a.north - side * EPSILON * edge.normal.north;
    const t = (dx * oy - dy * ox) / den;
    const u = (dx * ey - dy * ex) / den;
    if (t > 0 && t < 1 && u >= 0 && u <= 1) into.push(t);
  }
};

// Even-odd over every ring, so holes count as outside.
const contains = (rings: LocalPoint[][], p: LocalPoint) => {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0; i + 1 < ring.length; i++) {
      const a = ring[i];
      const b = ring[i + 1];
      if (a.north > p.north !== b.north > p.north) {
        const crossing =
          a.east +
          ((p.north - a.north) * (b.east - a.east)) / (b.north - a.north);
        if (p.east < crossing) inside = !inside;
      }
    }
  }
  return inside;
};

// The nearest point of one polygon's outline, with its edge's normal.
const outlineFoot = ({ edges }: Outline, p: LocalPoint) =>
  edges.reduce(
    (best, edge) => {
      const { q, dist } = foot(edge, p);
      return dist < best.dist ? { q, dist, normal: edge.normal } : best;
    },
    { q: p, dist: Infinity, normal: ZERO },
  );

// Signed distance to one polygon's own outline.
const polygonDistance = (outline: Outline, p: LocalPoint) => {
  const { dist } = outlineFoot(outline, p);
  return contains(outline.polygon.rings, p) ? -dist : dist;
};

/** The field of `area`, or nothing when no polygon is walkable. */
export const buildWalkField = (area: WalkArea): WalkField | undefined => {
  const polygons = area.features.filter(
    (f): f is Polygon => f.kind === "polygon",
  );
  const walkable = polygons.filter((f) => !f.blocked);
  if (walkable.length === 0) return undefined;
  // One of the given walkable polygons, as likely as the area of its box:
  // the box around them all is mostly empty once they lie apart.
  const boxes = walkable.map((f) => bounds(f.rings));
  const weights = boxes.map((b) => (b.east - b.west) * (b.north - b.south));
  const everyone = walkable.map((_, i) => i);
  const someOf = (indices: number[]) => {
    let r = Math.random() * indices.reduce((sum, i) => sum + weights[i], 0);
    for (const i of indices) {
      r -= weights[i];
      if (r < 0) return i;
    }
    return indices[indices.length - 1];
  };
  const points = area.features.flatMap((f) => (f.kind === "point" ? [f] : []));
  const outlines: Outline[] = polygons.map((polygon) => ({
    polygon,
    edges: edges(polygon.rings),
  }));
  const allEdges = outlines.flatMap((o) => o.edges);

  // Whether the last polygon painted over `p` is walkable; nothing where none is.
  const painted = (p: LocalPoint) => {
    let on: boolean | undefined;
    for (const f of polygons) if (contains(f.rings, p)) on = !f.blocked;
    return on;
  };
  // Painted walkable, or in a gap narrower than EPSILON: between two outlines
  // on opposite sides of `p`, each with painted walkable ground just beyond it.
  const standable = (p: LocalPoint) => {
    if (painted(p)) return true;
    const sides = outlines.flatMap((o) => {
      const { q, dist, normal } = outlineFoot(o, p);
      if (dist > EPSILON) return [];
      const away =
        dist > 0
          ? {
              east: (q.east - p.east) / dist,
              north: (q.north - p.north) / dist,
            }
          : normal;
      return painted(offset(q, away, EPSILON)) ? [{ dist, away }] : [];
    });
    return sides.some((a, i) =>
      sides
        .slice(i + 1)
        .some(
          (b) =>
            a.dist + b.dist <= EPSILON &&
            a.away.east * b.away.east + a.away.north * b.away.north <= 0,
        ),
    );
  };

  // The boundary: the pieces of the outline edges with standable ground on
  // one side only. A shared edge, or one painted over, is no boundary.
  const boundary: Edge[] = [];
  for (const edge of allEdges) {
    const ts = [0, 1];
    for (const other of allEdges) if (other !== edge) cuts(edge, other, ts);
    ts.sort((x, y) => x - y);
    for (let i = 0; i + 1 < ts.length; i++) {
      if (ts[i + 1] - ts[i] < 1e-9) continue;
      const mid = along(edge.a, edge.b, (ts[i] + ts[i + 1]) / 2);
      const ahead = standable(offset(mid, edge.normal, EPSILON));
      if (ahead === standable(offset(mid, edge.normal, -EPSILON))) continue;
      boundary.push({
        a: along(edge.a, edge.b, ts[i]),
        b: along(edge.a, edge.b, ts[i + 1]),
        normal: ahead ? offset(ZERO, edge.normal, -1) : edge.normal,
      });
    }
  }

  // The nearest piece of the boundary.
  const distance = (p: LocalPoint): Distance => {
    let dist = Infinity;
    let at = p;
    let normal = ZERO;
    for (const piece of boundary) {
      const { q, dist: here } = foot(piece, p);
      if (here < dist) {
        dist = here;
        at = q;
        normal = piece.normal;
      }
    }
    if (dist === Infinity) return { d: Infinity, foot: p, normal: ZERO };
    return { d: standable(p) ? -dist : dist, foot: at, normal };
  };

  const polygonsAt = (p: LocalPoint, margin = 0) =>
    outlines
      .filter((o) => polygonDistance(o, p) <= margin)
      .map((o) => o.polygon.name);

  const randomPoint = (inset: number, within?: string | string[]) => {
    const names = typeof within === "string" ? [within] : within;
    const indices =
      names === undefined
        ? everyone
        : names.map((name) => walkable.findIndex((f) => f.name === name));
    if (indices.length === 0 || indices.includes(-1)) return undefined;
    for (let i = 0; i < RANDOM_TRIES; i++) {
      const index = someOf(indices);
      const box = boxes[index];
      const p = {
        east: box.west + Math.random() * (box.east - box.west),
        north: box.south + Math.random() * (box.north - box.south),
      };
      if (distance(p).d + inset > 0) continue;
      if (names === undefined || contains(walkable[index].rings, p)) return p;
    }
    return undefined;
  };

  // Whether a walker of radius `inset` can stand where the outlines of two
  // walkable polygons overlap, a gap narrower than EPSILON between them
  // included.
  const joined = (a: number, b: number, inset: number) => {
    const west = Math.max(boxes[a].west, boxes[b].west) - EPSILON;
    const south = Math.max(boxes[a].south, boxes[b].south) - EPSILON;
    const east = Math.min(boxes[a].east, boxes[b].east) + EPSILON;
    const north = Math.min(boxes[a].north, boxes[b].north) + EPSILON;
    if (west > east || south > north) return false;
    for (let i = 0; i < JOIN_PROBES; i++) {
      for (let j = 0; j < JOIN_PROBES; j++) {
        const p = {
          east: west + ((i + 0.5) / JOIN_PROBES) * (east - west),
          north: south + ((j + 0.5) / JOIN_PROBES) * (north - south),
        };
        if (distance(p).d + inset > 0) continue;
        const names = polygonsAt(p, EPSILON);
        if (
          names.includes(walkable[a].name) &&
          names.includes(walkable[b].name)
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const island = (name: string, inset: number) => {
    const found = [walkable.findIndex((f) => f.name === name)];
    if (found[0] < 0) return [];
    // Visits the polygons pushed while it runs: a breadth-first search.
    for (const from of found) {
      for (const i of everyone) {
        if (!found.includes(i) && joined(from, i, inset)) found.push(i);
      }
    }
    return found.map((i) => walkable[i].name);
  };

  const pointByName = (name: string) =>
    points.find((f) => f.name === name)?.position;

  return {
    distance,
    polygonsAt,
    randomPoint,
    pointByName,
    walkable: walkable.map((f) => f.name),
    island,
  };
};
