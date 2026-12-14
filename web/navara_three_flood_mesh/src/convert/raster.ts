/**
 * Gridded values read from a netCDF file.
 */
import type { Input } from "./input";
import { unpack, withNetcdf, type NetcdfVariable } from "./netcdf";

/** Values at the nodes of a regular grid, in a projection or in degrees. */
export type Raster = {
  width: number;
  height: number;
  /** Coordinates of the first column and row, the western and southern. */
  x0: number;
  y0: number;
  /** Steps between columns and between rows, positive. */
  dx: number;
  dy: number;
  /** Row-major, row `j` at `y0 + j * dy`; NaN where missing. */
  values: Float32Array;
};

const COLUMN_NAMES = ["x", "lon", "longitude", "easting"];
const ROW_NAMES = ["y", "lat", "latitude", "northing"];
const COLUMN_STANDARD_NAMES = [
  "longitude",
  "projection_x_coordinate",
  "grid_longitude",
];
const ROW_STANDARD_NAMES = [
  "latitude",
  "projection_y_coordinate",
  "grid_latitude",
];

const stringAttribute = (variable: NetcdfVariable, key: string) => {
  const value = variable.attributes[key];
  return typeof value === "string" ? value.trim() : undefined;
};

/**
 * Whether a coordinate variable runs along the columns or the rows, by its
 * name, `standard_name`, `units` or `axis`.
 */
const axisOf = (key: string, variable: NetcdfVariable) => {
  const standard = stringAttribute(variable, "standard_name");
  const units = stringAttribute(variable, "units");
  const axis = stringAttribute(variable, "axis")?.toUpperCase();
  if (
    COLUMN_NAMES.includes(key.toLowerCase()) ||
    COLUMN_STANDARD_NAMES.includes(standard ?? "") ||
    units === "degrees_east" ||
    axis === "X"
  ) {
    return "column";
  }
  if (
    ROW_NAMES.includes(key.toLowerCase()) ||
    ROW_STANDARD_NAMES.includes(standard ?? "") ||
    units === "degrees_north" ||
    axis === "Y"
  ) {
    return "row";
  }
  return undefined;
};

/**
 * The shape and the dimension names of `variable` without its leading
 * dimensions of length 1, such as a time of one step, down to two.
 */
const squeezed = ({ shape, dimensions }: NetcdfVariable) => {
  let k = 0;
  while (shape.length - k > 2 && shape[k] === 1) k++;
  return { shape: shape.slice(k), dimensions: dimensions?.slice(k) };
};

/** The first and step of evenly spaced `values`, or an error naming them. */
const spacingOf = (values: ArrayLike<number>, name: string) => {
  const n = values.length;
  const step = n > 1 ? (values[n - 1] - values[0]) / (n - 1) : NaN;
  // Float32 coordinates are off by up to a few units in the last place of
  // their magnitude, which a fine step in degrees does not cover.
  const float32 = Array.prototype.every.call(
    values,
    (v: number) => Math.fround(v) === v,
  );
  const tolerance =
    1e-3 * Math.abs(step) +
    (float32
      ? 2 ** -21 * Math.max(Math.abs(values[0]), Math.abs(values[n - 1]))
      : 0);
  for (let i = 1; i < n; i++) {
    if (Math.abs(values[i] - values[0] - i * step) > tolerance) {
      throw new Error(`The ${name} coordinates are not evenly spaced.`);
    }
  }
  if (!(step !== 0 && Number.isFinite(step))) {
    throw new Error(`The ${name} coordinates have no step.`);
  }
  return { first: values[0], step };
};

/**
 * The raster of `variable` (or the only 2-D one) with its 1-D coordinates,
 * or, in the legacy layout, of `z` placed by `x_range`, `y_range` and
 * `dimension`, its rows from the north.
 */
