/**
 * The synthetic series the probe page loads, written as the converter writes
 * a group and served by the dev server at `/probe.zarr/`: 6 × 4 cells of
 * 0.001° over three frames an hour apart, the water spreading east. Each wet
 * cell holds a distinct `value` (10 per frame plus the cell's index) and a
 * `kind` from 1 to 4; each is missing at one wet cell.
 */
import type { FloodSeries } from "../src/convert/zarr";

export const PROBE_GRID = {
  lngStep: 0.001,
  latStep: 0.001,
  lngOffset: 139.5,
  latOffset: 35.5,
};
export const PROBE_WIDTH = 6;
export const PROBE_HEIGHT = 4;
/** Columns wet in each frame, over every row. */
const WET_COLUMNS = [3, 4, 6];
/** The wet cell whose `kind` is missing in every frame. */
export const PROBE_MISSING = { x: 1, y: 2 };
/** The wet cell whose `value` is missing in every frame. */
export const PROBE_VALUE_MISSING = { x: 1, y: 1 };

export const probeSeries = (): FloodSeries => {
  const frames = WET_COLUMNS.map((columns, k) => {
    const x: number[] = [];
    const y: number[] = [];
    const level: number[] = [];
    const value: number[] = [];
    const kind: number[] = [];
    for (let row = 0; row < PROBE_HEIGHT; row++) {
      for (let column = 0; column < columns; column++) {
        x.push(column);
        y.push(row);
        level.push(10 + k);
        value.push(
          column === PROBE_VALUE_MISSING.x && row === PROBE_VALUE_MISSING.y
            ? NaN
            : 10 * k + row * PROBE_WIDTH + column,
        );
        kind.push(
          column === PROBE_MISSING.x && row === PROBE_MISSING.y
            ? NaN
            : ((column + row + k) % 4) + 1,
        );
      }
    }
    return {
      x: Int32Array.from(x),
      y: Int32Array.from(y),
      level: Float32Array.from(level),
      properties: {
        value: Float32Array.from(value),
        kind: Float32Array.from(kind),
      },
    };
  });
  return {
    grid: PROBE_GRID,
    times: Float64Array.from(WET_COLUMNS, (_, k) => k * 3600),
    frames,
    attributes: {},
  };
};
