import { DataUtils } from "three";
import type * as Zarr from "zarrita";
import type { Readable } from "zarrita";

import {
  dilate,
  extendValues,
  fillNearestValues,
  nodeNeighbors,
  signedDistance,
  signedDistanceBytes,
} from "./derive";
import {
  HALF_FLOAT_MAX,
  HALF_NAN,
  halfFloatScale,
  layerSize,
  MAX_AXIS_CELLS,
  MAX_TILE_VALUES,
  TEXTURE_WIDTH,
  type TextureLimits,
} from "./layout";
import { rangeFromAttributes, rangeOf, type ValueRange } from "./stats";
import { parseUtc } from "./utc";

/**
 * Lazily loaded zarrita, so registering the descriptor costs nothing until a
 * series is loaded; its compressors load on demand in turn.
 */
type ZarrModule = typeof Zarr;
let zarrLoading: Promise<ZarrModule> | undefined;

function loadZarr(): Promise<ZarrModule> {
  zarrLoading ??= import("zarrita").catch((error: unknown) => {
    // Allow a later retry (e.g. a transient network failure).
    zarrLoading = undefined;
    throw error;
  });
  return zarrLoading;
}

/** Names of the Zarr arrays a water-surface series is read from. */
export type TimeSeriesFloodVariables = {
  /**
   * `[time, lat, lng]` water-surface height in meters above the WGS84
   * ellipsoid. A cell is dry where the value is NaN or the array's fill
   * value. CF `scale_factor` and `add_offset` attributes are applied.
   */
  waterLevel?: string;
  /** 1D time coordinate with CF `units` such as `"seconds since 1970-01-01"`. */
  time?: string;
  /** 1D, evenly spaced latitude of the cell centers in degrees. */
  lat?: string;
  /** 1D, evenly spaced longitude of the cell centers in degrees. */
  lng?: string;
  /**
   * Optional `[time, lat, lng]` signed distance in meters to each frame's
   * shoreline, negative where wet. Named by the group's `signed_distance`
   * attribute when absent; computed on load without either.
   */
  signedDistance?: string;
  /**
   * Arrays of the properties to load, `[time, lat, lng]` or `[lat, lng]`,
   * each with CF `scale_factor` and `add_offset` applied. The group's
   * `properties` attribute lists them when absent. A `depth` the group stores
   * is read in place of the one derived from the ground, also when the list
   * leaves it out.
   */
  properties?: string[];
  /**
   * The property holding the ground height above the WGS84 ellipsoid, which
   * the `depth` property is derived from unless the group stores one. Named
   * by the group's `ground` attribute when absent.
   */
  ground?: string;
  /**
   * The arrays of the flow velocity in m/s, eastward and northward, each
   * `[time, lat, lng]` or `[lat, lng]`. The surface's waves drift with it, and
   * the `speed` property is derived from it. Named by the group's `flow`
   * attribute when absent.
   */
  flow?: [east: string, north: string];
};

type CommonOptions = {
  variables?: TimeSeriesFloodVariables;
  /** Aborts the loading, which then rejects with the signal's reason. */
  signal?: AbortSignal;
  /**
   * Called as the loading advances with a rough share of the work done, from
   * 0 up to 1.
   */
  onProgress?: (fraction: number) => void;
};

export type TimeSeriesFloodSeriesOptions = CommonOptions &
  (
    | {
        /** URL of the Zarr group; a relative URL resolves against the page. */
        url: string | URL;
        /**
         * Sends each request instead of `fetch`, such as to add a header or
         * sign the URL: given a `Request`, it resolves to the `Response`, and a
         * 404 reads as a missing chunk.
         */
        fetch?: (request: Request) => Promise<Response>;
        store?: never;
      }
    | {
        /**
         * The zarrita store holding the group at its root instead of `url`,
         * such as the `Map` a converter wrote.
         */
        store: Readable;
        url?: never;
        fetch?: never;
      }
  );

/** A property the surface can be colored by: its range and description. */
export type TimeSeriesFloodProperty = ValueRange & {
  /** Its unit, from the array's CF `units` attribute, such as `"m/s"`. */
  units?: string;
  /** Its description, from the array's CF `long_name` attribute. */
  label?: string;
};

/** An area in degrees. */
export type TimeSeriesFloodBounds = {
  west: number;
  south: number;
  east: number;
  north: number;
};

/**
 * @internal A property's values at the nodes as half floats, each the value
 * above `min` divided by `scale`, NaN where missing, laid out as the texture is: layers of
 * `layerSize(nodes.length)` texels, node `n` of layer `k` at `k * layer + n`.
 * A property that changes over time has a layer per frame and one more, its
 * maximum over the frames.
 */
export type TimeSeriesFloodField = {
  data: Uint16Array;
  /** 1 for a property that does not change over time. */
  frames: number;
  /**
   * Whether frame `k` holds the value over the interval to frame `k + 1`,
   * such as a rate, which holds until the next frame rather than blending
   * into it.
   */
  stepwise: boolean;
  min: number;
  max: number;
  /** What the stored values are multiplied by, so a wide range fits half floats. */
  scale: number;
};

/** A loaded water-surface series, ready for {@link TimeSeriesFloodMeshDesc}. */
export type TimeSeriesFloodSeries = {
  /** Time of each frame. */
  readonly times: readonly Date[];
  /** Number of cells that turn wet or dry between frame `k` and `k + 1`. */
  readonly changes: readonly number[];
  /** The area of the cells the water reaches in any frame. */
  readonly bounds: TimeSeriesFloodBounds;
  /**
   * The properties the surface can be colored by: those stored with the
   * series, and, derived from it, `depth` (meters, with a ground height and
   * unless stored),
   * `speed` (m/s, with a flow), `arrival` and `duration` (hours since the
   * first frame and hours wet) and `rate` (meters per hour the level changes
   * by).
   */
  readonly properties: Readonly<Record<string, TimeSeriesFloodProperty>>;
  /** @internal */
  readonly grid: TimeSeriesFloodGrid;
  /** @internal Cell index `y * grid.width + x` of each node, ascending. */
  readonly nodes: Uint32Array;
  /** @internal Each node's offset of its stored heights. */
  readonly heightBases: Float32Array;
  /**
   * @internal Half floats, two per texel: height above the node's
   * `heightBases` entry and
   * signed distance, laid out as the texture is (see
   * {@link TimeSeriesFloodField}), a layer per frame and a last one with
   * each node's highest level and its least distance over the frames.
   */
  readonly texels: Uint16Array;
  /**
   * @internal Half floats, two per texel: the flow eastward and northward in
   * m/s, laid out as {@link texels}, with each node's fastest flow in the last
   * layer. Absent without a flow.
   */
  readonly flow?: Uint16Array;
  /** @internal The properties' values. */
  readonly fields: ReadonlyMap<string, TimeSeriesFloodField>;
};

