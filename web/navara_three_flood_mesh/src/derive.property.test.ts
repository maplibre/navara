import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  extendValues,
  fillNearestValues,
  nodeNeighbors,
  signedDistance,
  squaredDistanceTo,
} from "./derive";

/** A grid of up to 8 × 8 cells and a mask over it. */
const maskedGrid = fc
  .record({
    width: fc.integer({ min: 1, max: 8 }),
    height: fc.integer({ min: 1, max: 8 }),
  })
  .chain(({ width, height }) =>
    fc.record({
      width: fc.constant(width),
      height: fc.constant(height),
      mask: fc.oneof(
        fc.uint8Array({
          min: 0,
          max: 1,
          minLength: width * height,
          maxLength: width * height,
        }),
        // Empty and full masks.
        fc
          .constantFrom(0, 1)
          .map((bit) => new Uint8Array(width * height).fill(bit)),
      ),
      dx: fc.double({ min: 0.5, max: 50, noNaN: true }),
      dy: fc.double({ min: 0.5, max: 50, noNaN: true }),
    }),
  );

describe("squaredDistanceTo", () => {
  /** The transform gives the exact squared distance to the nearest masked cell, for any mask and cell spacing. */
  it("equals the brute-force squared distance to the nearest masked cell, with any spacing", async () => {
    await fc.assert(
      fc.property(maskedGrid, ({ width, height, mask, dx, dy }) => {
        const d = squaredDistanceTo(mask, width, height, dx, dy);
        for (let i = 0; i < mask.length; i++) {
          let best = Infinity;
          for (let j = 0; j < mask.length; j++) {
            if (!mask[j]) continue;
            const sx = ((j % width) - (i % width)) * dx;
            const sy = (Math.floor(j / width) - Math.floor(i / width)) * dy;
            best = Math.min(best, sx * sx + sy * sy);
          }
          // Without a masked cell, every cell stays far.
          const right =
            best === Infinity ? d[i] > 1e19 : Math.abs(d[i] - best) < 1e-6;
          expect({ cell: i, right }).toEqual({ cell: i, right: true });
        }
      }),
      { seed: 7, numRuns: 200 },
    );
  });
});

describe("signedDistance", () => {
  /** The sign of the distance tells a wet cell from a dry one, so the shoreline lies between them. */
  it("is negative at the wet cells and positive at the dry ones", async () => {
    await fc.assert(
      fc.property(maskedGrid, ({ width, height, mask, dx, dy }) => {
        const d = signedDistance(mask, width, height, dx, dy);
        const signs = Array.from(d, Math.sign);
        expect(signs).toEqual(Array.from(mask, (wet) => (wet ? -1 : 1)));
      }),
      { seed: 7, numRuns: 200 },
    );
  });
});

describe("extendValues", () => {
  /** Extending values keeps the known ones and fills every reachable node with a value inside their range. */
  it("keeps the known values, fills each node reachable from one within their range, and leaves the rest", async () => {
    await fc.assert(
      fc.property(
        maskedGrid.chain((grid) =>
          fc.record({
            grid: fc.constant(grid),
            values: fc.array(
              fc.oneof(
                fc.double({ min: -100, max: 100, noNaN: true }),
                fc.constant(NaN),
              ),
              { minLength: grid.mask.length, maxLength: grid.mask.length },
            ),
          }),
        ),
        ({ grid: { width, height, mask }, values }) => {
          // The masked cells are the nodes.
          const nodeAt = new Int32Array(mask.length).fill(-1);
          const cells: number[] = [];
          mask.forEach((m, i) => {
            if (m) nodeAt[i] = cells.push(i) - 1;
          });
          const nodes = Uint32Array.from(cells);
          const neighbors = nodeNeighbors(nodes, nodeAt, width, height);
          const known = Float32Array.from(cells, (c) => values[c]);
          const out = known.slice();
          extendValues(out, neighbors);

          // Reachable from a known node, breadth-first.
          const reached = known.map((v) => (Number.isNaN(v) ? 0 : 1));
          const queue = [...reached.keys()].filter((n) => reached[n]);
          while (queue.length) {
            const n = queue.shift() ?? 0;
            for (let d = 0; d < 4; d++) {
              const m = neighbors[n * 4 + d];
              if (m >= 0 && !reached[m]) {
                reached[m] = 1;
                queue.push(m);
              }
            }
          }
          const finite = [...known].filter((v) => !Number.isNaN(v));
          const [low, high] = [Math.min(...finite), Math.max(...finite)];
          for (let n = 0; n < nodes.length; n++) {
            const right = !Number.isNaN(known[n])
              ? out[n] === known[n]
              : reached[n]
                ? out[n] >= low - 1e-4 && out[n] <= high + 1e-4
                : Number.isNaN(out[n]);
            expect({ node: n, right }).toEqual({ node: n, right: true });
          }
        },
      ),
      { seed: 7, numRuns: 200 },
    );
  });
});

describe("fillNearestValues", () => {
  /**
   * Filling keeps the known values and the kept nodes, and gives every node
   * reachable from a known one without passing a kept node one of the known
   * values, so a category stays one.
   */
  it("keeps the known values and the kept nodes, and fills each node reachable around the kept ones with a known value", async () => {
    await fc.assert(
      fc.property(
        maskedGrid.chain((grid) =>
          fc.record({
            grid: fc.constant(grid),
            values: fc.array(
              fc.oneof(fc.integer({ min: 1, max: 4 }), fc.constant(NaN)),
              { minLength: grid.mask.length, maxLength: grid.mask.length },
            ),
            kept: fc.uint8Array({
              min: 0,
              max: 1,
              minLength: grid.mask.length,
              maxLength: grid.mask.length,
            }),
          }),
        ),
        ({ grid: { width, height, mask }, values, kept }) => {
          const nodeAt = new Int32Array(mask.length).fill(-1);
          const cells: number[] = [];
          mask.forEach((m, i) => {
            if (m) nodeAt[i] = cells.push(i) - 1;
          });
          const neighbors = nodeNeighbors(
            Uint32Array.from(cells),
            nodeAt,
            width,
            height,
          );
          const known = Float32Array.from(cells, (c) => values[c]);
          // A kept node is one under water whose own value is missing.
          const keep = Uint8Array.from(
            cells,
            (c, n) => kept[c] & Number(Number.isNaN(known[n])),
          );
          const out = known.slice();
          fillNearestValues(out, neighbors, keep);

          const reached = known.map((v) => (Number.isNaN(v) ? 0 : 1));
          const queue = [...reached.keys()].filter((n) => reached[n]);
          while (queue.length) {
            const n = queue.shift() ?? 0;
            for (let d = 0; d < 4; d++) {
              const m = neighbors[n * 4 + d];
              if (m >= 0 && !reached[m] && !keep[m]) {
                reached[m] = 1;
                queue.push(m);
              }
            }
          }
          const knownValues = new Set(
            [...known].filter((v) => !Number.isNaN(v)),
          );
          for (let n = 0; n < out.length; n++) {
            const right = !Number.isNaN(known[n])
              ? out[n] === known[n]
              : keep[n] || !reached[n]
                ? Number.isNaN(out[n])
                : knownValues.has(out[n]);
            expect({ node: n, right }).toEqual({ node: n, right: true });
          }
        },
      ),
      { seed: 7, numRuns: 300 },
    );
  });
});
