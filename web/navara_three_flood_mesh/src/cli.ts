/**
 * `navara-flood-zarr <config>`: converts a flood simulation into the Zarr
 * group `loadTimeSeriesFlood` reads, as a configuration file says (see
 * `ConvertConfig`). The converters themselves run anywhere; this wraps them
 * over files. `bin.ts` runs it.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { glob, readFile } from "node:fs/promises";
import { constants } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { AbsolutePath, AsyncMutable } from "@zarrita/storage";
import FileSystemStore from "@zarrita/storage/fs";

import {
  checkFloodZarr,
  DEVICE_PROFILES,
  formatCheck,
  type DeviceProfileName,
} from "./check";
import {
  convertMesh,
  convertPolygons,
  convertRasters,
  Egm2008Geoid,
  Ellipsoid,
  VerticalDatum,
  type Projection,
  type ConvertConfig,
  type FloodTolerance,
  type FloodZarrInfo,
  type Input,
  type MeshConfig,
  type TimeOptions,
  type PolygonsConfig,
  type PropertiesOption,
  type PropertyConfig,
  type RastersConfig,
  type RastersInfo,
  type ElevationDecoder,
  type RasterDemTerrain,
} from "./convert";
import { describeGrid } from "./convert/grid";
import { formatOf } from "./convert/input";
import { planeRectangularOf } from "./convert/projection";
import { parseDuration } from "./convert/time";
import { parseUtc } from "./utc";

const USAGE = `Usage: navara-flood-zarr [options] <config.json | config.mjs>
       navara-flood-zarr check [options] <group directory | URL>
       navara-flood-zarr --version

Options:
  --warn-only           report the check's errors as warnings and write the
                        group anyway (check: exit 0)
  --profile=<names>     check against these device profiles, comma-separated:
                        desktop, mobile (default: both)

The configuration holds the options of a converter by the shape of the data
("type"): convertRasters ("rasters", a regular grid, from CSV or netCDF),
convertMesh ("mesh", from CSV or netCDF) or convertPolygons ("polygons",
from CZML). The extension of the inputs gives their "format" unless it is
set. Paths are relative to the file; a module default-exports the same
object and may hold a properties callback and a VerticalDatum. A key the
converter does not take is an error.

"output" is replaced once the conversion succeeds: a directory there that
holds a Zarr group (a zarr.json or .zgroup) is deleted whole, any other is
refused. Before that, the new group is loaded as the viewer would, and
checked against the GPU limits and memory of each profile, for water below
the ground, a ground without any depth and a flow against the spreading
water; an error leaves "output" as it was. "check" runs the same on a group
already written. For example:

{
  "type": "rasters",
  "inputs": ["csv/flood_*m.csv"],
  "output": "flood.zarr",
  "corners": [["west", "south"], ["east", "north"]],
  "ground": "ground",
  "depth": "depth",
  "timePattern": "_(\\\\d+)m\\\\.csv$",
  "timeUnit": "minutes",
  "epoch": "2026-01-01T00:00:00Z",
  "interval": "30m",
  "maxLevelError": 0.05,
  "properties": { "speed": { "source": "speed", "precision": 0.001 } }
}
`;

/**
 * Whether a key must be given, for every key of `T`: a key the config types
 * add, drop or make required fails to compile until the lists below follow.
 */
type KeysOf<T> = {
  readonly [K in keyof Required<T>]: object extends Pick<T, K>
    ? "optional"
    : "required";
};

type Keys = Readonly<Record<string, "optional" | "required">>;

const COMMON_KEYS = {
  output: "required",
  interval: "optional",
  maxLevelError: "optional",
  maxErrorShare: "optional",
  properties: "optional",
  precision: "optional",
  units: "optional",
  labels: "optional",
  datum: "optional",
  seaLevel: "optional",
  seaDepth: "optional",
} as const;

const TIME_KEYS = {
  timePattern: "optional",
  timeUnit: "optional",
  epoch: "optional",
} as const;