/** @internal The cells around the water, a window of the source grid. */
export type TimeSeriesFloodGrid = {
  width: number;
  height: number;
  /** Center of cell `(0, 0)` in degrees. */
  lng0: number;
  lat0: number;
  /** Cell spacing in degrees, negative for a descending axis. */
  lngStep: number;
  latStep: number;
};

const DEFAULT_VARIABLES: Required<
  Omit<
    TimeSeriesFloodVariables,
    "signedDistance" | "properties" | "ground" | "flow"
  >
> = {
  waterLevel: "water_level",
  time: "time",
  lat: "lat",
  lng: "lon",
};

const UNIT_MS: Record<string, number> = {
  milliseconds: 1,
  millisecond: 1,
  ms: 1,
  seconds: 1000,
  second: 1000,
  s: 1000,
  minutes: 60_000,
  minute: 60_000,
  min: 60_000,
  hours: 3_600_000,
  hour: 3_600_000,
  h: 3_600_000,
  days: 86_400_000,
  day: 86_400_000,
  d: 86_400_000,
};

/** @internal Decodes CF time values such as `"hours since 2024-10-20 21:00"`. */
export function decodeTimes(values: ArrayLike<number>, units: unknown): Date[] {
  const match =
    typeof units === "string" ? /^\s*(\w+)\s+since\s+(.+)$/.exec(units) : null;
  const scale = match ? UNIT_MS[match[1].toLowerCase()] : undefined;
  if (!match || scale === undefined) {
    throw new Error(`Unsupported time units: ${String(units)}`);
  }
  // CF reference times without a zone are UTC.
  const origin = parseUtc(match[2]);
  if (Number.isNaN(origin)) {
    throw new Error(`Unsupported time units: ${String(units)}`);
  }
  for (let k = 1; k < values.length; k++) {
    if (!(values[k] > values[k - 1])) {
      throw new Error("The frame times must increase.");
    }
  }
  return Array.from(values, (v) => new Date(origin + v * scale));
}

/**
 * @internal Start and step of an evenly spaced axis. `precision` is the
 * rounding error of the stored values relative to their magnitude.
 */
export function regularAxis(
  values: ArrayLike<number>,
  precision = 0,
): {
  start: number;
  step: number;
} {
  const n = values.length;
  if (n < 2) throw new Error("Coordinates need at least 2 values");
  const step = (values[n - 1] - values[0]) / (n - 1);
  let magnitude = 0;
  for (let i = 0; i < n; i++)
    magnitude = Math.max(magnitude, Math.abs(values[i]));
  // The reconstructed value and the stored one are each rounded once.
  const tolerance = Math.abs(step) * 1e-3 + 2 * precision * magnitude;
  for (let i = 0; i < n; i++) {
    if (Math.abs(values[0] + i * step - values[i]) > tolerance) {
      throw new Error("Coordinates must be evenly spaced");
    }
  }
  return { start: values[0], step };
}

// Relative rounding error of a stored float: half its machine epsilon.
const ROUNDING: Partial<Record<string, number>> = {
  float16: 2 ** -11,
  float32: 2 ** -24,
};

const toNumbers = (data: unknown): Float64Array => {
  if (data instanceof BigInt64Array || data instanceof BigUint64Array) {
    return Float64Array.from(data, Number);
  }
  return Float64Array.from(data as ArrayLike<number>);
};

/**
 * Loads a water-surface time series from a Zarr group: water-surface
 * heights on a regular latitude/longitude grid over time, with the
 * properties stored alongside.
 */
export function loadTimeSeriesFlood(
  options: TimeSeriesFloodSeriesOptions,
): Promise<TimeSeriesFloodSeries> {
  return loadTimeSeriesFloodWithin(options);
}

/**
 * @internal What a store may declare, so that what is allocated from it
 * stays bounded.
 */
export type LoadBounds = {
  /** Chunks of the water level along the grid, kept as a list. */
  tiles: number;
  /** Values of one chunk, and of one tile's chunks over every frame, read at once. */
  tileValues: number;
  /** Frames, which every node holds. */
  frames: number;
  /** Cells around the water, which the wet cells and the nodes are found in. */
  windowCells: number;
  /** Cells along the latitude or longitude, each axis read whole. */
  axis: number;
};

const LOAD_BOUNDS: LoadBounds = {
  tiles: 1 << 18,
  tileValues: MAX_TILE_VALUES,
  frames: 1 << 16,
  windowCells: 1 << 26,
  axis: MAX_AXIS_CELLS,
};

/**
 * @internal The bytes of the arrays a load holds, over the frames or the
 * window around the water, and of the chunks it reads, and the most it
 * held at once.
 */
export class LoadLedger {
  held = 0;
  peak = 0;

  /** Counts `array` as held, and returns it. */
  hold<T extends ArrayBufferView>(array: T): T {
    this.held += array.byteLength;
    if (this.held > this.peak) this.peak = this.held;
    return array;
  }

  /** Counts `array` as no longer held. */
  release(array: ArrayBufferView | undefined) {
    if (array) this.held -= array.byteLength;
  }

  /**
   * Counts `array` as no longer held and frees its memory at once, for an
   * array the load owns whole: V8 can keep one the load no longer reaches
   * alive until it leaves the function.
   */
  free(array: ArrayBufferView | undefined) {
    // Also skips one freed already, which a detached buffer leaves empty.
    if (!array?.byteLength) return;
    this.release(array);
    (array.buffer as { transfer?: (length: number) => unknown }).transfer?.(0);
  }

  /** Counts `bytes` held only for a moment, on top of what is held. */
  touch(bytes: number) {
    if (this.held + bytes > this.peak) this.peak = this.held + bytes;
  }
}

/**
 * @internal {@link loadTimeSeriesFlood}, also rejecting a series the
 * textures of `limits` cannot hold, before it reads the chunks of one whose
 * frames do not fit; `bounds` replaces the bounds on what a store declares,
 * and `ledger` counts what the load holds.
 */
