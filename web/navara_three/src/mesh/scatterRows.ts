// Only plain math: tested without three.js or the glTF loader.

/** One row of a moving scatter: its instances in the order they drive. */
type Row = {
  /** Instance indices, first to last. */
  members: Uint32Array;
  /** Per member: meters along the row from the first, through the members
   * before it. */
  arcs: Float64Array;
  /** Meters from the first member to the last. */
  length: number;
  /** Meters an instance drives before it is back where it started: the row
   * and one gap more, which it spends off the row. */
  loop: number;
  /** A sphere around its places: center and radius. */
  bounds: [number, number, number, number];
};

/**
 * The rows of a tile's scatter instances along lines, read from the engine's
 * links: each instance links to the next one of its row (in the direction the
 * row drives), and the last of a row to none. An instance of a moving scatter
 * keeps its model and size and drives through the places of the instances
 * after it; past the last it leaves the row and comes back in at the first
 * place, a gap later.
 */
export class ScatterRows {
  private readonly rows: Row[];
  /** Per instance: its row, or -1 when it is in none (it stands still). */
  readonly rowOf: Int32Array;
  private constructor(rows: Row[], rowOf: Int32Array) {
    this.rows = rows;
    this.rowOf = rowOf;
  }

  /**
   * The rows linked by `steps` (per instance, the index step to the next
   * instance of its row, `0` for none) over feet at `positions` (3 floats per
   * instance), or `undefined` when no instance links to another.
   */
  static from(
    steps: ArrayLike<number>,
    positions: ArrayLike<number>,
  ): ScatterRows | undefined {
    const count = steps.length;
    const next = new Int32Array(count).fill(-1);
    const hasBefore = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      const to = i + steps[i];
      if (steps[i] === 0 || to < 0 || to >= count) continue;
      next[i] = to;
      hasBefore[to] = 1;
    }
    const rowOf = new Int32Array(count).fill(-1);
    const rows: Row[] = [];
    for (let first = 0; first < count; first++) {
      if (hasBefore[first] || next[first] < 0) continue;
      const members: number[] = [];
      // A link back into the row would loop forever: stop at a visited one.
      for (let i = first; i >= 0 && rowOf[i] < 0; i = next[i]) {
        rowOf[i] = rows.length;
        members.push(i);
      }
      rows.push({
        members: Uint32Array.from(members),
        arcs: new Float64Array(members.length),
        length: 0,
        loop: 0,
        bounds: [0, 0, 0, 0],
      });
    }
    if (rows.length === 0) return undefined;
    const result = new ScatterRows(rows, rowOf);
    result.measure(positions);
    return result;
  }

  /** Measures the rows again over feet at `positions` (the terrain changed). */
  measure(positions: ArrayLike<number>) {
    for (const row of this.rows) {
      const { members, arcs } = row;
      let length = 0;
      for (let k = 1; k < members.length; k++) {
        const a = members[k - 1] * 3;
        const b = members[k] * 3;
        length += Math.hypot(
          positions[b] - positions[a],
          positions[b + 1] - positions[a + 1],
          positions[b + 2] - positions[a + 2],
        );
        arcs[k] = length;
      }
      row.length = length;
      row.loop = length + length / Math.max(members.length - 1, 1);
      // Around the box of its places.
      const lo = [Infinity, Infinity, Infinity];
      const hi = [-Infinity, -Infinity, -Infinity];
      for (const i of members) {
        for (let c = 0; c < 3; c++) {
          lo[c] = Math.min(lo[c], positions[i * 3 + c]);
          hi[c] = Math.max(hi[c], positions[i * 3 + c]);
        }
      }
      row.bounds = [
        (lo[0] + hi[0]) / 2,
        (lo[1] + hi[1]) / 2,
        (lo[2] + hi[2]) / 2,
        Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2,
      ];
    }
  }

  /**
   * Where each instance of a row is once every instance has driven
   * `travelled` meters (negative: backward), over feet at `anchors`. Calls
   * `place(i, x, y, z, dx, dy, dz, from, to, f)` with its foot and the row's
   * direction there (a unit vector), between the places of instances `from`
   * and `to` at fraction `f` of the way, or `place(i)` alone when it is off
   * its row.
   * A row whose bounds `shows` (center, radius) rejects is not driven: every
   * instance of it gets `place(i)`.
   */
  drive(
    travelled: number,
    anchors: ArrayLike<number>,
    place: (
      i: number,
      x?: number,
      y?: number,
      z?: number,
      dx?: number,
      dy?: number,
      dz?: number,
      from?: number,
      to?: number,
      f?: number,
    ) => void,
    shows?: (x: number, y: number, z: number, radius: number) => boolean,
  ) {
    for (const { members, arcs, length, loop, bounds } of this.rows) {
      const last = members.length - 1;
      if (shows && !shows(bounds[0], bounds[1], bounds[2], bounds[3])) {
        for (const i of members) place(i);
        continue;
      }
      for (let k = 0; k <= last; k++) {
        const i = members[k];
        if (loop <= 0) {
          place(i);
          continue;
        }
        const s = mod(arcs[k] + travelled, loop);
        if (s > length) {
          place(i);
          continue;
        }
        // The gap holding `s`: arcs[j] <= s < arcs[j + 1].
        let lo = 0;
        let hi = last;
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if (arcs[mid] <= s) lo = mid;
          else hi = mid;
        }
        const j = Math.min(lo, last - 1);
        const span = arcs[j + 1] - arcs[j];
        const f = span > 0 ? (s - arcs[j]) / span : 0;
        const a = members[j] * 3;
        const b = members[j + 1] * 3;
        // The direction turns smoothly from one place's to the next's.
        tangent(members, j, anchors, _t0);
        tangent(members, j + 1, anchors, _t1);
        const dx = _t0[0] + f * (_t1[0] - _t0[0]);
        const dy = _t0[1] + f * (_t1[1] - _t0[1]);
        const dz = _t0[2] + f * (_t1[2] - _t0[2]);
        const n = Math.hypot(dx, dy, dz) || 1;
        place(
          i,
          anchors[a] + f * (anchors[b] - anchors[a]),
          anchors[a + 1] + f * (anchors[b + 1] - anchors[a + 1]),
          anchors[a + 2] + f * (anchors[b + 2] - anchors[a + 2]),
          dx / n,
          dy / n,
          dz / n,
          members[j],
          members[j + 1],
          f,
        );
      }
    }
  }
}

const _t0: [number, number, number] = [0, 0, 0];
const _t1: [number, number, number] = [0, 0, 0];

/** The row's direction at its `k`th member: from the place before it to the
 * one after (one-sided at the ends), a unit vector. */
function tangent(
  members: Uint32Array,
  k: number,
  anchors: ArrayLike<number>,
  out: [number, number, number],
) {
  const a = members[Math.max(k - 1, 0)] * 3;
  const b = members[Math.min(k + 1, members.length - 1)] * 3;
  const x = anchors[b] - anchors[a];
  const y = anchors[b + 1] - anchors[a + 1];
  const z = anchors[b + 2] - anchors[a + 2];
  const n = Math.hypot(x, y, z) || 1;
  out[0] = x / n;
  out[1] = y / n;
  out[2] = z / n;
}

function mod(a: number, n: number) {
  return ((a % n) + n) % n;
}