const CONFIG_KEYS: {
  [T in ConvertConfig["type"]]: KeysOf<Extract<ConvertConfig, { type: T }>>;
} = {
  rasters: {
    ...COMMON_KEYS,
    ...TIME_KEYS,
    type: "required",
    format: "optional",
    inputs: "required",
    projection: "optional",
    resolution: "optional",
    corners: "optional",
    center: "optional",
    level: "optional",
    ground: "optional",
    depth: "optional",
    minDepth: "optional",
    time: "optional",
    series: "optional",
    terrain: "optional",
    groundScale: "optional",
    buildings: "optional",
    datumOffset: "optional",
    variable: "optional",
  },
  mesh: {
    ...COMMON_KEYS,
    ...TIME_KEYS,
    type: "required",
    format: "optional",
    inputs: "optional",
    input: "optional",
    mesh: "optional",
    nodes: "optional",
    faces: "optional",
    faceNodes: "optional",
    id: "optional",
    valuesOn: "optional",
    position: "optional",
    projection: "optional",
    resolution: "required",
    maxEdge: "optional",
    level: "optional",
    ground: "optional",
    depth: "optional",
    minDepth: "optional",
    time: "optional",
  },
  polygons: {
    ...COMMON_KEYS,
    type: "required",
    format: "optional",
    input: "required",
    resolution: "optional",
    time: "optional",
    terrain: "optional",
  },
};

const PROPERTY_KEYS: KeysOf<Exclude<PropertyConfig, string>> = {
  source: "optional",
  precision: "optional",
  units: "optional",
  label: "optional",
};

const TERRAIN_KEYS: KeysOf<RasterDemTerrain> = {
  type: "required",
  url: "required",
  elevationDecoder: "required",
  minZoom: "optional",
  maxZoom: "optional",
  tms: "optional",
};

const DECODER_KEYS: KeysOf<ElevationDecoder> = {
  r_scaler: "required",
  g_scaler: "required",
  b_scaler: "required",
  offset: "required",
  max_offset: "required",
  min_offset: "required",
  boundary: "required",
  epsilon: "required",
};

/** The edits that turn `a` into `b`, ignoring case. */
const distance = (a: string, b: string) => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  let row = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const next = [i];
    for (let j = 1; j <= y.length; j++) {
      next[j] = Math.min(
        row[j] + 1,
        next[j - 1] + 1,
        row[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1),
      );
    }
    row = next;
  }
  return row[y.length];
};

/** A plain object, as JSON gives; not a callback or a class instance. */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/**
 * Throws for a key of `value` that `keys` lacks, suggesting the nearest
 * one, and for a required key `value` lacks.
 */
const checkKeys = (value: Record<string, unknown>, keys: Keys, at: string) => {
  for (const key of Object.keys(value)) {
    if (Object.keys(keys).includes(key)) continue;
    let nearest = "";
    for (const known of Object.keys(keys)) {
      if (!nearest || distance(key, known) < distance(key, nearest)) {
        nearest = known;
      }
    }
    const close = distance(key, nearest) <= Math.max(2, key.length / 3);
    throw new Error(
      `${at} has an unknown key "${key}"` +
        (close ? `; did you mean "${nearest}"?` : "."),
    );
  }
  for (const [key, need] of Object.entries(keys)) {
    if (need === "required" && value[key] === undefined) {
      throw new Error(`${at} needs "${key}".`);
    }
  }
};

/** Throws for a key no converter takes, at any level of `config`. */
const checkConfig = (config: Record<string, unknown>, path: string) => {
  const type = config.type as ConvertConfig["type"];
  const at = `The "${type}" configuration in ${basename(path)}`;
  checkKeys(config, CONFIG_KEYS[type], at);
  for (const key of ["output", "input"]) {
    if (key in config && typeof config[key] !== "string") {
      throw new Error(`${at}: "${key}" must be a path.`);
    }
  }
  if (isPlainObject(config.properties)) {
    for (const [name, spec] of Object.entries(config.properties)) {
      if (isPlainObject(spec)) {
        checkKeys(spec, PROPERTY_KEYS, `${at}: properties.${name}`);
      }
    }
  }
  if (isPlainObject(config.terrain)) {
    checkKeys(config.terrain, TERRAIN_KEYS, `${at}: terrain`);
    if (isPlainObject(config.terrain.elevationDecoder)) {
      checkKeys(
        config.terrain.elevationDecoder,
        DECODER_KEYS,
        `${at}: terrain.elevationDecoder`,
      );
    }
  }
};