export async function loadTimeSeriesFloodWithin(
  options: TimeSeriesFloodSeriesOptions,
  limits?: TextureLimits,
  bounds: LoadBounds = LOAD_BOUNDS,
  ledger: LoadLedger = new LoadLedger(),
): Promise<TimeSeriesFloodSeries> {
  const { variables = {}, signal, onProgress } = options;
  signal?.throwIfAborted();
  const zarr = await loadZarr();
  const names = { ...DEFAULT_VARIABLES, ...variables };
  const reads = trackMisses(
    options.store
      ? options.store
      : new zarr.FetchStore(new URL(options.url, globalThis.location?.href), {
          fetch: refusedMetadataAsMissing(options.fetch),
        }),
    signal,
    ledger,
  );
  const root = zarr.root(reads.store);
  // Metadata that is not there, or not metadata (such as the page a
  // single-page app answers for any path), falls back; a failed request
  // rejects.
  const ifMissing =
    <T>(fallback: () => T | Promise<T>) =>
    (error: unknown) => {
      if (zarr.isZarritaError(error, "NotFoundError", "InvalidMetadataError")) {
        return fallback();
      }
      throw error;
    };
  // Tries v3 first: zarrita's default probes v2 metadata first, which costs
  // two failed requests per array on a v3 store.
  const open = (name: string) =>
    zarr.open
      .v3(root.resolve(name), { kind: "array" })
      .catch(
        ifMissing(() => zarr.open.v2(root.resolve(name), { kind: "array" })),
      );
  // The group's attributes name the optional arrays; a group without
  // metadata has none.
  const groupAttrs = await zarr.open
    .v3(root, { kind: "group" })
    .catch(ifMissing(() => zarr.open.v2(root, { kind: "group" })))
    .then(
      (group) => group.attrs,
      ifMissing(() => ({}) as Record<string, unknown>),
    );
  const distanceName =
    variables.signedDistance ??
    (typeof groupAttrs.signed_distance === "string"
      ? groupAttrs.signed_distance
      : undefined);
  const groundName =
    variables.ground ??
    (typeof groupAttrs.ground === "string" ? groupAttrs.ground : undefined);
  const flowNames = variables.flow ?? flowOf(groupAttrs.flow);
  // The ground height is read for the depth and the flow for the waves, and
  // shown only when asked for.
  const propertyNames =
    variables.properties ??
    (Array.isArray(groupAttrs.properties)
      ? groupAttrs.properties.filter(
          (n): n is string =>
            typeof n === "string" &&
            n !== groundName &&
            !flowNames?.includes(n),
        )
      : []);

  const [timeArray, latArray, lngArray, levelArray, distanceArray] =
    await Promise.all([
      open(names.time),
      open(names.lat),
      open(names.lng),
      open(names.waterLevel),
      distanceName ? open(distanceName) : undefined,
    ]);
  // A stored depth (none or counted from the sea surface at sea) is read, in
  // place of one the ground would give, also where the list leaves it out.
  const storedDepth =
    !propertyNames.includes("depth") &&
    Array.isArray(groupAttrs.properties) &&
    groupAttrs.properties.includes("depth")
      ? "depth"
      : undefined;
  const readNames = [
    ...new Set([
      ...propertyNames,
      ...(storedDepth ? [storedDepth] : []),
      ...(groundName ? [groundName] : []),
      ...(flowNames ?? []),
    ]),
  ];
  const propertyArrays = await Promise.all(
    readNames.map(async (name) => [name, await open(name)] as const),
  );

  const [frameCount, rows, cols] = levelArray.shape;
  if (
    levelArray.shape.length !== 3 ||
    frameCount !== timeArray.shape[0] ||
    rows !== latArray.shape[0] ||
    cols !== lngArray.shape[0]
  ) {
    throw new Error(
      `${names.waterLevel} must be shaped [${names.time}, ${names.lat}, ${names.lng}]`,
    );
  }
  if (distanceArray && distanceArray.shape.join() !== levelArray.shape.join()) {
    throw new Error(
      `${distanceName} must be shaped [${names.time}, ${names.lat}, ${names.lng}]`,
    );
  }
  for (const [name, array] of propertyArrays) {
    const shape = array.shape;
    const timed = shape.length === 3;
    if (
      (shape.length !== 2 && !timed) ||
      (timed && shape[0] !== frameCount) ||
      shape[shape.length - 2] !== rows ||
      shape[shape.length - 1] !== cols
    ) {
      throw new Error(
        `${name} must be shaped [${names.time}, ${names.lat}, ${names.lng}] or [${names.lat}, ${names.lng}]`,
      );
    }
  }
  // Before anything is read or allocated by the declared sizes.
  if (limits && frameCount + 1 > limits.maxLayers) {
    throw new Error(
      `${names.waterLevel} has ${frameCount} frames, which need ` +
        `${frameCount + 1} texture layers; the GPU allows ${limits.maxLayers}`,
    );
  }
  if (frameCount > bounds.frames) {
    throw new Error(
      `${names.waterLevel} has ${frameCount} frames; at most ${bounds.frames} are read`,
    );
  }
  if (Math.max(rows, cols) > bounds.axis) {
    throw new Error(
      `${names.waterLevel} has ${rows} × ${cols} cells; at most ` +
        `${bounds.axis} along each axis are read`,
    );
  }
  const [, tileRows, tileCols] = levelArray.chunks;
  const tileCount = Math.ceil(rows / tileRows) * Math.ceil(cols / tileCols);
  if (tileCount > bounds.tiles) {
    throw new Error(
      `${names.waterLevel} is split into ${tileCount} chunks along the grid; ` +
        `at most ${bounds.tiles} are read`,
    );
  }
  const declared: (readonly [string, Zarr.Array<Zarr.DataType>])[] = [
    [names.time, timeArray],
    [names.lat, latArray],
    [names.lng, lngArray],
    [names.waterLevel, levelArray],
    ...propertyArrays,
  ];
  if (distanceName && distanceArray) {
    declared.push([distanceName, distanceArray]);
  }
  for (const [name, array] of declared) {
    let values = 1;
    for (const size of array.chunks) values *= size;
    if (values > bounds.tileValues) {
      throw new Error(
        `${name} has a chunk of ${values} values; at most ` +
          `${bounds.tileValues} are read at once`,
      );
    }
    // A tile of an array over the grid is read over every frame at once.
    if (array.shape.length === 3) {
      const [timeChunk, chunkRows, chunkCols] = array.chunks;
      const tile =
        Math.ceil(array.shape[0] / timeChunk) *
        timeChunk *
        chunkRows *
        chunkCols;
      if (tile > bounds.tileValues) {
        throw new Error(
          `${name} has ${array.shape[0]} frames of ${chunkRows} × ${chunkCols} ` +
            `chunks: at most ${bounds.tileValues} values are read at once`,
        );
      }
    }
  }

  const [timeValues, latValues, lngValues] = await Promise.all(
    [timeArray, latArray, lngArray].map(async (array) =>
      toNumbers((await zarr.get(array, null, { signal })).data),
    ),
  );
  const times = decodeTimes(timeValues, timeArray.attrs.units);
  const lat = regularAxis(latValues, ROUNDING[latArray.dtype]);
  const lng = regularAxis(lngValues, ROUNDING[lngArray.dtype]);

  const { scale, offset, missing } = decoding(levelArray);
  const isDry = missing.length
    ? missing.length === 1
      ? (v: number) => v !== v || v === missing[0]
      : (v: number) => v !== v || missing.includes(v)
    : (v: number) => v !== v;

  // The fields derived once the properties are read whose frames report
  // their progress: the depth, speed and rate over several frames, and the
  // flow's two components.
  const severalFrames = frameCount > 1;
  // The rate needs only the heights, so it is derived before the properties
  // are read, which lets the heights go early; a stored one is read instead.
  const rateFirst = severalFrames && !readNames.includes("rate");
  const derivedFields =
    (groundName && severalFrames && !readNames.includes("depth") ? 1 : 0) +
    (flowNames
      ? 2 + (severalFrames && !propertyNames.includes("speed") ? 1 : 0)
      : 0) +
    (severalFrames && !rateFirst && !propertyNames.includes("rate") ? 1 : 0);
  // The share of the work each stage takes, roughly: reading the water
  // level, the distance to the shoreline, deriving the rate, the
  // properties, then deriving the other fields.
  const progress = new Progress(onProgress, [
    LEVEL_WORK,
    distanceArray ? STORED_DISTANCE_WORK : COMPUTED_DISTANCE_WORK,
    rateFirst ? DERIVED_FIELD_WORK : 0,
    readNames.length ? PROPERTY_WORK : 0,
    derivedFields * DERIVED_FIELD_WORK,
  ]);

  // Cells wet in any frame, with their whole series, read tile by tile.
  const wetCells: number[] = [];
  let wetSeries = ledger.hold(new Float32Array(64 * frameCount));
  // The wet cells' extent, which must stay within the window's bound.
  let wetMinX = Infinity;
  let wetMinY = Infinity;
  let wetMaxX = -Infinity;
  let wetMaxY = -Infinity;
  const tiles: [number, number][] = [];
  for (let ty = 0; ty * tileRows < rows; ty++) {
    for (let tx = 0; tx * tileCols < cols; tx++) tiles.push([ty, tx]);
  }
  const cell = new Float32Array(frameCount);
  let tilesRead = 0;
  await mapLimit(tiles, FETCH_CONCURRENCY, signal, async ([ty, tx]) => {
    const tile = await readTile(levelArray, ty, tx, reads);
    progress.report(0, ++tilesRead / tiles.length);
    try {
      addWetCells(tile, ty, tx);
    } finally {
      releaseTile(tile, ledger);
    }
  });
  function addWetCells(tile: Tile, ty: number, tx: number) {
    if (tile.chunks.every((c) => !c.data)) return;
    const y0 = ty * tileRows;
    const x0 = tx * tileCols;
    const tileHeight = Math.min(tileRows, rows - y0);
    const tileWidth = Math.min(tileCols, cols - x0);
    for (let y = 0; y < tileHeight; y++) {
      for (let x = 0; x < tileWidth; x++) {
        let any = false;
        for (let c = 0; c < tile.chunks.length; c++) {
          const { data, stride } = tile.chunks[c];
          const k0 = c * tile.timeChunk;
          const count = Math.min(tile.timeChunk, frameCount - k0);
          if (!data) {
            cell.fill(NaN, k0, k0 + count);
            continue;
          }
          const base = y * stride[1] + x * stride[2];
          for (let kk = 0; kk < count; kk++) {
            const v = data[base + kk * stride[0]];
            if (isDry(v)) {
              cell[k0 + kk] = NaN;
            } else {
              cell[k0 + kk] = v * scale + offset;
              any = true;
            }
          }
        }
        if (!any) continue;
        wetMinX = Math.min(wetMinX, x0 + x);
        wetMaxX = Math.max(wetMaxX, x0 + x);
        wetMinY = Math.min(wetMinY, y0 + y);
        wetMaxY = Math.max(wetMaxY, y0 + y);
        const spread = (wetMaxX - wetMinX + 1) * (wetMaxY - wetMinY + 1);
        if (spread > bounds.windowCells) {
          throw new Error(
            `The water spreads over more than ${bounds.windowCells} cells`,
          );
        }
        if ((wetCells.length + 1) * frameCount > wetSeries.length) {
          const grown = ledger.hold(new Float32Array(wetSeries.length * 2));
          grown.set(wetSeries);
          ledger.free(wetSeries);
          wetSeries = grown;
        }
        wetSeries.set(cell, wetCells.length * frameCount);
        wetCells.push((y0 + y) * cols + x0 + x);
      }
    }
  }
  if (!wetCells.length)
    throw new Error(`${names.waterLevel} is dry everywhere`);

  // A window around the wet cells with a one-cell margin, so the shoreline
  // can be drawn up to the cell edge.
  const minX = Math.max(wetMinX - 1, 0);
  const minY = Math.max(wetMinY - 1, 0);
  const width = Math.min(wetMaxX + 1, cols - 1) - minX + 1;
  const height = Math.min(wetMaxY + 1, rows - 1) - minY + 1;
  if (width * height > bounds.windowCells) {
    throw new Error(
      `The water spreads over ${width} × ${height} cells; at most ` +
        `${bounds.windowCells} are read`,
    );
  }

  // The nodes: the wet cells and their neighbors, as a graph.
  const everWet = ledger.hold(new Uint8Array(width * height));
  for (const c of wetCells) {
    const x = c % cols;
    everWet[((c - x) / cols - minY) * width + (x - minX)] = 1;
  }
  const domain = ledger.hold(dilate(everWet, width, height));
  let nodeCount = 0;
  for (const inside of domain) if (inside) nodeCount++;
  const nodes = ledger.hold(new Uint32Array(nodeCount));
  const nodeAt = ledger.hold(new Int32Array(width * height).fill(-1));
  for (let i = 0, n = 0; i < domain.length; i++) {
    if (!domain[i]) continue;
    nodeAt[i] = n;
    nodes[n++] = i;
  }
  const neighbors = ledger.hold(nodeNeighbors(nodes, nodeAt, width, height));
  const count = nodes.length;
  const layer = layerSize(count);
  if (limits && layer / TEXTURE_WIDTH > limits.maxTextureSize) {
    throw new Error(
      `${count} nodes need ${layer / TEXTURE_WIDTH} texture rows; ` +
        `the GPU allows ${limits.maxTextureSize}`,
    );
  }

  // Read while the heights are processed.
  const readingDistance = distanceArray
    ? readAtNodes(
        distanceArray,
        nodes,
        width,
        minX,
        minY,
        frameCount,
        reads,
        // The first half of its stage; the frames are the second.
        (done) => progress.report(1, done / 2),
      )
    : undefined;

  // The heights at the nodes, frame-major, with the wet nodes flagged, and
  // each node's highest level while wet.
  let heights = ledger.hold(new Float32Array(count * frameCount).fill(NaN));
  const wet = ledger.hold(new Uint8Array(count * frameCount));
  const highest = ledger.hold(new Float32Array(count).fill(-Infinity));
  // The nodes wet in any frame.
  const reached = ledger.hold(new Uint8Array(count));
  for (let w = 0; w < wetCells.length; w++) {
    const c = wetCells[w];
    const x = c % cols;
    const n = nodeAt[((c - x) / cols - minY) * width + (x - minX)];
    for (let k = 0; k < frameCount; k++) {
      const v = wetSeries[w * frameCount + k];
      if (v !== v) continue;
      heights[k * count + n] = v;
      wet[k * count + n] = 1;
      reached[n] = 1;
      if (v > highest[n]) highest[n] = v;
    }
  }
  ledger.free(wetSeries);
  wetSeries = new Float32Array(0);

  // Per frame: extend the heights past the shoreline and count the cells
  // that changed.
  const changes: number[] = [];
  for (let k = 0; k < frameCount; k++) {
    extendValues(heights.subarray(k * count, (k + 1) * count), neighbors);
    if (k === 0) continue;
    let changed = 0;
    for (let n = 0; n < count; n++) {
      if (wet[k * count + n] !== wet[(k - 1) * count + n]) changed++;
    }
    changes.push(changed);
  }
  fillAcrossFrames(heights, count, frameCount);
  // Past the cells ever wet, the highest level extends like a frame's.
  for (let n = 0; n < count; n++) {
    if (highest[n] === -Infinity) highest[n] = NaN;
  }
  extendValues(highest, neighbors);
  // Each node's heights are stored above its lowest, so the half floats keep
  // their precision over a flood spanning a wide range of elevations.
  const heightBases = ledger.hold(new Float32Array(count));
  for (let n = 0; n < count; n++) {
    let base = Infinity;
    for (let k = 0; k <= frameCount; k++) {
      const h = k < frameCount ? heights[k * count + n] : highest[n];
      // NaN fails the comparison.
      if (h < base) base = h;
    }
    heightBases[n] = Number.isFinite(base) ? base : 0;
  }

  // The signed distance to the shoreline: as stored when it covers every
  // node, else measured on the grid frame by frame.
  const latMid = lat.start + (minY + height / 2) * lat.step;
  const dx = 111_320 * Math.cos((latMid * Math.PI) / 180) * Math.abs(lng.step);
  const dy = 110_950 * Math.abs(lat.step);
  const stored = await readingDistance;
  signal?.throwIfAborted();
  const distances = stored?.complete ? stored.values : undefined;
  // One with nodes missing is measured instead: it goes before.
  if (!distances) ledger.free(stored?.values);
  const texels = ledger.hold(new Uint16Array(layer * (frameCount + 1) * 2));
  const wetGrid = ledger.hold(new Uint8Array(distances ? 0 : width * height));
  const least = ledger.hold(new Float32Array(count).fill(Infinity));
  const setTexel = (k: number, n: number, h: number, distance: number) => {
    const t = (k * layer + n) * 2;
    texels[t] = DataUtils.toHalfFloat(h - heightBases[n]);
    // A frame with no wet (or no dry) cell measures ~1e10 everywhere; keep
    // the distance in half-float range, where only its sign and nearby
    // values matter.
    texels[t + 1] = DataUtils.toHalfFloat(
      Math.max(-HALF_FLOAT_MAX, Math.min(HALF_FLOAT_MAX, distance)),
    );
  };
  for (let k = 0; k < frameCount; k++) {
    signal?.throwIfAborted();
    let distance: Float32Array;
    if (distances) {
      distance = distances.subarray(k * count, (k + 1) * count);
    } else {
      wetGrid.fill(0);
      for (let n = 0; n < count; n++) wetGrid[nodes[n]] = wet[k * count + n];
      ledger.touch(signedDistanceBytes(width * height) + count * 4);
      const onGrid = signedDistance(wetGrid, width, height, dx, dy);
      distance = new Float32Array(count);
      for (let n = 0; n < count; n++) distance[n] = onGrid[nodes[n]];
    }
    for (let n = 0; n < count; n++) {
      setTexel(k, n, heights[k * count + n], distance[n]);
      if (distance[n] < least[n]) least[n] = distance[n];
    }
    progress.report(
      1,
      readingDistance ? (1 + (k + 1) / frameCount) / 2 : (k + 1) / frameCount,
    );
  }
  // The union of the frames' water is within each one's distance, so the
  // least of them is the distance to its shoreline outside and close to it
  // inside.
  for (let n = 0; n < count; n++) {
    setTexel(frameCount, n, highest[n], least[n]);
  }
  // Packed into the texels, the stored distance is no longer needed.
  ledger.free(stored?.values);

  // The properties: stored ones, then the derived ones, each continued past
  // the shoreline so the surface never shows a gap. A value missing where the
  // water is stays missing.
  const fields = new Map<string, TimeSeriesFloodField>();
  const properties: Record<string, TimeSeriesFloodProperty> = {};
  // Reports a frame of a derived field filled or packed.
  let framesDerived = 0;
  const derivedFrame = () =>
    progress.report(
      4,
      ++framesDerived / Math.max(derivedFields * (2 * frameCount + 1), 1),
    );
  // `onFrame` is called as each frame of one over several is filled and
  // packed, the maximum included.
  const packField = (
    values: Float32Array,
    frames: number,
    description: Omit<TimeSeriesFloodProperty, keyof ValueRange>,
    stored?: ValueRange,
    stepwise = false,
    onFrame?: () => void,
  ): [TimeSeriesFloodProperty, TimeSeriesFloodField] | undefined => {
    const range = stored ?? rangeOf(values);
    if (!Number.isFinite(range.min)) return;
    // The maximum over the frames, before the missing values are filled.
    let maximum: Float32Array | undefined;
    if (frames > 1) {
      maximum = ledger.hold(new Float32Array(count).fill(NaN));
      for (let k = 0; k < frames; k++) {
        for (let n = 0; n < count; n++) {
          const v = values[k * count + n];
          if (v === v && !(v <= maximum[n])) maximum[n] = v;
        }
      }
      fillNearestValues(maximum, neighbors, reached);
    }
    // The nodes under water, whose own values are kept as they are.
    const known = frames > 1 ? wet : reached;
    for (let k = 0; k < frames; k++) {
      fillNearestValues(
        values.subarray(k * count, (k + 1) * count),
        neighbors,
        known.subarray(k * count, (k + 1) * count),
      );
      if (frames > 1) onFrame?.();
    }
    fillAcrossFrames(values, count, frames, known);
    const scale = halfFloatScale(range.max - range.min);
    const sources = Array.from({ length: frames }, (_, k) =>
      values.subarray(k * count),
    );
    if (maximum) sources.push(maximum);
    const data = ledger.hold(new Uint16Array(layer * sources.length));
    for (const [k, source] of sources.entries()) {
      for (let n = 0; n < count; n++) {
        const v = source[n];
        data[k * layer + n] =
          v !== v ? HALF_NAN : DataUtils.toHalfFloat((v - range.min) / scale);
      }
      if (frames > 1) onFrame?.();
    }
    ledger.free(maximum);
    return [
      { ...range, ...description },
      { data, frames, stepwise, min: range.min, max: range.max, scale },
    ];
  };
  const setField = (
    name: string,
    packed: [TimeSeriesFloodProperty, TimeSeriesFloodField] | undefined,
  ) => {
    if (!packed) return;
    properties[name] = packed[0];
    fields.set(name, packed[1]);
  };
  const addField = (name: string, ...args: Parameters<typeof packField>) =>
    setField(name, packField(...args));
  const hoursOf = (k: number) =>
    (times[k].getTime() - times[0].getTime()) / 3_600_000;
  // The rate of the level, reporting its frames to `onFrame`.
  const packRate = (onFrame: () => void) => {
    const rate = ledger.hold(new Float32Array(heights.length));
    for (let k = 0; k < frameCount; k++) {
      const from = k + 1 < frameCount ? k : k - 1;
      const span = hoursOf(from + 1) - hoursOf(from);
      for (let n = 0; n < count; n++) {
        // Only where wet in either frame; see `depth`.
        if (!wet[from * count + n] && !wet[(from + 1) * count + n]) {
          rate[k * count + n] = NaN;
          continue;
        }
        const a = heights[from * count + n];
        const b = heights[(from + 1) * count + n];
        rate[k * count + n] = (b - a) / span;
      }
    }
    // The drawn level is linear between frames, so its rate holds over each
    // interval.
    const packed = packField(
      rate,
      frameCount,
      { units: "m/h", label: "Level change" },
      undefined,
      true,
      onFrame,
    );
    ledger.free(rate);
    return packed;
  };
  let framesOfRate = 0;
  const rateFirstField = rateFirst
    ? packRate(() => progress.report(2, ++framesOfRate / (2 * frameCount + 1)))
    : undefined;
  // Past the rate, the heights are needed only for a depth from the ground.
  const depthFromGround = !!groundName && !readNames.includes("depth");
  if (rateFirst && !depthFromGround) {
    ledger.free(heights);
    heights = new Float32Array(0);
  }
  let ground: Float32Array | undefined;
  let groundFrames = 1;
  // Where a depth is stored, the derived speed, arrival and duration count
  // only the wet nodes that have one: a converter may store the depth on
  // land only, leaving the sea out.
  let measured = wet;
  const flowValues = new Map<string, Float32Array>();
  let propertiesRead = 0;
  for (const [name, array] of propertyArrays) {
    const frames = array.shape.length === 3 ? frameCount : 1;
    const propertyDone = (done: number) =>
      progress.report(3, (propertiesRead + done) / propertyArrays.length);
    // The share of one shown over several frames is half reading, half its
    // frames' statistics.
    const shown = propertyNames.includes(name) || name === storedDepth;
    const fills = frames > 1 && shown;
    const { values } = await readAtNodes(
      array,
      nodes,
      width,
      minX,
      minY,
      frames,
      reads,
      (done) => propertyDone(fills ? done / 2 : done),
    );
    // Whether `values` itself is kept past this property.
    let kept = false;
    if (name === groundName) {
      // A copy only where the values are also shown, which fills them, or
      // taken as a flow.
      const whole = !shown && !flowNames?.includes(name);
      ground = whole ? values : ledger.hold(values.slice());
      kept ||= whole;
      groundFrames = frames;
    }
    if (flowNames?.includes(name)) {
      if (frames === frameCount && !shown) {
        // Already over every frame, and not filled as a property.
        flowValues.set(name, values);
        kept = true;
      } else {
        const timed = ledger.hold(new Float32Array(count * frameCount));
        for (let k = 0; k < frameCount; k++) {
          timed.set(
            frames === 1 ? values : values.subarray(k * count, (k + 1) * count),
            k * count,
          );
        }
        flowValues.set(name, timed);
      }
    }
    if (name === "depth" && shown) {
      measured = ledger.hold(wet.slice());
      for (let t = 0; t < measured.length; t++) {
        if (Number.isNaN(values[frames === 1 ? t % count : t])) measured[t] = 0;
      }
    }
    if (shown) {
      let filled = 0;
      addField(
        name,
        values,
        frames,
        describe(array.attrs),
        rangeFromAttributes(array.attrs),
        false,
        () => propertyDone(0.5 + ++filled / (2 * (2 * frames + 1))),
      );
    }
    if (!kept) ledger.free(values);
    signal?.throwIfAborted();
    progress.report(3, ++propertiesRead / propertyArrays.length);
  }

  // Not where the group stores one, also when it has no value: the sea it
  // leaves without a depth stays so.
  if (ground && !readNames.includes("depth")) {
    // Only where wet: the extended heights mean nothing over dry ground.
    const depth = ledger.hold(new Float32Array(heights.length));
    for (let k = 0; k < frameCount; k++) {
      for (let n = 0; n < count; n++) {
        const t = k * count + n;
        const g = ground[groundFrames === 1 ? n : t];
        depth[t] = wet[t] ? Math.max(heights[t] - g, 0) : NaN;
      }
    }
    addField(
      "depth",
      depth,
      frameCount,
      { units: "m", label: "Depth" },
      undefined,
      false,
      derivedFrame,
    );
    ledger.free(depth);
  }
  ledger.free(ground);
  let flow: Uint16Array | undefined;
  if (flowNames) {
    const [east, north] = flowNames.map((name) => {
      const values = flowValues.get(name);
      if (!values) throw new Error(`${name} was not read`);
      return values;
    });
    flowValues.clear();
    // Only where wet, as a model may hold anything over dry ground, and where
    // both components are known, as one alone gives no direction.
    const speed = ledger.hold(new Float32Array(east.length));
    let known = false;
    for (let t = 0; t < speed.length; t++) {
      speed[t] = wet[t] ? Math.hypot(east[t], north[t]) : NaN;
      if (Number.isNaN(speed[t])) east[t] = north[t] = NaN;
      else known = true;
    }
    if (known)
      flow = ledger.hold(
        packFlow(
          east,
          north,
          speed,
          count,
          frameCount,
          neighbors,
          derivedFrame,
        ),
      );
    ledger.free(east);
    ledger.free(north);
    if (!fields.has("speed")) {
      for (let t = 0; t < speed.length; t++) {
        if (!measured[t]) speed[t] = NaN;
      }
      addField(
        "speed",
        speed,
        frameCount,
        { units: "m/s", label: "Flow speed" },
        undefined,
        false,
        derivedFrame,
      );
    }
    ledger.free(speed);
  }
  if (!fields.has("arrival") || !fields.has("duration")) {
    const arrival = ledger.hold(new Float32Array(count).fill(NaN));
    const duration = ledger.hold(new Float32Array(count));
    for (let k = 0; k < frameCount; k++) {
      const hours = hoursOf(k);
      const span = k + 1 < frameCount ? hoursOf(k + 1) - hours : 0;
      for (let n = 0; n < count; n++) {
        if (!measured[k * count + n]) continue;
        if (Number.isNaN(arrival[n])) arrival[n] = hours;
        duration[n] += span;
      }
    }
    for (let n = 0; n < count; n++) {
      if (Number.isNaN(arrival[n])) duration[n] = NaN;
    }
    if (!fields.has("arrival")) {
      addField("arrival", arrival, 1, {
        units: "h",
        label: "Hours until wet",
      });
    }
    if (!fields.has("duration")) {
      addField("duration", duration, 1, { units: "h", label: "Hours wet" });
    }
    ledger.free(arrival);
    ledger.free(duration);
  }
  // Where it was derived first, in the same place among the fields; else
  // also when a stored one has no value.
  if (!fields.has("rate") && frameCount > 1) {
    setField("rate", rateFirst ? rateFirstField : packRate(derivedFrame));
  }
  ledger.free(heights);
  signal?.throwIfAborted();
  progress.finish();

  // The edges of the cells ever wet, whichever way the axes run.
  const edges = (start: number, step: number, from: number, to: number) => {
    const a = start + (from - 0.5) * step;
    const b = start + (to + 0.5) * step;
    return [Math.min(a, b), Math.max(a, b)];
  };
  const [west, east] = edges(lng.start, lng.step, wetMinX, wetMaxX);
  const [south, north] = edges(lat.start, lat.step, wetMinY, wetMaxY);

  return {
    times,
    changes,
    bounds: { west, south, east, north },
    properties,
    grid: {
      width,
      height,
      lng0: lng.start + minX * lng.step,
      lat0: lat.start + minY * lat.step,
      lngStep: lng.step,
      latStep: lat.step,
    },
    nodes,
    heightBases,
    texels,
    flow,
    fields,
  };
}

