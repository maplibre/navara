/**
 * Leaves of a model: telling them from its trunk and branches, and thinning
 * them for lower levels of detail, which keeps an even share of the leaves
 * and grows each kept leaf, so the crown keeps its cover.
 */

/** How much a kept leaf may grow: past this, large flat cards show. */
const MAX_GROWTH = 4;

const FOLIAGE_PIECES = 200;
const FOLIAGE_PIECE_TRIANGLES = 64;

/** A piece longer than this many times the typical one is a trunk or a
 * branch among leaves, however few triangles it has. */
const FOLIAGE_PIECE_LENGTH = 3;

export type Box = { min: number[]; max: number[] };

const emptyBox = (): Box => ({
  min: [Infinity, Infinity, Infinity],
  max: [-Infinity, -Infinity, -Infinity],
});

function include({ min, max }: Box, positions: Float32Array, vertex: number) {
  for (let a = 0; a < 3; a++) {
    min[a] = Math.min(min[a], positions[vertex * 3 + a]);
    max[a] = Math.max(max[a], positions[vertex * 3 + a]);
  }
}

/** The box around the vertices that all of `parts` use. */
export function boxAround(
  parts: { indices: Uint32Array; positions: Float32Array }[],
): Box {
  const box = emptyBox();
  for (const { indices, positions } of parts)
    for (const vertex of indices) include(box, positions, vertex);
  return box;
}

/** A stable number in [0, 1) from an integer. */
const unit = (n: number) => {
  const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
};

/** Each triangle's piece (vertices at one position or in one triangle join
 * a piece), numbered by first appearance, and the number of pieces. */
export function pieces(
  indices: Uint32Array,
  positions: Float32Array,
): { pieceOf: Int32Array; count: number } {
  const triangles = indices.length / 3;
  // Union-find over vertices, joined by triangle and by position.
  const parent = new Int32Array(positions.length / 3).map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const join = (a: number, b: number) => {
    const [ra, rb] = [find(a), find(b)];
    if (ra !== rb) parent[ra] = rb;
  };
  const byPosition = new Map<string, number>();
  for (let v = 0; v < parent.length; v++) {
    const key = `${positions[v * 3]},${positions[v * 3 + 1]},${positions[v * 3 + 2]}`;
    const first = byPosition.get(key);
    if (first === undefined) byPosition.set(key, v);
    else join(v, first);
  }
  for (let t = 0; t < triangles; t++) {
    join(indices[t * 3], indices[t * 3 + 1]);
    join(indices[t * 3], indices[t * 3 + 2]);
  }
  // Pieces in a stable order, numbered by first appearance.
  const piece = new Map<number, number>();
  const pieceOf = new Int32Array(triangles);
  for (let t = 0; t < triangles; t++) {
    const r = find(indices[t * 3]);
    let p = piece.get(r);
    if (p === undefined) piece.set(r, (p = piece.size));
    pieceOf[t] = p;
  }
  return { pieceOf, count: piece.size };
}

/** The triangles `indices` as leaves and as the surfaces (trunk, branches,
 * walls) among them, either of which may be empty. A leaf is a separate piece
 * of few triangles, or with a see-through material, of a small share of them,
 * and not much longer than the other such pieces; without such a material,
 * only many leaves are leaves. */