/** The configuration at `path`: JSON, or a module's default export. */
const loadConfig = async (path: string): Promise<ConvertConfig> => {
  let config: unknown;
  if (/\.json$/i.test(path)) {
    const text = await readFile(path, "utf8");
    try {
      config = JSON.parse(text);
    } catch (error) {
      // JSON.parse throws only SyntaxError.
      (error as SyntaxError).message =
        `${path} is not valid JSON: ${(error as SyntaxError).message}`;
      throw error;
    }
  } else {
    config = ((await import(pathToFileURL(path).href)) as { default: unknown })
      .default;
  }
  if (
    !isPlainObject(config) ||
    !Object.keys(CONFIG_KEYS).includes(config.type as string)
  ) {
    throw new Error(
      `${path} must set "type" to "rasters", "mesh" or "polygons".`,
    );
  }
  checkConfig(config, path);
  return config as ConvertConfig;
};

/** A file as a converter input, read when asked for. */
const fileInput = (path: string): Input => ({
  name: basename(path),
  read: () => readFile(path),
});

/** The files matching `patterns`, relative to `dir`, in name order. */
const filesOf = async (patterns: string[], dir: string) => {
  if (!Array.isArray(patterns)) {
    throw new Error(`"inputs" must be an array of file patterns.`);
  }
  const files = new Set<string>();
  for (const pattern of patterns) {
    let any = false;
    for await (const match of glob(pattern, { cwd: dir })) {
      files.add(resolve(dir, match));
      any = true;
    }
    if (!any) throw new Error(`${pattern} matches no file.`);
  }
  return [...files].sort();
};

/**
 * A store whose writes can be stopped: `close` waits for the writes in
 * flight and refuses later ones, so a directory removed after it stays
 * removed.
 */
export class ClosableStore implements AsyncMutable {
  readonly #inner: AsyncMutable;
  readonly #pending = new Set<Promise<void>>();
  #closed = false;

  constructor(inner: AsyncMutable) {
    this.#inner = inner;
  }

  get(
    key: AbsolutePath,
    options?: Parameters<AsyncMutable["get"]>[1],
  ): Promise<Uint8Array | undefined> {
    return this.#inner.get(key, options);
  }