/** The metadata documents of Zarr v3 and v2, which are probed for. */
const METADATA_KEY = /(^|\/)(zarr\.json|\.zarray|\.zgroup|\.zattrs)$/;

/**
 * @internal `fetch`, answering 403 for a metadata document as 404, as S3 and GCS
 * answer for a missing key without the permission to list the bucket: the
 * probes for metadata in either Zarr version then read it as absent.
 */
export const refusedMetadataAsMissing =
  (
    send: (request: Request) => Promise<Response> = (request) => fetch(request),
  ) =>
  async (request: Request) => {
    const response = await send(request);
    return response.status === 403 &&
      METADATA_KEY.test(new URL(request.url).pathname)
      ? new Response(null, { status: 404 })
      : response;
  };

/** The group's `flow` attribute, when it names two arrays. */
const flowOf = (value: unknown): [string, string] | undefined =>
  Array.isArray(value) &&
  value.length === 2 &&
  value.every((name) => typeof name === "string")
    ? (value as [string, string])
    : undefined;

/**
 * The flow as {@link TimeSeriesFloodSeries.flow}, from its components and
 * `speed` frame-major at the nodes, NaN where unknown. A node's value continues
 * past the shoreline as a property's does; one the water never reaches is still.
 * `east` and `north` are filled in place; `onFrame` is called as each
 * component's frame is filled and as it is packed.
 */
