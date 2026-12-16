/**
 * The check `navara-flood-zarr` runs on a group it wrote, or on one it is
 * given: whether the viewer loads it within the textures and memory of a
 * device profile, and whether its heights and flow look right. Each finding
 * says what is likely wrong and what to try.
 */
import type { AsyncReadable } from "@zarrita/storage";
import * as zarr from "zarrita";
import type { Readable } from "zarrita";

import { layerSize, PROPERTY_TEXTURES, TEXTURE_WIDTH } from "./layout";
import {
  decoding,
  LoadLedger,
  loadTimeSeriesFloodWithin,
  refusedMetadataAsMissing,
  type TimeSeriesFloodSeries,
} from "./series";

/** The GPU a group must load on. */
export type DeviceProfile = {
  /** `MAX_TEXTURE_SIZE` the least capable devices of the kind report. */
  maxTextureSize: number;
  /** `MAX_ARRAY_TEXTURE_LAYERS`, likewise. */
  maxLayers: number;
  /** GPU memory the flood's textures may take beside the map's own. */
  gpuBytes: number;
  /**
   * Memory loading the flood may take beside the map's own, where a page
   * past it is closed; none where it is only reported.
   */
  memoryBytes?: number;
};

const MB = 1e6;

/**
 * The texture limits of the least capable desktops (Windows, macOS) and
 * phones (Android) in the survey at
 * https://web3dsurvey.com/webgl2/parameters/MAX_TEXTURE_SIZE and
 * https://web3dsurvey.com/webgl2/parameters/MAX_ARRAY_TEXTURE_LAYERS, and
 * memory budgets of this package's own, which no survey reports: beside a
 * photorealistic map, an iPhone 12 showed a tsunami whose loading took
 * 358 MB and closed the page on one taking over 400 MB.
 */
export const DEVICE_PROFILES = {
  desktop: { maxTextureSize: 8192, maxLayers: 2048, gpuBytes: 1024 * MB },
  mobile: {
    maxTextureSize: 4096,
    maxLayers: 256,
    gpuBytes: 300 * MB,
    memoryBytes: 300 * MB,
  },
} as const satisfies Record<string, DeviceProfile>;

export type DeviceProfileName = keyof typeof DEVICE_PROFILES;

/** Water this far below the ground counts as below it. */
const BELOW_GROUND = 0.5;
/** The share of wet cells below the ground that fails the check. */
const BELOW_GROUND_SHARE = 0.5;
/** Cells on the water's front the flow check needs. */
const FLOW_MIN_CELLS = 100;
/** A correlation of a flow component with the spreading below this fails. */
const FLOW_REVERSED = -0.2;
/** Correlations within this of 0 tell nothing of a component's direction. */
const FLOW_UNRELATED = 0.15;
/** Values kept to estimate the quantiles of the depth. */
const SAMPLES = 1 << 16;

/** What a finding is likely caused by. */
export type CheckCause = "config" | "source data" | "config or the source data";

export type CheckFinding = {
  /** An error fails the command unless `--warn-only` is given. */
  level: "error" | "notice";
  message: string;
  cause?: CheckCause;
  /** What to try, in order. */
  tries: string[];
};

export type CheckResult = {
  /** One line per measurement, for the report. */
  lines: string[];
  findings: CheckFinding[];
};

export type CheckOptions = {
  /** The profiles to check against; both by default. */
  profiles?: readonly DeviceProfileName[];
  /**
   * Where the group's ground came from, which tells what can shift it
   * against the levels; both are suggested when not given.
   */
  groundFrom?: "terrain" | "source";
};