const rasterOf = (
  variables: Map<string, NetcdfVariable>,
  variable: string | undefined,
  name: string,
): Raster => {
  const legacy = variables.get("z");
  const dimension = variables.get("dimension");
  const xRange = variables.get("x_range");
  const yRange = variables.get("y_range");
  if (
    !variable &&
    legacy?.shape.length === 1 &&
    dimension &&
    xRange &&
    yRange
  ) {
    const [width, height] = Array.from(dimension.read());
    const [west, east] = Array.from(xRange.read());
    const [south, north] = Array.from(yRange.read());
    // Pixel registration places the values at the cell centers.
    const pixel = legacy.attributes.node_offset?.[0] === 1 ? 1 : 0;
    const dx = (east - west) / (width - 1 + pixel);
    const dy = (north - south) / (height - 1 + pixel);
    return grid(legacy, width, height, {
      x0: west + (pixel * dx) / 2,
      y0: north - (pixel * dy) / 2,
      dx,
      dy: -dy,
    });
  }
  const grids = [...variables].filter(
    ([, v]) => squeezed(v).shape.length === 2,
  );
  const found = variable
    ? grids.find(([key]) => key === variable)
    : grids.length === 1
      ? grids[0]
      : undefined;
  if (!found) {
    throw new Error(
      variable
        ? `${name} has no 2-D variable ${variable}.`
        : `${name} has ${grids.length} 2-D variables; name one.`,
    );
  }
  const [key, values] = found;
  const { shape, dimensions } = squeezed(values);
  /** The coordinate variable of dimension `d`, if the file names it. */
  const coordinateOf = (d: number) => {
    const dimension = dimensions?.[d];
    if (dimension === undefined) return undefined;
    const along = [...variables].filter(
      ([, v]) => v.shape.length === 1 && v.dimensions?.[0] === dimension,
    );
    return along.find(([k]) => k === dimension) ?? along[0];
  };
  const coordinates = [coordinateOf(0), coordinateOf(1)];
  // The first dimension along the columns: the values are stored x first.
  const transposed =
    !!coordinates[0] &&
    !!coordinates[1] &&
    axisOf(...coordinates[0]) === "column" &&
    axisOf(...coordinates[1]) !== "column";
  const [height, width] = transposed ? [shape[1], shape[0]] : shape;
  const axis = (names: string[], length: number, which: string) => {
    const named = coordinates[which === "column" ? +!transposed : +transposed];
    if (named && named[1].shape[0] === length) {
      return spacingOf(named[1].read(), which);
    }
    const match = [...variables].find(
      ([k, v]) =>
        names.includes(k.toLowerCase()) &&
        v.shape.length === 1 &&
        v.shape[0] === length,
    );
    if (!match)
      throw new Error(`${name} has no ${which} coordinates of ${key}.`);
    return spacingOf(match[1].read(), which);
  };
  const columns = axis(COLUMN_NAMES, width, "column");
  const rows = axis(ROW_NAMES, height, "row");
  return grid(
    values,
    width,
    height,
    {
      x0: columns.first,
      y0: rows.first,
      dx: columns.step,
      dy: rows.step,
    },
    transposed,
  );
};

/**
 * The values of `variable` as a raster on `width` × `height` nodes, turned
 * to ascending columns and rows; stored column by column when `transposed`. The fill value is read as NaN, and CF
 * `scale_factor` and `add_offset` are applied.
 */
const grid = (
  variable: NetcdfVariable,
  width: number,
  height: number,
  placement: { x0: number; y0: number; dx: number; dy: number },
  transposed = false,
): Raster => {
  const unpacked = unpack(variable, variable.read());
  const flipX = placement.dx < 0;
  const flipY = placement.dy < 0;
  const values = new Float32Array(width * height);
  for (let r = 0; r < height; r++) {
    const row = flipY ? height - 1 - r : r;
    for (let c = 0; c < width; c++) {
      const column = flipX ? width - 1 - c : c;
      values[r * width + c] =
        unpacked[transposed ? column * height + row : row * width + column];
    }
  }
  const { x0, y0, dx, dy } = placement;
  return {
    width,
    height,
    x0: flipX ? x0 + (width - 1) * dx : x0,
    y0: flipY ? y0 + (height - 1) * dy : y0,
    dx: Math.abs(dx),
    dy: Math.abs(dy),
    values,
  };
};

/**
 * Reads the 2-D variable `variable` of a netCDF file with its 1-D
 * coordinates; without `variable`, the file's only 2-D one, or the `z` of
 * the legacy layout. See `withNetcdf` for the formats read.
 */
export const readRaster = (input: Input, variable?: string): Promise<Raster> =>
  withNetcdf(input, (file) => rasterOf(file.variables, variable, input.name));