function packFlow(
  east: Float32Array,
  north: Float32Array,
  speed: Float32Array,
  count: number,
  frames: number,
  neighbors: Int32Array,
  onFrame?: () => void,
): Uint16Array {
  const fastestEast = new Float32Array(count).fill(NaN);
  const fastestNorth = new Float32Array(count).fill(NaN);
  const fastest = new Float32Array(count).fill(-Infinity);
  for (let k = 0; k < frames; k++) {
    for (let n = 0; n < count; n++) {
      const t = k * count + n;
      // NaN fails the comparison.
      if (speed[t] > fastest[n]) {
        fastest[n] = speed[t];
        fastestEast[n] = east[t];
        fastestNorth[n] = north[t];
      }
    }
  }
  const components = [
    [east, fastestEast],
    [north, fastestNorth],
  ];
  const layer = layerSize(count);
  const data = new Uint16Array(layer * (frames + 1) * 2);
  components.forEach(([values, maximum], c) => {
    for (let k = 0; k < frames; k++) {
      fillNearestValues(values.subarray(k * count, (k + 1) * count), neighbors);
      onFrame?.();
    }
    fillAcrossFrames(values, count, frames);
    fillNearestValues(maximum, neighbors);
    for (let k = 0; k <= frames; k++) {
      const source = k < frames ? values.subarray(k * count) : maximum;
      for (let n = 0; n < count; n++) {
        const v = source[n];
        data[(k * layer + n) * 2 + c] = DataUtils.toHalfFloat(v === v ? v : 0);
      }
      onFrame?.();
    }
  });
  return data;
}