const megabytes = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`;

/** The quantile `p` of `values`, sorted in place. */
const quantile = (values: Float64Array, p: number) =>
  values.length ? values[Math.floor(p * (values.length - 1))] : NaN;

/** A fixed reservoir of samples, so the same group reports the same. */
class Reservoir {
  readonly values: Float64Array;
  private seen = 0;
  private seed = 1;

  constructor(size: number) {
    this.values = new Float64Array(size);
  }

  add(v: number) {
    if (this.seen < this.values.length) {
      this.values[this.seen++] = v;
      return;
    }
    this.seen++;
    this.seed = (Math.imul(this.seed, 1103515245) + 12345) >>> 0;
    const i = this.seed % this.seen;
    if (i < this.values.length) this.values[i] = v;
  }

  sorted() {
    return this.values
      .subarray(0, Math.min(this.seen, this.values.length))
      .sort();
  }
}

/**
 * The least-squares slope of y against x over `n` pairs from their sums;
 * NaN where x varies by less than a centimeter, which tells no slope.
 */
const slopeOf = (
  n: number,
  sumX: number,
  sumY: number,
  sumXX: number,
  sumXY: number,
) => {
  const varX = sumXX / n - (sumX / n) ** 2;
  return n > 1 && varX > 1e-4
    ? (sumXY / n - (sumX / n) * (sumY / n)) / varX
    : NaN;
};

/**
 * The hint to check only the desktop profile when it is checked too and
 * `name` is the phones': the desktop's limits are the higher ones.
 */
const otherProfile = (
  name: DeviceProfileName,
  names: readonly DeviceProfileName[],
) =>
  name === "mobile" && names.includes("desktop")
    ? ["or check only --profile=desktop when phones need not show it"]
    : [];

/** The error for `frames` over the texture layers of profile `name`. */
const layersFinding = (
  frames: number,
  name: DeviceProfileName,
  names: readonly DeviceProfileName[],
): CheckFinding => {
  const { maxLayers } = DEVICE_PROFILES[name];
  return {
    level: "error",
    message:
      `${frames} frames need ${frames + 1} texture layers; ${name} GPUs ` +
      `allow ${maxLayers}, so at most ${maxLayers - 1} frames`,
    cause: "config",
    tries: [
      `thin the frames to ${maxLayers - 1} or fewer: raise "interval", or set "maxLevelError" (0.05 m is a good start)`,
      ...otherProfile(name, names),
    ],
  };
};

/** The layers alone, for `frames` no profile of `names` holds. */
const checkLayers = (
  frames: number,
  names: readonly DeviceProfileName[],
  result: CheckResult,
) => {
  for (const name of names) {
    result.lines.push(
      `${name}: ${frames + 1} of ${DEVICE_PROFILES[name].maxLayers} layers`,
    );
    result.findings.push(layersFinding(frames, name, names));
  }
};

/**
 * The textures the viewer uploads `series` as, and the memory loading it
 * takes, `loadPeak` at most while the arrays are read, against each profile.
 */
const checkProfiles = (
  series: TimeSeriesFloodSeries,
  loadPeak: number,
  names: readonly DeviceProfileName[],
  result: CheckResult,
) => {
  const frames = series.times.length;
  const nodes = series.nodes.length;
  const rows = layerSize(nodes) / TEXTURE_WIDTH;
  const layers = frames + 1;
  const fields = [...series.fields]
    .map(([name, field]) => [name, field.data.byteLength] as const)
    .sort((a, b) => b[1] - a[1]);
  const shown = fields.slice(0, PROPERTY_TEXTURES);
  const parts = [
    ["the water surface", series.texels.byteLength] as const,
    ...(series.flow ? [["the flow", series.flow.byteLength] as const] : []),
    ...shown.map(([name, bytes]) => [name, bytes] as const),
  ];
  const gpu = parts.reduce((sum, [, bytes]) => sum + bytes, 0);
  // The series stays in memory beside its textures once they are uploaded.
  let kept =
    series.texels.byteLength +
    (series.flow?.byteLength ?? 0) +
    series.nodes.byteLength +
    series.heightBases.byteLength;
  for (const field of series.fields.values()) kept += field.data.byteLength;
  const uploaded = kept + gpu;
  const memory = Math.max(loadPeak, uploaded);
  const { width, height } = series.grid;
  const lookupRows = layerSize(width * height) / TEXTURE_WIDTH;
  for (const name of names) {
    const profile: DeviceProfile = DEVICE_PROFILES[name];
    const { memoryBytes } = profile;
    result.lines.push(
      `${name}: ${rows} of ${profile.maxTextureSize} texture rows, ` +
        `${layers} of ${profile.maxLayers} layers, ` +
        `${megabytes(gpu)} of ${megabytes(profile.gpuBytes)} GPU memory, ` +
        `${megabytes(memory)}${memoryBytes === undefined ? "" : ` of ${megabytes(memoryBytes)}`} memory while loading`,
    );
    const other = otherProfile(name, names);
    if (layers > profile.maxLayers) {
      result.findings.push(layersFinding(frames, name, names));
    }
    if (rows > profile.maxTextureSize) {
      result.findings.push({
        level: "error",
        message:
          `${nodes} nodes need ${rows} texture rows; ${name} GPUs allow ` +
          `${profile.maxTextureSize}, so at most ${profile.maxTextureSize * TEXTURE_WIDTH} nodes`,
        cause: "config",
        tries: [
          `a coarser "resolution": twice the cell size leaves a quarter of the nodes`,
          ...other,
        ],
      });
    }
    if (gpu > profile.gpuBytes) {
      result.findings.push({
        level: "error",
        message:
          `the textures take ${megabytes(gpu)} of GPU memory (` +
          parts
            .map(([part, bytes]) => `${megabytes(bytes)} for ${part}`)
            .join(", ") +
          `); ${name} allows ${megabytes(profile.gpuBytes)}`,
        cause: "config",
        tries: [
          `thin the frames, which every texture grows with ("interval", "maxLevelError"), or take a coarser "resolution"`,
          ...other,
        ],
      });
    }
    if (memoryBytes !== undefined && memory > memoryBytes) {
      result.findings.push({
        level: "error",
        message:
          `loading takes ${megabytes(memory)} of memory (` +
          `${megabytes(loadPeak)} at its peak, ${megabytes(uploaded)} once ` +
          `the textures are uploaded); ${name} allows ${megabytes(memoryBytes)}`,
        cause: "config",
        tries: [
          `thin the frames, which the memory grows with: raise "interval", or set "maxLevelError" (a fast tsunami keeps nearly every step under it)`,
          ...(series.flow
            ? [`or leave the flow out of a copy for phones`]
            : []),
          `or take a coarser "resolution"`,
          ...other,
        ],
      });
    }
    if (lookupRows > profile.maxTextureSize) {
      result.findings.push({
        level: "notice",
        message:
          `a colorBy without interpolation (threshold or categories) looks up ` +
          `the ${width} × ${height} cells around the water, which ${name} GPUs cannot hold`,
        cause: "config",
        tries: [`a coarser "resolution", or color with interpolation`],
      });
    }
  }
};

/** The statistics of the heights and the flow, read tile by tile. */
type Measured = {
  /** Wet cells over every frame with a ground height. */
  withGround: number;
  /** Of them, the water more than `BELOW_GROUND` below the ground. */
  belowGround: number;
  /** Water level minus ground, sorted samples. */
  depths: Float64Array;
  /** How fast the ground rises with the level over the wet cells, by least squares; NaN where the level hardly varies. */
  groundPerLevel: number;
  /** The flow against the direction the water spreads in, if measured. */
  flow?: {
    cells: number;
    east: number;
    north: number;
    eastAcross: number;
    northAcross: number;
  };
};

type Array3 = zarr.Array<zarr.DataType, Readable>;

/** A store counting the keys it does not hold, which zarrita reads as fill. */
const countingMisses = (store: Readable) => {
  const getRange = store.getRange?.bind(store);
  const counted = { misses: 0, store: store as AsyncReadable };
  const record = (value: Uint8Array | undefined) => {
    if (value === undefined) counted.misses++;
    return value;
  };
  counted.store = {
    get: async (key, options) => record(await store.get(key, options)),
    ...(getRange && {
      getRange: async (key, range, options) =>
        record(await getRange(key, range, options)),
    }),
  };
  return counted;
};

/**
 * Reads `array` over a tile of the grid, all frames, decoded with NaN where
 * missing. It reads chunk by chunk, so that a chunk the store lacks reads as
 * missing, as the viewer reads it: a Zarr v2 array without a fill value
 * would fill it with 0, a height like any other.
 */
const readTile = async (
  array: Array3,
  y0: number,
  y1: number,
  x0: number,
  x1: number,
  counted: { misses: number },
) => {
  const timed = array.shape.length === 3;
  const frames = timed ? array.shape[0] : 1;
  const [timeChunk, rowChunk, colChunk] = timed
    ? array.chunks
    : [1, ...array.chunks];
  const h = y1 - y0;
  const w = x1 - x0;
  // [frames or 1, rows, cols].
  const values = new Float32Array(frames * h * w).fill(NaN);
  const { scale, offset, missing } = decoding(array);
  for (let k0 = 0; k0 < frames; k0 += timeChunk) {
    const k1 = Math.min(k0 + timeChunk, frames);
    for (
      let ry = Math.floor(y0 / rowChunk) * rowChunk;
      ry < y1;
      ry += rowChunk
    ) {
      for (
        let rx = Math.floor(x0 / colChunk) * colChunk;
        rx < x1;
        rx += colChunk
      ) {
        const ya = Math.max(ry, y0);
        const yb = Math.min(ry + rowChunk, y1);
        const xa = Math.max(rx, x0);
        const xb = Math.min(rx + colChunk, x1);
        const before = counted.misses;
        const chunk = await zarr.get(
          array,
          timed
            ? [zarr.slice(k0, k1), zarr.slice(ya, yb), zarr.slice(xa, xb)]
            : [zarr.slice(ya, yb), zarr.slice(xa, xb)],
        );
        if (counted.misses !== before) continue;
        const raw = chunk.data as ArrayLike<number>;
        // By the chunk's strides: an array may be stored in Fortran order.
        const [st, sy, sx] = timed ? chunk.stride : [0, ...chunk.stride];
        const ch = yb - ya;
        const cw = xb - xa;
        for (let k = k0; k < k1; k++) {
          for (let y = 0; y < ch; y++) {
            for (let x = 0; x < cw; x++) {
              const v = raw[(k - k0) * st + y * sy + x * sx];
              values[(k * h + ya - y0 + y) * w + xa - x0 + x] =
                v !== v || missing.includes(v) ? NaN : v * scale + offset;
            }
          }
        }
      }
    }
  }
  return { values, frames };
};

/** A window of the group's grid, in its cells. */
type Window = { x: number; y: number; width: number; height: number };

/** The parts of `window` each in one chunk of `rows` × `cols` cells. */
function* tilesOf({ x, y, width, height }: Window, rows: number, cols: number) {
  for (let ty = Math.floor(y / rows) * rows; ty < y + height; ty += rows) {
    for (let tx = Math.floor(x / cols) * cols; tx < x + width; tx += cols) {
      const y0 = Math.max(ty, y);
      const x0 = Math.max(tx, x);
      const y1 = Math.min(ty + rows, y + height);
      const x1 = Math.min(tx + cols, x + width);
      yield { y0, y1, x0, x1, h: y1 - y0, w: x1 - x0 };
    }
  }
}

/** Measures the cells of `window`, the ones around the water. */
const measure = async (
  open: (name: string) => Promise<Array3>,
  counted: { misses: number },
  groundName: string | undefined,
  flowNames: readonly [string, string] | undefined,
  window: Window,
): Promise<Measured> => {
  const level = await open("water_level");
  const frames = level.shape[0];
  const [, tileRows, tileCols] = level.chunks;
  const { width, height } = window;
  const ground = groundName ? await open(groundName) : undefined;
  const depths = new Reservoir(SAMPLES);
  // Sums for the least-squares slope of the ground against the level.
  let sumL = 0;
  let sumG = 0;
  let sumLL = 0;
  let sumLG = 0;
  // The frame each cell of the window is first wet in, -1 where never.
  const arrival = new Int32Array(width * height).fill(-1);
  let withGround = 0;
  let belowGround = 0;
  for (const { y0, y1, x0, x1, h, w } of tilesOf(window, tileRows, tileCols)) {
    {
      const tile = await readTile(level, y0, y1, x0, x1, counted);
      const g = ground && (await readTile(ground, y0, y1, x0, x1, counted));
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          for (let k = 0; k < frames; k++) {
            const v = tile.values[(k * h + y) * w + x];
            if (v !== v) continue;
            const cell = (y0 + y - window.y) * width + x0 + x - window.x;
            if (arrival[cell] < 0) arrival[cell] = k;
            if (!g) continue;
            const gv = g.values[((g.frames > 1 ? k : 0) * h + y) * w + x];
            if (gv !== gv) continue;
            withGround++;
            if (v - gv < -BELOW_GROUND) belowGround++;
            depths.add(v - gv);
            sumL += v;
            sumG += gv;
            sumLL += v * v;
            sumLG += v * gv;
          }
        }
      }
    }
  }
  const measured: Measured = {
    withGround,
    belowGround,
    depths: depths.sorted(),
    groundPerLevel: slopeOf(withGround, sumL, sumG, sumLL, sumLG),
  };
  if (!flowNames || frames < 2) return measured;

  // The water spreads toward the cells it reaches later: the gradient of the
  // arrival frame. Where it arrives, the flow should run that way.
  const lat = (await zarr.get(await open("lat"))).data as ArrayLike<number>;
  const lng = (await zarr.get(await open("lon"))).data as ArrayLike<number>;
  const latStep = Number(lat[1]) - Number(lat[0]);
  const lngStep = Number(lng[1]) - Number(lng[0]);
  const latMid = Number(lat[window.y + Math.floor(height / 2)]);
  const dx =
    111_320 * Math.cos((latMid * Math.PI) / 180) * Math.abs(lngStep) || 1;
  const dy = 110_950 * Math.abs(latStep) || 1;
  const [eastArray, northArray] = await Promise.all(flowNames.map(open));
  // In the window's cells.
  const at = (y: number, x: number) =>
    y < 0 || x < 0 || y >= height || x >= width ? -1 : arrival[y * width + x];
  // One-sided next to a cell never wet, centered elsewhere.
  const slope = (a: number, before: number, after: number, step: number) => {
    const b = before >= 0 ? before : a;
    const f = after >= 0 ? after : a;
    return (f - b) / ((before >= 0 && after >= 0 ? 2 : 1) * step);
  };
  let cells = 0;
  let eastDot = 0;
  let northDot = 0;
  let eastAcrossDot = 0;
  let northAcrossDot = 0;
  let eastSquares = 0;
  let northSquares = 0;
  let xSquares = 0;
  let ySquares = 0;
  for (const { y0, y1, x0, x1, h, w } of tilesOf(window, tileRows, tileCols)) {
    {
      let east: Awaited<ReturnType<typeof readTile>> | undefined;
      let north: typeof east;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const gy = y0 + y - window.y;
          const gx = x0 + x - window.x;
          const a = arrival[gy * width + gx];
          // Wet from the start: the water did not spread there.
          if (a <= 0) continue;
          const sx =
            slope(a, at(gy, gx - 1), at(gy, gx + 1), dx) * Math.sign(lngStep);
          const sy =
            slope(a, at(gy - 1, gx), at(gy + 1, gx), dy) * Math.sign(latStep);
          const length = Math.hypot(sx, sy);
          if (!length) continue;
          east ??= await readTile(eastArray, y0, y1, x0, x1, counted);
          north ??= await readTile(northArray, y0, y1, x0, x1, counted);
          // The flow over the first frames the cell is wet.
          let fe = 0;
          let fn = 0;
          let m = 0;
          for (let k = a; k < Math.min(frames, a + 3); k++) {
            const e = east.values[((east.frames > 1 ? k : 0) * h + y) * w + x];
            const n =
              north.values[((north.frames > 1 ? k : 0) * h + y) * w + x];
            if (e !== e || n !== n) continue;
            fe += e;
            fn += n;
            m++;
          }
          if (!m) continue;
          fe /= m;
          fn /= m;
          const ux = sx / length;
          const uy = sy / length;
          cells++;
          eastDot += fe * ux;
          northDot += fn * uy;
          eastAcrossDot += fe * uy;
          northAcrossDot += fn * ux;
          eastSquares += fe * fe;
          northSquares += fn * fn;
          xSquares += ux * ux;
          ySquares += uy * uy;
        }
      }
    }
  }
  const correlation = (dot: number, a: number, b: number) =>
    a > 0 && b > 0 ? dot / Math.sqrt(a * b) : 0;
  measured.flow = {
    cells,
    east: correlation(eastDot, eastSquares, xSquares),
    north: correlation(northDot, northSquares, ySquares),
    eastAcross: correlation(eastAcrossDot, eastSquares, ySquares),
    northAcross: correlation(northAcrossDot, northSquares, xSquares),
  };
  return measured;
};

/** The findings on the heights: water below the ground, and no depth. */
const checkHeights = (
  measured: Measured,
  depthMissing: boolean,
  storesDepth: boolean,
  groundFrom: CheckOptions["groundFrom"],
  result: CheckResult,
) => {
  const { withGround, belowGround, depths } = measured;
  if (withGround) {
    result.lines.push(
      `water over the ground: median ${quantile(depths, 0.5).toFixed(2)} m, ` +
        `99th percentile ${quantile(depths, 0.99).toFixed(2)} m; ` +
        `${((100 * belowGround) / withGround).toFixed(1)}% of the wet cells over the frames ` +
        `more than ${BELOW_GROUND} m below the ground`,
    );
  }
  if (withGround && belowGround / withGround > BELOW_GROUND_SHARE) {
    const shift = quantile(depths, 0.5);
    const spread = quantile(depths, 0.9) - quantile(depths, 0.1);
    const slope = measured.groundPerLevel;
    const share = `${((100 * belowGround) / withGround).toFixed(0)}%`;
    const finding: CheckFinding = {
      level: "error",
      message: `the water lies more than ${BELOW_GROUND} m below the ground in ${share} of the wet cells`,
      cause: "source data",
      tries: [
        "check that the ground is the simulation's own, on the cells of the levels (corners or centers, projection)",
      ],
    };
    // A ground in other units rises that many times as fast as the water
    // over it; the datums add the same offset to both, which the slope
    // leaves out.
    const units = [
      [100, "centimeters", 0.01],
      [1000, "millimeters", 0.001],
    ] as const;
    const scaled = units.find(([f]) => slope > f / 2 && slope < f * 2);
    if (scaled) {
      const [, name, scale] = scaled;
      finding.tries = [
        `the ground rises about ${slope.toFixed(0)} times as fast as the water over it: if it is in ${name}, convert it to meters (a netCDF ground raster takes "groundScale": ${scale})`,
      ];
    } else if (Math.abs(shift) > 2 && spread < 0.5 * Math.abs(shift)) {
      finding.message += `, by about ${(-shift).toFixed(1)} m everywhere`;
      const fromTerrain = `the levels are on another vertical datum than the ellipsoidal heights of "terrain": set "datum" to the levels' ("egm2008" for orthometric heights such as T.P.; the geoid lies 30–40 m above the ellipsoid in Japan)`;
      const fromSource = `the source's ground and levels count from different zeros, which "datum" and "datumOffset" move together: bring them onto one before converting`;
      if (groundFrom === "terrain") {
        finding.cause = "config";
        finding.tries = [fromTerrain];
      } else if (groundFrom === "source") {
        finding.tries = [fromSource];
      } else {
        finding.cause = "config or the source data";
        finding.tries = [
          `with the ground from "terrain": ${fromTerrain}`,
          `with the ground from the source: ${fromSource}`,
        ];
      }
    }
    result.findings.push(finding);
  }
  if (depthMissing) {
    const message =
      "the group has a ground height but no depth: the viewer cannot color by depth";
    // Water only at sea has no depth by "seaDepth"'s default, which may be
    // meant; a ground without any value where the water is is not.
    result.findings.push(
      storesDepth
        ? {
            level: "notice",
            message,
            cause: "config",
            tries: [
              `every wet cell's ground lies below "seaLevel", so all of them are taken as the sea: if the water reaches land, check that "seaLevel" is given in the heights after "datumOffset" (such as 0.917 for levels counting from T.P. +0.917 m)`,
              `to color the sea by depth, set "seaDepth": "surface"`,
            ],
          }
        : {
            level: "error",
            message,
            cause: "source data",
            tries: [
              "the ground has no value where the water is: check that the ground covers the flooded area",
            ],
          },
    );
  }
};

