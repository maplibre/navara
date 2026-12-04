/** `[west, south, east, north]` in degrees. */
export type Bounds = [number, number, number, number];

export type QuadNode = {
  level: number;
  x: number;
  y: number;
  bounds: Bounds;
  /** Trees drawn by this node: the lowest-`rank` trees not drawn above it. */
  content: number[];
  /** Every tree of the subtree, content included. */
  subtree: number[];
  children: QuadNode[];
  /** Spacing in meters of the trees missing while the node's descendants
   * are not drawn; 0 for a leaf. */
  geometricError: number;
};

const METERS_PER_DEGREE = 111_320;

export function areaMeters([w, s, e, n]: Bounds): number {
  const cosLat = Math.cos((((s + n) / 2) * Math.PI) / 180);
  return (e - w) * cosLat * METERS_PER_DEGREE * (n - s) * METERS_PER_DEGREE;
}

/** A square (in meters) around every point, a little larger than they are. */
export function rootBounds(
  lng: ArrayLike<number>,
  lat: ArrayLike<number>,
): Bounds {
  let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < lng.length; i++) {
    [w, e] = [Math.min(w, lng[i]), Math.max(e, lng[i])];
    [s, n] = [Math.min(s, lat[i]), Math.max(n, lat[i])];
  }
  const cosLat = Math.cos((((s + n) / 2) * Math.PI) / 180);
  const side = Math.max((e - w) * cosLat, n - s, 1e-6) * 1.0001;
  const [cx, cy] = [(w + e) / 2, (s + n) / 2];
  return [
    cx - side / cosLat / 2,
    cy - side / 2,
    cx + side / cosLat / 2,
    cy + side / 2,
  ];
}

/**
 * Splits trees into a quadtree for ADD refinement: each node draws at most
 * `maxPerNode` trees, the lowest `rank` of those not drawn by its ancestors,
 * and hands the rest to its quadrants. A stable `rank` per tree (a hash of
 * its position) makes every level a uniform sample that its children only
 * add to.
 */
export function buildQuadtree(
  lng: ArrayLike<number>,
  lat: ArrayLike<number>,
  rank: ArrayLike<number>,
  bounds: Bounds,
  maxPerNode: number,
  maxLevel = 24,
): QuadNode {
  const inside = ([w, s, e, n]: Bounds, i: number) =>
    lng[i] >= w && lng[i] < e && lat[i] >= s && lat[i] < n;

  const build = (
    trees: number[],
    nodeBounds: Bounds,
    level: number,
    x: number,
    y: number,
    drawnAbove: number[],
  ): QuadNode => {
    const node: QuadNode = {
      level,
      x,
      y,
      bounds: nodeBounds,
      content: trees,
      subtree: trees,
      children: [],
      geometricError: 0,
    };
    if (trees.length <= maxPerNode || level >= maxLevel) return node;

    const sorted = [...trees].sort((a, b) => rank[a] - rank[b]);
    node.content = sorted.slice(0, maxPerNode);
    const rest = sorted.slice(maxPerNode);
    const drawn = [...drawnAbove, ...node.content];
    const [w, s, e, n] = nodeBounds;
    const [mx, my] = [(w + e) / 2, (s + n) / 2];
    for (const [dx, dy] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ] as const) {
      const child: Bounds = [
        dx ? mx : w,
        dy ? my : s,
        dx ? e : mx,
        dy ? n : my,
      ];
      const childTrees = rest.filter((i) => inside(child, i));
      if (childTrees.length === 0) continue;
      node.children.push(
        build(
          childTrees,
          child,
          level + 1,
          2 * x + dx,
          2 * y + dy,
          drawn.filter((i) => inside(child, i)),
        ),
      );
    }
    node.geometricError = Math.max(
      Math.sqrt(areaMeters(nodeBounds) / drawn.length),
      ...node.children.map((c) => c.geometricError),
    );
    return node;
  };

  const all = Array.from({ length: lng.length }, (_, i) => i);
  return build(all, bounds, 0, 0, 0, []);
}
