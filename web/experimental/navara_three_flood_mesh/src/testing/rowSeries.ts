import { writeFloodZarr } from "../convert/zarr";
import { loadTimeSeriesFlood, type TimeSeriesFloodSeries } from "../series";

/** One frame of a row of 0.001° cells: the wet cells' columns and values. */
export type RowFrame = {
  cells: number[];
  level: number[];
  /** Per property, its value at each wet cell; NaN where missing. */
  properties?: Record<string, number[]>;
};

/** The center of cell `x` of the row, in degrees. */
export const rowCell = (x: number) => ({
  lng: 0.0005 + x * 0.001,
  lat: 0.0005,
});

/**
 * Writes the frames, `seconds` apart from the first by default an hour each,
 * into a Zarr group as the converter does, and returns the group's store.
 */
export const writeRow = async (
  frames: RowFrame[],
  {
    seconds = frames.map((_, k) => k * 3600),
    attributes = {},
    precision = {},
  }: {
    seconds?: number[];
    attributes?: Record<string, unknown>;
    precision?: Record<string, number>;
  } = {},
) => {
  const store = new Map<string, Uint8Array>();
  await writeFloodZarr(store, {
    grid: { lngStep: 0.001, latStep: 0.001, lngOffset: 0, latOffset: 0 },
    times: Float64Array.from(seconds),
    frames: frames.map(({ cells, level, properties = {} }) => ({
      x: Int32Array.from(cells),
      y: Int32Array.from(cells, () => 0),
      level: Float32Array.from(level),
      properties: Object.fromEntries(
        Object.entries(properties).map(([name, values]) => [
          name,
          Float32Array.from(values),
        ]),
      ),
    })),
    attributes,
    precision,
  });
  return store;
};

/** {@link writeRow}, loaded. */
export const loadRow = async (
  ...args: Parameters<typeof writeRow>
): Promise<TimeSeriesFloodSeries> =>
  loadTimeSeriesFlood({ store: await writeRow(...args) });

/** The node of the cell at `position`, or -1. */
export const nodeOf = (
  { grid, nodes }: TimeSeriesFloodSeries,
  { lng, lat }: { lng: number; lat: number },
) => {
  const x = Math.round((lng - grid.lng0) / grid.lngStep);
  const y = Math.round((lat - grid.lat0) / grid.latStep);
  return nodes.indexOf(y * grid.width + x);
};
