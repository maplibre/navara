/**
 * Thinning of leaf geometry for lower levels of detail: keeps an even share
 * of the leaves and grows each kept leaf, so the crown keeps its cover.
 */

/** How much a kept leaf may grow: past this, large flat cards show. */
const MAX_GROWTH = 4;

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

/**
 * The triangles of `indices` left after keeping about `target` of them, in
 * whole connected pieces (leaves): vertices at the same position join a
 * piece, so seams split in the file do not split a leaf. A kept piece grows
 * by `1 / √share` (at most `MAX_GROWTH`) around its center, so the kept
 * leaves cover about the area all of them did. Moves the kept vertices of
 * `positions` in place.
 */
export function thinComponents(
  indices: Uint32Array,
  positions: Float32Array,
  target: number,
): Uint32Array {
  const triangles = indices.length / 3;
  if (target >= triangles) return indices;
  const { pieceOf, count } = pieces(indices, positions);
  const share = target / triangles;
  const keep = new Uint8Array(count).map((_, p) => (unit(p) < share ? 1 : 0));
  const growth = Math.min(1 / Math.sqrt(share), MAX_GROWTH);
  const out: number[] = [];
  const moved = new Uint8Array(positions.length / 3);
  // Each kept piece's center, from its triangles' vertices.
  const center = new Float64Array(count * 4);
  for (let t = 0; t < triangles; t++) {
    const p = pieceOf[t];
    if (!keep[p]) continue;
    for (let k = 0; k < 3; k++) {
      const v = indices[t * 3 + k];
      center[p * 4] += positions[v * 3];
      center[p * 4 + 1] += positions[v * 3 + 1];
      center[p * 4 + 2] += positions[v * 3 + 2];
      center[p * 4 + 3] += 1;
    }
  }
  for (let t = 0; t < triangles; t++) {
    const p = pieceOf[t];
    if (!keep[p]) continue;
    for (let k = 0; k < 3; k++) {
      const v = indices[t * 3 + k];
      out.push(v);
      if (moved[v]) continue;
      moved[v] = 1;
      const n = center[p * 4 + 3];
      for (let a = 0; a < 3; a++) {
        const c = center[p * 4 + a] / n;
        positions[v * 3 + a] = c + (positions[v * 3 + a] - c) * growth;
      }
    }
  }
  return Uint32Array.from(out);
}