/** The description of a property in its array's CF attributes. */
const describe = (attrs: Record<string, unknown>) => ({
  ...(typeof attrs.units === "string" && { units: attrs.units }),
  ...(typeof attrs.long_name === "string" && { label: attrs.long_name }),
});

// Rough shares of the loading time.
const LEVEL_WORK = 5;
const STORED_DISTANCE_WORK = 1;
const COMPUTED_DISTANCE_WORK = 4;
const PROPERTY_WORK = 2;
/** Per field derived over every frame. */
const DERIVED_FIELD_WORK = 0.8;
/** The least rise of the fraction reported. */
const PROGRESS_STEP = 0.005;

/** Reports the progress through stages weighted by their share of the work. */
class Progress {
  private readonly starts: number[] = [];
  private readonly total: number;
  private last = 0;

  constructor(
    private readonly onProgress: ((fraction: number) => void) | undefined,
    private readonly weights: number[],
  ) {
    let sum = 0;
    for (const w of weights) {
      this.starts.push(sum);
      sum += w;
    }
    this.total = sum;
  }

  /**
   * Reports that `done` (0 to 1) of stage `stage` is done, once the fraction
   * rose by a step, so a worker posts a few hundred messages at most. The
   * fraction stays below 1, which only {@link finish} reports.
   */
  report(stage: number, done: number) {
    if (!this.onProgress) return;
    const fraction = Math.min(
      (this.starts[stage] + this.weights[stage] * done) / this.total,
      1 - PROGRESS_STEP,
    );
    if (fraction < this.last + PROGRESS_STEP) return;
    this.last = fraction;
    this.onProgress(fraction);
  }