/**
 * The finding on the flow: a component against the spreading water. It is a
 * notice: water filling ponds uphill, as rain on the grid does, spreads
 * against its flow.
 */
const checkFlow = (
  flow: NonNullable<Measured["flow"]>,
  [eastName, northName]: readonly [string, string],
  result: CheckResult,
) => {
  if (flow.cells < FLOW_MIN_CELLS) {
    result.lines.push(
      `flow: ${flow.cells} cells where the water spreads, too few to check its direction`,
    );
    return;
  }
  result.lines.push(
    `flow along the spreading water: ${flow.east.toFixed(2)} east, ` +
      `${flow.north.toFixed(2)} north over ${flow.cells} cells (above 0 when right)`,
  );
  const swapped =
    Math.abs(flow.east) < FLOW_UNRELATED &&
    Math.abs(flow.north) < FLOW_UNRELATED &&
    Math.max(Math.abs(flow.eastAcross), Math.abs(flow.northAcross)) >
      2 * FLOW_UNRELATED;
  if (swapped) {
    // Once swapped, what is now east becomes north and the other way round.
    const negated = [
      ...(flow.northAcross < 0 ? [eastName] : []),
      ...(flow.eastAcross < 0 ? [northName] : []),
    ];
    result.findings.push({
      level: "notice",
      message: `${eastName} runs with the water's northward spreading and ${northName} with its eastward: the components look swapped`,
      cause: "config",
      tries: [
        `store the model's x (east) component as ${eastName} and its y (north) as ${northName}` +
          (negated.length
            ? `, then negate ${negated.join(" and ")} (such as a "vy" counting south: ${northName}: -vy)`
            : ""),
      ],
    });
    return;
  }
  const reversed = [
    ...(flow.east < FLOW_REVERSED ? [eastName] : []),
    ...(flow.north < FLOW_REVERSED ? [northName] : []),
  ];
  if (reversed.length) {
    result.findings.push({
      level: "notice",
      message: `${reversed.join(" and ")} ${reversed.length > 1 ? "run" : "runs"} against the spreading water`,
      cause: "config",
      tries: [
        `negate ${reversed.join(" and ")} in "properties" (such as a "vy" counting south: ${northName}: -vy)`,
        "water filling ponds uphill, as rain on the grid does, runs against its spread: then this is expected",
      ],
    });
  }
};

