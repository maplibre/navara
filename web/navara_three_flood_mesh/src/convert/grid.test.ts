import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { checkGridSize } from "./grid";
import { sourceCells } from "./rasters";

// The standard (third) mesh cell, 45″ by 30″.
const MESH_LNG = 1 / 80;
const MESH_LAT = 1 / 120;
const DIVISIONS = [1, 2, 4, 5, 8, 10, 16, 20, 25, 40, 50, 80, 100, 200, 400];

/**
 * Source cells in degrees map one to one onto contiguous grid cells, column
 * by column and row by row, also when their step is near a standard mesh
 * division without being one.
 */
describe("sourceCells", () => {
  it("maps the source cells one to one onto contiguous cells", async () => {
    const series = fc
      .record({
        division: fc.constantFrom(...DIVISIONS),
        lngError: fc.double({ min: -1e-3, max: 1e-3, noNaN: true }),
        latError: fc.double({ min: -1e-3, max: 1e-3, noNaN: true }),
        long: fc.integer({ min: 1, max: 5000 }),
        short: fc.integer({ min: 1, max: 5 }),
        wide: fc.boolean(),
        x0: fc.double({ min: 120, max: 150, noNaN: true }),
        y0: fc.double({ min: 20, max: 45, noNaN: true }),
      })
      .map((s) => ({
        width: s.wide ? s.long : s.short,
        height: s.wide ? s.short : s.long,
        x0: s.x0,
        y0: s.y0,
        dx: (MESH_LNG / s.division) * (1 + s.lngError),
        dy: (MESH_LAT / s.division) * (1 + s.latError),
      }));
    await fc.assert(
      fc.property(series, (raster) => {
        const { x, y } = sourceCells({
          ...raster,
          source: "test",
          times: [0],
          step: () => ({ levels: [], fields: {} }),
        });
        const { width, height } = raster;
        // One expect per case: an expect per cell makes 300 cases slow.
        let column = 0;
        while (column < width && x[column] - x[0] === column) column++;
        let row = 0;
        while (row < height && y[row * width] - y[0] === row) row++;
        expect({ column, row }).toEqual({ column: width, row: height });
      }),
      { seed: 42, numRuns: 300 },
    );
  });
});

describe("checkGridSize", () => {
  it("refuses a grid longer along one axis than the viewer reads, though its cells are few", () => {
    expect(() => checkGridSize(2 ** 20, 2, "test")).not.toThrow();
    expect(() => checkGridSize(2 ** 20 + 1, 2, "test")).toThrow(
      /1048577 cells along one axis, more than the 1048576/,
    );
    expect(() => checkGridSize(2, 2 ** 20 + 1, "test")).toThrow(
      /along one axis/,
    );
  });
});