  async set(key: AbsolutePath, value: Uint8Array): Promise<void> {
    if (this.#closed) throw new Error("The conversion was interrupted.");
    const write = this.#inner.set(key, value);
    this.#pending.add(write);
    try {
      await write;
    } finally {
      this.#pending.delete(write);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.allSettled([...this.#pending]);
  }
}

/** Moves `partial` to `output`, deleting what was there only after. */
const replace = (partial: string, output: string) => {
  if (!existsSync(output)) {
    renameSync(partial, output);
    return;
  }
  const old = `${partial}-old`;
  renameSync(output, old);
  try {
    renameSync(partial, output);
  } catch (error) {
    renameSync(old, output);
    throw error;
  }
  rmSync(old, { recursive: true, force: true });
};

/**
 * Runs `convert` into a new directory beside `output`, then `finish` on what
 * it made and the directory, which replaces the Zarr group at `output` once
 * both succeed; anything else at `output` is left alone and refused. The new
 * directory is removed when either fails or the process is interrupted.
 */
const writeTo = async <T>(
  output: string,
  convert: (store: ClosableStore) => Promise<T>,
  finish: (result: T, directory: string) => Promise<void>,
): Promise<T> => {
  if (
    existsSync(output) &&
    !existsSync(join(output, "zarr.json")) &&
    !existsSync(join(output, ".zgroup"))
  ) {
    throw new Error(`${output} exists and is not a Zarr group.`);
  }
  mkdirSync(dirname(output), { recursive: true });
  const partial = mkdtempSync(`${output}.partial-`);
  const store = new ClosableStore(new FileSystemStore(partial));
  // Exits as the shell reports a process the signal ended: 128 + its number,
  // once the writes in flight end, so none lands after the removal.
  const interrupted = async (signal: "SIGINT" | "SIGTERM") => {
    await store.close();
    rmSync(partial, { recursive: true, force: true, maxRetries: 3 });
    process.exit(128 + constants.signals[signal]);
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    const result = await convert(store);
    await finish(result, partial);
    replace(partial, output);
    return result;
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  } finally {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
  }
};

/**
 * The default export of the module at `value`, relative to `dir`; `names`
 * lists what else `key` may be.
 */
const defaultExportOf = async (
  key: string,
  value: string,
  dir: string,
  names: string,
): Promise<unknown> => {
  const path = resolve(dir, value);
  if (!existsSync(path)) {
    throw new Error(
      `${key} "${value}" is neither ${names} nor a module: ${path} does not exist.`,
    );
  }
  return ((await import(pathToFileURL(path).href)) as { default: unknown })
    .default;
};

const datumOf = async (value: string | VerticalDatum, dir: string) => {
  if (value === "egm2008") return new Egm2008Geoid();
  if (value === "ellipsoid") return new Ellipsoid();
  if (VerticalDatum.is(value)) return value;
  const datum = await defaultExportOf(
    "datum",
    value,
    dir,
    `"egm2008", "ellipsoid"`,
  );
  if (!VerticalDatum.is(datum)) {
    throw new Error(`${value} does not export a VerticalDatum by default.`);
  }
  return datum;
};

const projectionOf = async (
  value: string | Projection | undefined,
  dir: string,
): Promise<Projection | undefined> => {
  if (value === undefined || typeof value !== "string") return value;
  const zone = planeRectangularOf(value);
  if (zone) return zone;
  if (/^EPSG:/i.test(value)) {
    throw new Error(
      `${value} is not a JGD2011 plane rectangular zone (EPSG:6669 to EPSG:6687); give a module exporting a Projection instead.`,
    );
  }
  const projection = await defaultExportOf(
    "projection",
    value,
    dir,
    "a JGD2011 plane rectangular zone (EPSG:6669 to EPSG:6687)",
  );
  if (
    typeof projection !== "object" ||
    projection === null ||
    typeof (projection as Projection).toGeographic !== "function"
  ) {
    throw new Error(`${value} does not export a Projection by default.`);
  }
  return projection as Projection;
};

const toleranceOf = ({
  maxLevelError,
  maxErrorShare = 0.01,
}: ConvertConfig): FloodTolerance | undefined => {
  if (maxErrorShare !== 0.01 && maxLevelError === undefined) {
    throw new Error("maxErrorShare needs maxLevelError.");
  }
  return maxLevelError === undefined
    ? undefined
    : { maxLevelError, maxErrorShare };
};

/** The properties to store with their precisions, units and labels. */
const propertiesOf = ({
  properties,
  precision = {},
  units = {},
  labels = {},
}: ConvertConfig): {
  properties?: PropertiesOption;
  precision: Record<string, number>;
  units: Record<string, string>;
  labels: Record<string, string>;
} => {
  if (!properties || typeof properties === "function") {
    return { properties, precision, units, labels };
  }
  const sources = new Map<string, string>();
  const precisions = { ...precision };
  const unitsOf = { ...units };
  const labelsOf = { ...labels };
  for (const [name, spec] of Object.entries(
    properties as Record<string, PropertyConfig>,
  )) {
    const {
      source = name,
      precision: step,
      units: unit,
      label,
    } = typeof spec === "string" ? { source: spec } : spec;
    sources.set(name, source);
    if (step !== undefined) precisions[name] = step;
    if (unit !== undefined) unitsOf[name] = unit;
    if (label !== undefined) labelsOf[name] = label;
  }
  // Each property is a source's value under its own name: a list of the
  // names, or the names mapped to the sources they rename.
  const renamed = [...sources].some(([name, source]) => name !== source);
  return {
    properties: renamed ? Object.fromEntries(sources) : [...sources.keys()],
    precision: precisions,
    units: unitsOf,
    labels: labelsOf,
  };
};

const megabytes = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;

/** The GPU memory a viewer needs, for tuning the frames kept. */
const reportTextures = ({
  water,
  flow,
  properties,
}: FloodZarrInfo["textureBytes"]) =>
  console.error(
    `GPU textures: ${megabytes(water)} for the water surface` +
      (flow === undefined ? "" : `, ${megabytes(flow)} for the flow`) +
      Object.entries(properties)
        .map(([name, bytes]) => `, ${megabytes(bytes)} for ${name} while shown`)
        .join(""),
  );

/** What a conversion onto a regular grid made, with `more` to tell. */
const reportRasters = (
  info: RastersInfo,
  { resolution }: { resolution?: number },
  more = "",
) => {
  console.error(
    `source ${info.sourceWidth} × ${info.sourceHeight} cells; ` +
      `grid ${info.dx.toFixed(1)} × ${info.dy.toFixed(1)} m (` +
      (resolution !== undefined ? "sampled" : describeGrid(info.grid)) +
      `), ${info.width} × ${info.height} cells, ${info.frameCount} of ${info.stepCount} frames, ` +
      `${info.wetCells} wet cells in ${info.tiles} tiles${more}`,
  );
  reportTextures(info.textureBytes);
};

const intervalOf = ({ interval = 0 }: ConvertConfig) =>
  typeof interval === "number" ? interval : parseDuration(interval);

/** The time options of a CSV or raster configuration. */
const timeOf = (config: MeshConfig | RastersConfig): TimeOptions => {
  const epoch = config.epoch ? new Date(parseUtc(config.epoch)) : undefined;
  if (epoch && Number.isNaN(epoch.getTime())) {
    throw new Error(
      `epoch "${config.epoch}" is not a date such as "2026-01-01T00:00:00Z".`,
    );
  }
  return {
    time: "time" in config ? config.time : undefined,
    timePattern: config.timePattern
      ? new RegExp(config.timePattern)
      : undefined,
    timeUnit: config.timeUnit,
    epoch,
  };
};

/** What the command was asked to check, and how strictly. */
type CheckFlags = { warnOnly: boolean; profiles: DeviceProfileName[] };

/**
 * Checks the group at `target`, a directory or URL, and prints the report;
 * throws on an error unless `warnOnly`.
 */
const runCheck = async (
  target: { store: FileSystemStore } | { url: string },
  { warnOnly, profiles }: CheckFlags,
  written: boolean,
  groundFrom?: "terrain" | "source",
) => {
  const result = await checkFloodZarr(target, { profiles, groundFrom });
  const report = formatCheck(result, warnOnly);
  if (report) console.error(report);
  const errors = result.findings.filter((f) => f.level === "error").length;
  if (errors && !warnOnly) {
    throw new Error(
      `The check found ${errors} error${errors === 1 ? "" : "s"}` +
        (written ? "; the group was not written" : "") +
        `. Fix ${errors === 1 ? "it" : "them"}, or pass --warn-only to ` +
        (written
          ? "write it anyway."
          : `accept ${errors === 1 ? "it" : "them"}.`),
    );
  }
};

const mesh = async (config: MeshConfig, dir: string, flags: CheckFlags) => {
  if (!config.input === !config.inputs) {
    throw new Error("Give either inputs (CSV) or input (netCDF).");
  }
  const files = config.input
    ? [resolve(dir, config.input)]
    : await filesOf(config.inputs ?? [], dir);
  const format = formatOf(files.map(fileInput), config.format, [
    "csv",
    "netcdf",
  ]);
  if ((format === "netcdf") !== !!config.input) {
    throw new Error(
      "A netCDF mesh is one file (input); CSV values are files (inputs).",
    );
  }
  const convert = async (output: ClosableStore) => {
    const common = {
      output,
      projection: await projectionOf(config.projection, dir),
      resolution: config.resolution,
      maxEdge: config.maxEdge,
      level: config.level,
      ground: config.ground,
      depth: config.depth,
      minDepth: config.minDepth,
      datum: await datumOf(config.datum ?? "egm2008", dir),
      seaLevel: config.seaLevel,
      seaDepth: config.seaDepth,
      interval: intervalOf(config),
      tolerance: toleranceOf(config),
      ...propertiesOf(config),
    };
    if (format === "netcdf") {
      return convertMesh({
        ...common,
        input: fileInput(files[0]),
        mesh: config.mesh,
        epoch: timeOf(config).epoch,
      });
    }
    if (!config.position) throw new Error("CSV inputs need the position.");
    return convertMesh({
      ...common,
      inputs: files.map(fileInput),
      nodes: config.nodes ? fileInput(resolve(dir, config.nodes)) : undefined,
      faces: config.faces ? fileInput(resolve(dir, config.faces)) : undefined,
      faceNodes: config.faceNodes,
      id: config.id,
      valuesOn: config.valuesOn,
      position: config.position,
      ...timeOf(config),
    });
  };
  await writeTo(
    resolve(dir, config.output),
    convert,
    async (info, directory) => {
      console.error(
        `mesh ${info.nodeCount} nodes, ${info.triangleCount} triangles` +
          (info.droppedTriangles
            ? ` (${info.droppedTriangles} longer than maxEdge dropped)`
            : "") +
          `; grid ${info.dx.toFixed(1)} × ${info.dy.toFixed(1)} m, ` +
          `${info.width} × ${info.height} cells, ${info.frameCount} of ${info.stepCount} frames, ` +
          `${info.wetCells} wet cells in ${info.tiles} tiles`,
      );
      reportTextures(info.textureBytes);
      await runCheck(
        { store: new FileSystemStore(directory) },
        flags,
        true,
        "source",
      );
    },
  );
};

const rasters = async (
  config: RastersConfig,
  dir: string,
  flags: CheckFlags,
) => {
  const inputsOf = async (patterns: string[]) =>
    (await filesOf(patterns, dir)).map(fileInput);
  const fileOf = (path: string | undefined) =>
    path === undefined ? undefined : fileInput(resolve(dir, path));
  const inputs = await inputsOf(config.inputs);
  const format = formatOf(inputs, config.format, ["csv", "netcdf"]);
  const convert = async (output: ClosableStore) => {
    const common = {
      inputs,
      output,
      projection: await projectionOf(config.projection, dir),
      resolution: config.resolution,
      datum: await datumOf(config.datum ?? "egm2008", dir),
      terrain: config.terrain,
      seaLevel: config.seaLevel,
      seaDepth: config.seaDepth,
      interval: intervalOf(config),
      tolerance: toleranceOf(config),
      ...propertiesOf(config),
    };
    const { time, ...byName } = timeOf(config);
    if (format === "csv") {
      return convertRasters({
        ...common,
        format,
        corners: config.corners,
        center: config.center,
        level: config.level,
        ground: config.ground,
        depth: config.depth,
        minDepth: config.minDepth,
        time,
        ...byName,
      });
    }
    if (time) throw new Error("Rasters are timed by name; give timePattern.");
    return convertRasters({
      ...common,
      format,
      series: Object.fromEntries(
        await Promise.all(
          Object.entries(config.series ?? {}).map(async ([name, patterns]) => [
            name,
            await inputsOf(patterns),
          ]),
        ),
      ),
      ground: fileOf(config.ground),
      groundScale: config.groundScale,
      buildings: fileOf(config.buildings),
      datumOffset: config.datumOffset,
      variable: config.variable,
      ...byName,
    });
  };
  await writeTo(
    resolve(dir, config.output),
    convert,
    async (info, directory) => {
      reportRasters(info, config);
      await runCheck(
        { store: new FileSystemStore(directory) },
        flags,
        true,
        config.ground ? "source" : config.terrain ? "terrain" : undefined,
      );
    },
  );
};

const polygons = async (
  config: PolygonsConfig,
  dir: string,
  flags: CheckFlags,
) => {
  const input = fileInput(resolve(dir, config.input));
  formatOf([input], config.format, ["czml"]);
  await writeTo(
    resolve(dir, config.output),
    async (output) =>
      convertPolygons({
        input,
        output,
        datum: await datumOf(config.datum ?? "ellipsoid", dir),
        terrain: config.terrain,
        seaLevel: config.seaLevel,
        seaDepth: config.seaDepth,
        resolution: config.resolution,
        time: config.time,
        interval: intervalOf(config),
        tolerance: toleranceOf(config),
        ...propertiesOf(config),
      }),
    async (info, directory) => {
      reportRasters(
        info,
        config,
        `, ${info.uncovered} cell-steps outside the triangulation`,
      );
      await runCheck(
        { store: new FileSystemStore(directory) },
        flags,
        true,
        config.terrain ? "terrain" : undefined,
      );
    },
  );
};

/** The version of this package, from the package.json above `dist` or `src`. */
const versionOf = () =>
  (
    JSON.parse(
      readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), "../package.json"),
        "utf8",
      ),
    ) as { version: string }
  ).version;