/**
 * Checks the group in `source` as the viewer would load it on each profile,
 * and its heights and flow.
 */
export const checkFloodZarr = async (
  source: { store: Readable } | { url: string },
  { profiles = ["desktop", "mobile"], groundFrom }: CheckOptions = {},
): Promise<CheckResult> => {
  const result: CheckResult = { lines: [], findings: [] };
  // As the viewer reads a URL: a 403 for missing metadata, as S3 answers
  // without list permission, is a 404.
  const counted = countingMisses(
    "store" in source
      ? source.store
      : new zarr.FetchStore(source.url, { fetch: refusedMetadataAsMissing() }),
  );
  const root = zarr.root(counted.store);
  const cannotLoad = (error: unknown) => {
    result.findings.push({
      level: "error",
      message: `the viewer cannot load the group: ${error instanceof Error ? error.message : String(error)}`,
      cause: "source data",
      tries: [
        "check that the path or URL is the group's directory, holding its zarr.json",
        "write the group again with navara-flood-zarr, whose limits keep it loadable",
      ],
    });
    return result;
  };
  // v3 first, as the viewer opens it, then v2 where v3's is not there.
  const orV2 =
    <T>(v2: () => Promise<T>) =>
    (error: unknown) => {
      if (zarr.isZarritaError(error, "NotFoundError", "InvalidMetadataError")) {
        return v2();
      }
      throw error;
    };
  const open = (name: string) =>
    zarr.open
      .v3(root.resolve(name), { kind: "array" })
      .catch(orV2(() => zarr.open.v2(root.resolve(name), { kind: "array" })));
  let attrs: Record<string, unknown>;
  try {
    // A group without metadata has no attributes, as the viewer reads it.
    attrs = await zarr.open
      .v3(root, { kind: "group" })
      .catch(orV2(() => zarr.open.v2(root, { kind: "group" })))
      .then(
        (group) => group.attrs,
        orV2(() => Promise.resolve({})),
      );
    // The frames from the metadata, so that a series no profile can hold is
    // not unpacked whole first.
    const frames = (await open("water_level")).shape[0];
    const fitting = profiles.filter(
      (name) => frames + 1 <= DEVICE_PROFILES[name].maxLayers,
    );
    if (!fitting.length) {
      checkLayers(frames, profiles, result);
      return result;
    }
  } catch (error) {
    return cannotLoad(error);
  }
  let series: TimeSeriesFloodSeries;
  const ledger = new LoadLedger();
  try {
    series = await loadTimeSeriesFloodWithin(
      source,
      undefined,
      undefined,
      ledger,
    );
  } catch (error) {
    return cannotLoad(error);
  }
  checkProfiles(series, ledger.peak, profiles, result);

  const groundName =
    typeof attrs.ground === "string" ? attrs.ground : undefined;
  const flowNames =
    Array.isArray(attrs.flow) &&
    attrs.flow.length === 2 &&
    attrs.flow.every((n) => typeof n === "string")
      ? (attrs.flow as [string, string])
      : undefined;
  const storesDepth =
    Array.isArray(attrs.properties) && attrs.properties.includes("depth");
  if (!groundName && !flowNames) return result;

  let measured: Measured;
  try {
    // The window of the series in the group's grid, by its first cell.
    const lat = (await zarr.get(await open("lat"))).data as ArrayLike<number>;
    const lng = (await zarr.get(await open("lon"))).data as ArrayLike<number>;
    const { grid } = series;
    const window: Window = {
      x: Math.round((grid.lng0 - Number(lng[0])) / grid.lngStep),
      y: Math.round((grid.lat0 - Number(lat[0])) / grid.latStep),
      width: grid.width,
      height: grid.height,
    };
    measured = await measure(open, counted, groundName, flowNames, window);
  } catch (error) {
    return cannotLoad(error);
  }
  checkHeights(
    measured,
    !!groundName && !("depth" in series.properties),
    // A stored depth left empty by the sea level, over a ground with values.
    storesDepth && measured.withGround > 0,
    groundFrom,
    result,
  );
  if (flowNames && measured.flow) checkFlow(measured.flow, flowNames, result);
  return result;
};

/** The report of `result`: its lines, then each finding with its hints. */
export const formatCheck = (result: CheckResult, warnOnly: boolean) => {
  const out = result.lines.map((line) => `check: ${line}`);
  for (const { level, message, cause, tries } of result.findings) {
    const label =
      level === "error" ? (warnOnly ? "warning" : "error") : "notice";
    out.push(`${label}: ${message}`);
    if (cause) out.push(`  cause: likely the ${cause}`);
    for (const t of tries) out.push(`  try: ${t}`);
  }
  return out.join("\n");
};