export function splitLeaves(
  indices: Uint32Array<ArrayBuffer>,
  positions: Float32Array,
  seeThrough: boolean,
): { leaves: Uint32Array<ArrayBuffer>; surfaces: Uint32Array<ArrayBuffer> } {
  const { pieceOf, count } = pieces(indices, positions);
  const sizes = new Uint32Array(count);
  for (const p of pieceOf) sizes[p]++;
  const most = seeThrough
    ? Math.max(FOLIAGE_PIECE_TRIANGLES, pieceOf.length / FOLIAGE_PIECES)
    : FOLIAGE_PIECE_TRIANGLES;
  const boxes = Array.from(sizes, emptyBox);
  indices.forEach((v, i) =>
    include(boxes[pieceOf[Math.floor(i / 3)]], positions, v),
  );
  const lengths = boxes.map(({ min, max }) =>
    Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]),
  );
  const light = lengths.filter((_, p) => sizes[p] <= most);
  const typical = light.sort((a, b) => a - b)[Math.floor(light.length / 2)];
  const leaf = lengths.map(
    (length, p) => sizes[p] <= most && length <= typical * FOLIAGE_PIECE_LENGTH,
  );
  const any = seeThrough || leaf.filter(Boolean).length >= FOLIAGE_PIECES;
  const isLeaf = (i: number) => any && leaf[pieceOf[Math.floor(i / 3)]];
  return {
    leaves: indices.filter((_, i) => isLeaf(i)),
    surfaces: indices.filter((_, i) => !isLeaf(i)),
  };
}

/**
 * The triangles of `indices` left after keeping about `target` of them, in
 * whole connected pieces (leaves): vertices at the same position join a
 * piece, so seams split in the file do not split a leaf. A kept piece grows
 * by `1 / √share` of what is kept (at most `MAX_GROWTH`) around its center, so
 * the kept leaves cover about the area all of them did, but along each axis
 * stays in `box`, the one around all the model's leaves: the crown never
 * reaches farther than before. Moves the kept vertices of `positions` in
 * place.
 */
export function thinComponents(
  indices: Uint32Array,
  positions: Float32Array,
  target: number,
  box = boxAround([{ indices, positions }]),
): Uint32Array {
  const triangles = indices.length / 3;
  if (target >= triangles) return indices;
  const { pieceOf, count } = pieces(indices, positions);
  const share = target / triangles;
  const keep = new Uint8Array(count).map((_, p) => (unit(p) < share ? 1 : 0));
  // A share of few pieces may be none: one stays.
  if (!keep.includes(1)) keep[0] = 1;
  const left = pieceOf.reduce((n, p) => n + keep[p], 0);
  const growth = Math.min(Math.sqrt(triangles / left), MAX_GROWTH);
  const out: number[] = [];
  const moved = new Uint8Array(positions.length / 3);
  const boxes = Array.from(keep, (kept) => (kept ? emptyBox() : undefined));
  // Each kept piece's center, from its triangles' vertices.
  const center = new Float64Array(count * 4);
  for (let t = 0; t < triangles; t++) {
    const p = pieceOf[t];
    const own = boxes[p];
    if (!own) continue;
    for (let k = 0; k < 3; k++) {
      const v = indices[t * 3 + k];
      include(own, positions, v);
      center[p * 4] += positions[v * 3];
      center[p * 4 + 1] += positions[v * 3 + 1];
      center[p * 4 + 2] += positions[v * 3 + 2];
      center[p * 4 + 3] += 1;
    }
  }
  // Per axis, the factor and the offset that grow a piece inside the box.
  const placed = boxes.map(
    (own, p) =>
      own &&
      [0, 1, 2].map((a) => {
        const size = own.max[a] - own.min[a];
        const room = box.max[a] - box.min[a];
        const by = size > 0 ? Math.min(growth, room / size) : growth;
        const c = center[p * 4 + a] / center[p * 4 + 3];
        const low = box.min[a] - (c + (own.min[a] - c) * by);
        const high = box.max[a] - (c + (own.max[a] - c) * by);
        return { by, move: c * (1 - by) + Math.max(low, Math.min(high, 0)) };
      }),
  );
  for (let t = 0; t < triangles; t++) {
    const place = placed[pieceOf[t]];
    if (!place) continue;
    for (let k = 0; k < 3; k++) {
      const v = indices[t * 3 + k];
      out.push(v);
      if (moved[v]) continue;
      moved[v] = 1;
      for (let a = 0; a < 3; a++)
        positions[v * 3 + a] =
          positions[v * 3 + a] * place[a].by + place[a].move;
    }
  }
  return Uint32Array.from(out);
}