/** The options among `args`; throws for one the command does not take. */
const flagsOf = (args: readonly string[]): CheckFlags => {
  const flags: CheckFlags = {
    warnOnly: false,
    profiles: Object.keys(DEVICE_PROFILES) as DeviceProfileName[],
  };
  for (const arg of args) {
    if (arg === "--warn-only") {
      flags.warnOnly = true;
      continue;
    }
    const known = Object.keys(DEVICE_PROFILES);
    if (arg === "--profile") {
      throw new Error(
        `--profile takes its names after "=", such as --profile=mobile.`,
      );
    }
    const profile = /^--profile=(.*)$/.exec(arg);
    if (!profile) throw new Error(`Unknown option ${arg}.`);
    const names = profile[1].split(",");
    for (const name of names) {
      if (!known.includes(name)) {
        throw new Error(
          name
            ? `Unknown profile "${name}"; --profile takes ${known.join(", ")}.`
            : `--profile needs ${known.join(", ")}.`,
        );
      }
    }
    flags.profiles = [...new Set(names)] as DeviceProfileName[];
  }
  return flags;
};

/**
 * Runs the command with `args`, the arguments after its name, and returns
 * its exit code. Paths resolve from the working directory.
 */
export const main = async (args: readonly string[]): Promise<number> => {
  const [first] = args;
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  if (args.includes("--version")) {
    console.log(versionOf());
    return 0;
  }
  if (!first) {
    console.error(USAGE);
    return 1;
  }
  try {
    const flags = flagsOf(args.filter((a) => a.startsWith("-")));
    const [path, ...rest] = args.filter((a) => !a.startsWith("-"));
    if (path === "check") {
      const [target, ...extra] = rest;
      if (!target) throw new Error("check needs a group directory or URL.");
      if (extra.length) {
        throw new Error(`check takes one group; remove ${extra.join(" ")}.`);
      }
      await runCheck(
        /^https?:\/\//i.test(target)
          ? { url: target }
          : { store: new FileSystemStore(resolve(target)) },
        flags,
        false,
      );
      return 0;
    }
    if (!path) throw new Error("Give a configuration file.");
    if (rest.length) {
      throw new Error(
        `navara-flood-zarr takes one configuration file; remove ${rest.join(" ")}.`,
      );
    }
    const file = resolve(path);
    const config = await loadConfig(file);
    const dir = dirname(file);
    if (config.type === "rasters") await rasters(config, dir, flags);
    else if (config.type === "mesh") await mesh(config, dir, flags);
    else await polygons(config, dir, flags);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error("Run navara-flood-zarr --help for usage.");
    return 1;
  }
};