  /** Reports that all the work is done. */
  finish() {
    this.last = 1;
    this.onProgress?.(1);
  }
}

/**
 * Nodes without a value in a frame (the water cannot reach them through the
 * window) take the previous frame's, else the next one's; those set in
 * `keep` stay as they are.
 */
function fillAcrossFrames(
  values: Float32Array,
  count: number,
  frames: number,
  keep?: Uint8Array,
) {
  for (const order of [1, -1]) {
    for (let step = 1; step < frames; step++) {
      const k = order > 0 ? step : frames - 1 - step;
      const from = k - order;
      for (let n = 0; n < count; n++) {
        const t = k * count + n;
        if (Number.isNaN(values[t]) && !keep?.[t]) {
          values[t] = values[from * count + n];
        }
      }
    }
  }
}

/** @internal How an array's stored values decode: CF packing and the missing codes. */
export function decoding(array: Zarr.Array<Zarr.DataType>) {
  const { attrs } = array;
  return {
    scale: typeof attrs.scale_factor === "number" ? attrs.scale_factor : 1,
    offset: typeof attrs.add_offset === "number" ? attrs.add_offset : 0,
    missing: [array.fillValue, attrs._FillValue, attrs.missing_value].filter(
      (v): v is number => typeof v === "number" && !Number.isNaN(v),
    ),
  };
}

/**
 * Values of a `[time, lat, lng]` array at the nodes, frame-major, or of a
 * `[lat, lng]` array once when `frameCount` is 1, decoded, with NaN where
 * missing; `complete` when nothing is.
 */
async function readAtNodes(
  array: Zarr.Array<Zarr.DataType>,
  nodes: Uint32Array,
  width: number,
  minX: number,
  minY: number,
  frameCount: number,
  reads: ChunkReads,
  onRead?: (done: number) => void,
): Promise<{ values: Float32Array; complete: boolean }> {
  const { scale, offset, missing } = decoding(array);
  const fill = missing.length === 1 ? missing[0] : NaN;
  const isMissing = (v: number) =>
    v !== v || v === fill || (missing.length > 1 && missing.includes(v));
  const count = nodes.length;
  const values = reads.ledger.hold(
    new Float32Array(count * frameCount).fill(NaN),
  );
  const timed = array.shape.length === 3;
  const [tileRows, tileCols] = array.chunks.slice(timed ? 1 : 0);
  const cols = array.shape[timed ? 2 : 1];
  const tilesX = Math.ceil(cols / tileCols);
  const byTile = new Map<number, number[]>();
  for (let n = 0; n < count; n++) {
    const i = nodes[n];
    const x = (i % width) + minX;
    const y = Math.floor(i / width) + minY;
    const key = Math.floor(y / tileRows) * tilesX + Math.floor(x / tileCols);
    let list = byTile.get(key);
    if (!list) byTile.set(key, (list = []));
    list.push(n);
  }
  let missingCount = 0;
  let tilesRead = 0;
  await mapLimit(
    [...byTile],
    FETCH_CONCURRENCY,
    reads.signal,
    async ([key, list]) => {
      const ty = Math.floor(key / tilesX);
      const tx = key % tilesX;
      const tile = await readTile(array, ty, tx, reads);
      try {
        readNodes(tile, ty, tx, list);
      } finally {
        releaseTile(tile, reads.ledger);
      }
      onRead?.(++tilesRead / byTile.size);
    },
  );
  function readNodes(tile: Tile, ty: number, tx: number, list: number[]) {
    for (const n of list) {
      const x = (nodes[n] % width) + minX - tx * tileCols;
      const y = Math.floor(nodes[n] / width) + minY - ty * tileRows;
      for (let c = 0; c < tile.chunks.length; c++) {
        const { data, stride } = tile.chunks[c];
        const k0 = c * tile.timeChunk;
        const frames = Math.min(tile.timeChunk, frameCount - k0);
        if (!data) {
          missingCount += frames;
          continue;
        }
        const base = y * stride[1] + x * stride[2];
        for (let kk = 0; kk < frames; kk++) {
          const v = data[base + kk * stride[0]];
          if (isMissing(v)) missingCount++;
          else values[(k0 + kk) * count + n] = v * scale + offset;
        }
      }
    }
  }
  return { values, complete: missingCount === 0 };
}

const FETCH_CONCURRENCY = 16;

/**
 * Runs `fn` over `items`, at most `limit` at a time; starts none after one
 * fails or `signal` aborts.
 */
async function mapLimit<T>(
  items: T[],
  limit: number,
  signal: AbortSignal | undefined,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      try {
        while (next < items.length && !failed) {
          signal?.throwIfAborted();
          await fn(items[next++]);
        }
      } catch (error) {
        failed = true;
        throw error;
      }
    }),
  );
}

/**
 * The store chunks are read from, the reads of it that found nothing, and
 * the ledger their values are counted in.
 */
type ChunkReads = {
  store: Readable;
  signal: AbortSignal | undefined;
  /** The options of each read that found no value. */
  missed: WeakSet<object>;
  ledger: LoadLedger;
};

/**
 * Wraps `store` to tell missing chunks apart: zarrita fills a missing chunk
 * with the fill value, which a Zarr v2 `null` fill value makes 0.
 */
function trackMisses(
  store: Readable,
  signal: AbortSignal | undefined,
  ledger: LoadLedger,
): ChunkReads {
  const missed = new WeakSet<object>();
  const record = (
    value: Uint8Array | undefined,
    options: object | undefined,
  ) => {
    if (value === undefined && options) missed.add(options);
    return value;
  };
  const getRange = store.getRange?.bind(store);
  return {
    store: {
      get: async (key, options) =>
        record(await store.get(key, options), options),
      ...(getRange && {
        getRange: async (key, range, options) =>
          record(await getRange(key, range, options), options),
      }),
    },
    signal,
    missed,
    ledger,
  };
}

/** A chunk's values, or none where the chunk is missing, with its strides. */
type TileChunk = {
  data: ArrayLike<number> | undefined;
  /** The values as counted in the ledger. */
  held: ArrayBufferView | undefined;
  /** Elements per step along time, row and column. */
  stride: [number, number, number];
};

/** The chunks of a tile, each over `timeChunk` frames. */
type Tile = { chunks: TileChunk[]; timeChunk: number };

/** Counts the values of `tile`'s chunks as no longer held. */
const releaseTile = (tile: Tile, ledger: LoadLedger) => {
  for (const { held } of tile.chunks) ledger.release(held);
};

/**
 * Every frame of the chunk-aligned tile at chunk row `ty`, column `tx` of a
 * `[time, lat, lng]` array, as one chunk per `timeChunk` frames, or the one
 * chunk of a `[lat, lng]` array as a single frame, its values counted in
 * `ledger` until {@link releaseTile}.
 */
async function readTile(
  array: Zarr.Array<Zarr.DataType>,
  ty: number,
  tx: number,
  { signal, missed, ledger }: ChunkReads,
): Promise<Tile> {
  const timed = array.shape.length === 3;
  const timeChunk = timed ? array.chunks[0] : 1;
  const chunks = await Promise.all(
    Array.from(
      { length: timed ? Math.ceil(array.shape[0] / timeChunk) : 1 },
      async (_, tc): Promise<TileChunk> => {
        // zarrita passes these options on to the store as they are.
        const options = { signal };
        const chunk = await array.getChunk(
          timed ? [tc, ty, tx] : [ty, tx],
          options,
        );
        // A store or `fetch` may not honour the signal.
        signal?.throwIfAborted();
        const stride = chunk.stride;
        const values = chunk.data;
        return {
          held: ArrayBuffer.isView(values) ? ledger.hold(values) : undefined,
          data: missed.has(options)
            ? undefined
            : (chunk.data as ArrayLike<number>),
          stride: timed
            ? [stride[0], stride[1], stride[2]]
            : [0, stride[0], stride[1]],
        };
      },
    ),
  );
  return { chunks, timeChunk };
}
