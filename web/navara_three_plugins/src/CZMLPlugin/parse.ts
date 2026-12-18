/**
 * Reading a CZML document into static GeoJSON plus tables of the values that
 * change over time, one row per feature and one column per sample time.
 */
import type { Anchor } from "@navaramap/three";
import type { Feature, FeatureCollection } from "geojson";

/** One CZML packet. Only the fields listed in the plugin's docs are read. */
export type CZMLPacket = Record<string, unknown>;

/**
 * The `clock` of the document packet. Without an `interval` there, it spans
 * the availabilities of the packets shown.
 */
export type CZMLClock = {
  interval?: { start: Date; stop: Date };
  currentTime?: Date;
  multiplier?: number;
  /** What playing does at the end of the interval. */
  range?: "UNBOUNDED" | "CLAMPED" | "LOOP_STOP";
};

export type CZMLBounds = {
  west: number;
  south: number;
  east: number;
  north: number;
};

/**
 * Polygons drawn the same way. `color` and `opacity` hold `samples` values
 * per feature, feature after feature; `samples` is 1 when nothing in the
 * group is sampled.
 */
export type PolygonGroup = {
  kind: "polygon";
  geojson: FeatureCollection;
  samples: number;
  /** sRGB, 0 to 1: three values per feature and sample. */
  color: Float32Array;
  opacity: Float32Array;
  /** Whether any opacity is below 1. */
  translucent: boolean;
  /** Whether the polygons lie at the heights of their positions. */
  perPositionHeight: boolean;
  /**
   * CZML's `extrudedHeight` in meters above the ellipsoid, per feature and
   * sample: the top, or with `perPositionHeight` the bottom. Unset when the
   * polygons have none.
   */
  extrudedHeight?: Float32Array;
  /** Start and stop in ms per feature, when any packet has an `availability`. */
  availability?: Float64Array;
};

/** Polylines drawn the same way. The tables are laid out as in {@link PolygonGroup}. */
export type PolylineGroup = {
  kind: "polyline";
  geojson: FeatureCollection;
  samples: number;
  /** sRGB, 0 to 1: three values per feature and sample. */
  color: Float32Array;
  opacity: Float32Array;
  /** Whether any opacity is below 1. */
  translucent: boolean;
  /** Whether the polylines lie on the ground. */
  clampToGround: boolean;
  /** One width in pixels per feature. */
  width: Float32Array;
  /** Start and stop in ms per feature, when any packet has an `availability`. */
  availability?: Float64Array;
};

/** Labels sharing a font family and a background. Every table has one row per feature. */
export type LabelGroup = {
  kind: "label";
  geojson: FeatureCollection;
  /** The family of the CSS `font`. */
  font: string;
  /** sRGB, 0 to 1. Unset for labels without a background. */
  background?: [number, number, number];
  text: string[];
  /** Font size in pixels. */
  size: Float32Array;
  /** Shift in ems, x right and y down: two values per feature. */
  offset: Float32Array;
  anchor: Anchor[];
  /** sRGB, 0 to 1: three values per feature. */
  color: Float32Array;
  opacity: Float32Array;
  /** Start and stop in ms per feature, when any packet has an `availability`. */
  availability?: Float64Array;
};

/** Points. Every table has one row per feature. */
export type PointGroup = {
  kind: "point";
  geojson: FeatureCollection;
  /** Diameter in pixels. */
  size: Float32Array;
  /** sRGB, 0 to 1: three values per feature. */
  color: Float32Array;
  opacity: Float32Array;
  /** Whether any opacity is below 1. */
  translucent: boolean;
  /** Start and stop in ms per feature, when any packet has an `availability`. */
  availability?: Float64Array;
};

/** Billboards sharing `sizeInMeters`. Every table has one row per feature. */
export type BillboardGroup = {
  kind: "billboard";
  geojson: FeatureCollection;
  /** Whether a pixel of the image is a meter rather than a screen pixel. */
  sizeInMeters: boolean;
  /** The URL of the image. */
  image: string[];
  /** Scale of the image's own size. */
  scale: Float32Array;
  /** Shift in pixels, x right and y down: two values per feature. */
  offset: Float32Array;
  anchor: Anchor[];
  /** Clockwise, in degrees. */
  rotation: Float32Array;
  /** sRGB, 0 to 1: three values per feature. */
  color: Float32Array;
  opacity: Float32Array;
  /** Start and stop in ms per feature, when any packet has an `availability`. */
  availability?: Float64Array;
};

export type CZMLGroup =
  PolygonGroup | PolylineGroup | LabelGroup | PointGroup | BillboardGroup;

/** A glTF that moving packets are drawn with. */
export type MovingModel = {
  url: string;
  scale: number;
  minimumPixelSize: number;
};

/**
 * Packets whose position is sampled over time, drawn as points or models
 * moved by one `sampledPositions` motion. Per-object values are indexed alike.
 */
export type MovingGroup = {
  ids: string[];
  /** Sample times, Unix ms. */
  times: number[][];
  /** Longitude, latitude and height per sample. */
  positions: number[][];
  availability: (Interval | undefined)[];
  /** RGBA, 0 to 255: the point's color or the model's tint. */
  color: number[][];
  /** Index into `models`, or -1 for a point. */
  model: number[];
  models: MovingModel[];
  /** Diameter in pixels of the points; `undefined` for a group of models. */
  pixelSize?: number;
  /** Degrees clockwise from north, or along the way the object moves. */
  heading: number | "direction";
};

export type ParsedCZML = {
  name?: string;
  clock: CZMLClock;
  /** Sample times in ms, increasing; empty when nothing is sampled. */
  times: Float64Array;
  bounds?: CZMLBounds;
  groups: CZMLGroup[];
  /** Packets whose position is sampled, one group per mesh. */
  moving: MovingGroup[];
  /** What was left out, with the number of packets per reason. */
  skipped: Map<string, number>;
};

/** A value over the sample times: one constant, or one value per time. */
type Series = { times?: number[]; values: number[] };

/** Start and stop in ms. */
export type Interval = [number, number];

type PolygonEntry = {
  id: unknown;
  /**
   * The outer ring, then the holes: each a flat list of longitude, latitude
   * and height.
   */
  rings: number[][];
  color: Series;
  perPositionHeight: boolean;
  extrudedHeight?: Series;
  availability?: Interval;
};

type PolylineEntry = {
  id: unknown;
  /** A flat list of longitude, latitude and height. */
  positions: number[];
  color: Series;
  width: number;
  clampToGround: boolean;
  availability?: Interval;
};

type LabelEntry = {
  id: unknown;
  /** Longitude, latitude and height. */
  position: number[];
  text: string;
  family: string;
  /** Font size in pixels. */
  size: number;
  /** RGBA, 0 to 255. */
  color: number[];
  /** RGBA, 0 to 255. Unset for a label without a background. */
  background?: number[];
  /** Shift in pixels, x right and y down. */
  pixelOffset: number[];
  anchor: Anchor;
  availability?: Interval;
};

type PointEntry = {
  id: unknown;
  /** Longitude, latitude and height. */
  position: number[];
  /** Diameter in pixels. */
  size: number;
  color: Series;
  availability?: Interval;
};

type BillboardEntry = {
  id: unknown;
  /** Longitude, latitude and height. */
  position: number[];
  image: string;
  scale: number;
  sizeInMeters: boolean;
  /** Shift in pixels, x right and y down. */
  pixelOffset: number[];
  anchor: Anchor;
  /** Clockwise, in degrees. */
  rotation: number;
  color: Series;
  availability?: Interval;
};

type MovingEntry = {
  id: unknown;
  times: number[];
  positions: number[];
  availability?: Interval;
  color: number[];
  pixelSize?: number;
  model?: MovingModel;
  heading: number | "direction";
};

type Entries = {
  polygons: PolygonEntry[];
  polylines: PolylineEntry[];
  labels: LabelEntry[];
  points: PointEntry[];
  billboards: BillboardEntry[];
  moving: MovingEntry[];
};

const GRAPHICS = [
  "box",
  "corridor",
  "cylinder",
  "ellipse",
  "ellipsoid",
  "model",
  "path",
  "polylineVolume",
  "rectangle",
  "tileset",
  "wall",
];

// CZML's default polygon, polyline, label, point and billboard color.
const WHITE = [255, 255, 255, 255];

// CZML's default label font and background color.
const LABEL_FONT = "30px sans-serif";
const LABEL_BACKGROUND = [42, 42, 42, 204];

const CSS_PIXELS_PER_POINT = 96 / 72;

class Unsupported extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A property's value, given plainly or wrapped as `{ [key]: value }`. */
const unwrap = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : value;

/**
 * Whether a constant boolean property is on. Any truthy value counts, so a
 * document giving its booleans as strings turns the property on with `"True"`
 * and with `"False"` alike.
 */
const isTrue = (value: unknown): boolean => {
  const constant = unwrap(value, "boolean");
  return !Array.isArray(constant) && Boolean(constant);
};

/** A constant boolean property that defaults to true. */
function readFlag(value: unknown, name: string): boolean {
  if (value === undefined) return true;
  if (Array.isArray(value)) {
    throw new Unsupported(`${name} of several intervals`);
  }
  return isTrue(value);
}

/**
 * Whether a graphic is drawn: its `show`, and for a polygon its `fill`, is
 * not off. A polygon drawn only as an outline is left out.
 */
function isDrawn(graphic: Record<string, unknown>, name: string): boolean {
  if (!readFlag(graphic.show, `${name} show`)) return false;
  if (name !== "polygon" || readFlag(graphic.fill, "polygon fill")) return true;
  if (isTrue(graphic.outline)) throw new Unsupported("polygon outline");
  return false;
}

function parseTime(value: unknown, name: string): number {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  if (Number.isNaN(ms))
    throw new Unsupported(`${name} with a time of this form`);
  return ms;
}

function parseInterval(value: unknown, name: string): Interval {
  const [start, stop] = typeof value === "string" ? value.split("/") : [];
  return [parseTime(start, name), parseTime(stop, name)];
}

/** Calls `read`, counting what it cannot read in `skip` instead of throwing. */
function readOrSkip(read: () => void, skip: (reason: string) => void): void {
  try {
    read();
  } catch (error) {
    if (!(error instanceof Unsupported)) throw error;
    skip(error.message);
  }
}

function parseClock(value: unknown, skip: (reason: string) => void): CZMLClock {
  if (!isRecord(value)) return {};
  const clock: CZMLClock = {};
  if (value.interval !== undefined) {
    readOrSkip(() => {
      const [start, stop] = parseInterval(value.interval, "clock interval");
      clock.interval = { start: new Date(start), stop: new Date(stop) };
    }, skip);
  }
  if (value.currentTime !== undefined) {
    readOrSkip(() => {
      clock.currentTime = new Date(
        parseTime(value.currentTime, "clock currentTime"),
      );
    }, skip);
  }
  if (typeof value.multiplier === "number") clock.multiplier = value.multiplier;
  if (
    value.range === "UNBOUNDED" ||
    value.range === "CLAMPED" ||
    value.range === "LOOP_STOP"
  ) {
    clock.range = value.range;
  }
  return clock;
}

/**
 * Reads a property given as a constant or as time-tagged samples, `stride`
 * numbers per value. Samples are a flat list of a time followed by one value;
 * the time is an ISO 8601 string, or seconds from `epoch`.
 */
function readSeries(
  property: Record<string, unknown>,
  list: unknown,
  stride: number,
  name: string,
): Series {
  if (
    property.interpolationAlgorithm !== undefined &&
    property.interpolationAlgorithm !== "LINEAR"
  ) {
    throw new Unsupported(
      `${name} with ${String(property.interpolationAlgorithm)} interpolation`,
    );
  }
  if (!Array.isArray(list)) throw new Unsupported(`${name} of this form`);
  if (list.length === stride) return { values: list as number[] };

  if (list.length === 0 || list.length % (stride + 1) !== 0) {
    throw new Unsupported(`${name} of this form`);
  }
  const epoch =
    property.epoch === undefined ? undefined : parseTime(property.epoch, name);
  const times: number[] = [];
  const values: number[] = [];
  for (let i = 0; i < list.length; i += stride + 1) {
    const tag: unknown = list[i];
    if (typeof tag === "number") {
      if (epoch === undefined) {
        throw new Unsupported(
          `${name} with sample times in seconds and no epoch`,
        );
      }
      times.push(epoch + tag * 1000);
    } else {
      times.push(parseTime(tag, name));
    }
    for (let j = 1; j <= stride; j++) values.push(list[i + j] as number);
  }
  return { times, values };
}

function readNumber(value: unknown, name: string): Series {
  if (typeof value === "number") return { values: [value] };
  if (isRecord(value)) {
    if (typeof value.number === "number") return { values: [value.number] };
    return readSeries(value, value.number, 1, name);
  }
  throw new Unsupported(`${name} of this form`);
}

/** A color property as RGBA, 0 to 255: `fallback` when it is unset. */
function readRgba(color: unknown, name: string, fallback: number[]): Series {
  if (color === undefined) return { values: fallback };
  if (!isRecord(color)) throw new Unsupported(`${name} of this form`);
  if (color.rgba !== undefined) return readSeries(color, color.rgba, 4, name);
  if (color.rgbaf !== undefined) {
    const series = readSeries(color, color.rgbaf, 4, name);
    return { times: series.times, values: series.values.map((v) => v * 255) };
  }
  throw new Unsupported(`${name} of this form`);
}

/** The color of a `solidColor` material as RGBA, 0 to 255. */
function readColor(material: unknown, name: string): Series {
  if (material === undefined) return { values: WHITE };
  const solid = isRecord(material) ? material.solidColor : undefined;
  if (!isRecord(solid)) {
    throw new Unsupported(`${name} material other than solidColor`);
  }
  return readRgba(solid.color, `${name} color`, WHITE);
}

/** Converts a flat list of longitude, latitude and height to degrees. */
function toDegrees(list: number[], radians: boolean): number[] {
  if (!radians) return list;
  return list.map((v, i) => (i % 3 === 2 ? v : (v * 180) / Math.PI));
}

const isPositionList = (list: unknown, minPoints: number): list is number[] =>
  Array.isArray(list) &&
  list.length >= minPoints * 3 &&
  list.length % 3 === 0 &&
  list.every((v) => typeof v === "number");

/** Constant positions as a flat list of longitude, latitude and height. */
function readPositions(
  value: unknown,
  name: string,
  minPoints: number,
): number[] {
  if (!isRecord(value)) throw new Unsupported(`${name} without positions`);
  const list = value.cartographicDegrees ?? value.cartographicRadians;
  if (value.epoch !== undefined || !isPositionList(list, minPoints)) {
    throw new Unsupported(
      `${name} positions that are sampled or not cartographic`,
    );
  }
  return toDegrees(list, value.cartographicDegrees === undefined);
}

/** The holes of a polygon, each as a flat list of longitude, latitude and height. */
function readHoles(value: unknown): number[][] {
  if (value === undefined) return [];
  const lists = isRecord(value)
    ? (value.cartographicDegrees ?? value.cartographicRadians)
    : undefined;
  if (!isRecord(value) || !Array.isArray(lists)) {
    throw new Unsupported("polygon holes that are sampled or not cartographic");
  }
  const holes = lists.filter(
    (list: unknown) => !Array.isArray(list) || list.length > 0,
  );
  if (!holes.every((list) => isPositionList(list, 3))) {
    throw new Unsupported("polygon holes that are sampled or not cartographic");
  }
  const radians = value.cartographicDegrees === undefined;
  return (holes as number[][]).map((list) => toDegrees(list, radians));
}

function readPolygon(
  polygon: Record<string, unknown>,
  id: unknown,
  availability: Interval | undefined,
): PolygonEntry {
  const perPositionHeight = isTrue(polygon.perPositionHeight);
  // `height` is unused below positions with their own heights, and its
  // default 0 is the bottom drawn otherwise.
  if (!perPositionHeight && polygon.height !== undefined) {
    const height = readNumber(polygon.height, "polygon height");
    if (height.times || height.values[0] !== 0) {
      throw new Unsupported("polygon height");
    }
  }
  if (!perPositionHeight && polygon.extrudedHeight === undefined) {
    throw new Unsupported(
      "polygon without extrudedHeight or perPositionHeight",
    );
  }
  return {
    id,
    rings: [
      readPositions(polygon.positions, "polygon", 3),
      ...readHoles(polygon.holes),
    ],
    color: readColor(polygon.material, "polygon"),
    perPositionHeight,
    extrudedHeight:
      polygon.extrudedHeight === undefined
        ? undefined
        : readNumber(polygon.extrudedHeight, "polygon extrudedHeight"),
    availability,
  };
}

function readPolyline(
  line: Record<string, unknown>,
  id: unknown,
  availability: Interval | undefined,
): PolylineEntry {
  const width =
    line.width === undefined
      ? { values: [1] }
      : readNumber(line.width, "polyline width");
  if (width.times) throw new Unsupported("polyline width that is sampled");
  return {
    id,
    positions: readPositions(line.positions, "polyline", 2),
    color: readColor(line.material, "polyline"),
    width: width.values[0],
    clampToGround: isTrue(line.clampToGround),
    availability,
  };
}

/** A constant color as RGBA, 0 to 255. */
function readConstantColor(
  value: unknown,
  name: string,
  fallback: number[],
): number[] {
  const series = readRgba(value, name, fallback);
  if (series.times) throw new Unsupported(`${name} that is sampled`);
  return series.values;
}

/** The size in pixels and the first family of a CSS `font`. */
function readFont(value: unknown): { size: number; family: string } {
  const font = unwrap(value, "font") ?? LABEL_FONT;
  const match =
    typeof font === "string"
      ? /(\d*\.?\d+)(px|pt)(?:\/\S+)?\s+(.+)$/.exec(font.trim())
      : null;
  if (!match) throw new Unsupported("label font of this form");
  const [, size, unit, families] = match;
  return {
    size: Number(size) * (unit === "pt" ? CSS_PIXELS_PER_POINT : 1),
    family: families
      .split(",")[0]
      .trim()
      .replace(/^["']|["']$/g, ""),
  };
}

const HORIZONTAL_ANCHORS = new Map([
  ["LEFT", "left"],
  ["CENTER", ""],
  ["RIGHT", "right"],
]);

// An anchor has no baseline, so BASELINE is placed as BOTTOM.
const VERTICAL_ANCHORS = new Map([
  ["TOP", "top"],
  ["CENTER", ""],
  ["BOTTOM", "bottom"],
  ["BASELINE", "bottom"],
]);

/** The part of a label or billboard its origins put on its position. */
function readAnchor(graphic: Record<string, unknown>, name: string): Anchor {
  const { horizontalOrigin, verticalOrigin } = graphic;
  const horizontal = HORIZONTAL_ANCHORS.get(
    String(unwrap(horizontalOrigin, "horizontalOrigin") ?? "CENTER"),
  );
  const vertical = VERTICAL_ANCHORS.get(
    String(unwrap(verticalOrigin, "verticalOrigin") ?? "CENTER"),
  );
  if (horizontal === undefined) {
    throw new Unsupported(`${name} horizontalOrigin of this form`);
  }
  if (vertical === undefined) {
    throw new Unsupported(`${name} verticalOrigin of this form`);
  }
  if (!vertical) return (horizontal || "center") as Anchor;
  return (horizontal ? `${vertical}-${horizontal}` : vertical) as Anchor;
}

/** The constant position of a packet, as longitude, latitude and height. */
function readPosition(position: unknown, name: string): number[] {
  if (!isRecord(position)) throw new Unsupported(`${name} without a position`);
  const point = position.cartographicDegrees ?? position.cartographicRadians;
  if (
    position.epoch !== undefined ||
    !isPositionList(point, 1) ||
    point.length !== 3
  ) {
    throw new Unsupported(
      `${name} position that is sampled or not cartographic`,
    );
  }
  return toDegrees(point, position.cartographicDegrees === undefined);
}

/** A constant `pixelOffset`, x right and y down. */
function readPixelOffset(value: unknown, name: string): number[] {
  if (value === undefined) return [0, 0];
  const offset = isRecord(value) ? value.cartesian2 : undefined;
  if (!Array.isArray(offset) || offset.length !== 2) {
    throw new Unsupported(`${name} pixelOffset of this form`);
  }
  return offset as number[];
}

/** A constant number property: `fallback` when it is unset. */
function readConstant(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  const series = readNumber(value, name);
  if (series.times) throw new Unsupported(`${name} that is sampled`);
  return series.values[0];
}

function readLabel(
  label: Record<string, unknown>,
  position: unknown,
  id: unknown,
  availability: Interval | undefined,
): LabelEntry {
  const text = unwrap(label.text, "string");
  if (typeof text !== "string") {
    throw new Unsupported("label without a constant text");
  }

  return {
    id,
    position: readPosition(position, "label"),
    text,
    ...readFont(label.font),
    color: readConstantColor(label.fillColor, "label fillColor", WHITE),
    background: isTrue(label.showBackground)
      ? readConstantColor(
          label.backgroundColor,
          "label backgroundColor",
          LABEL_BACKGROUND,
        )
      : undefined,
    pixelOffset: readPixelOffset(label.pixelOffset, "label"),
    anchor: readAnchor(label, "label"),
    availability,
  };
}

function readPoint(
  point: Record<string, unknown>,
  position: unknown,
  id: unknown,
  availability: Interval | undefined,
): PointEntry {
  return {
    id,
    position: readPosition(position, "point"),
    size: readConstant(point.pixelSize, "point pixelSize", 1),
    color: { values: readConstantColor(point.color, "point color", WHITE) },
    availability,
  };
}

/** The URL of a URI, resolved against `baseUrl` when relative. */
function resolveUri(
  uri: string,
  baseUrl: string | undefined,
  name: string,
): string {
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    throw new Unsupported(`${name} that is not a URL`);
  }
}

/** Whether a position is sampled: more than one point, or a time per point. */
function isSampled(position: unknown): boolean {
  if (!isRecord(position)) return false;
  const list =
    position.cartographicDegrees ??
    position.cartographicRadians ??
    position.cartesian;
  return Array.isArray(list) && list.length > 3;
}

/**
 * The samples of a sampled position. Of the interpolations, LINEAR and
 * LAGRANGE of degree 1 (the same line) are read.
 */
function readSampledPosition(
  position: Record<string, unknown>,
  name: string,
): { times: number[]; positions: number[] } {
  if (position.referenceFrame === "INERTIAL") {
    throw new Unsupported(`${name} position in the INERTIAL frame`);
  }
  const algorithm = position.interpolationAlgorithm ?? "LINEAR";
  const degree = position.interpolationDegree ?? 1;
  if (algorithm !== "LINEAR" && !(algorithm === "LAGRANGE" && degree === 1)) {
    throw new Unsupported(
      `${name} position with ${String(algorithm)} interpolation of degree ${String(degree)}`,
    );
  }
  const radians = position.cartographicDegrees === undefined;
  const list = position.cartographicDegrees ?? position.cartographicRadians;
  if (list === undefined) {
    throw new Unsupported(`${name} position that is not cartographic`);
  }
  const series = readSeries(
    { epoch: position.epoch },
    list,
    3,
    `${name} position`,
  );
  if (!series.times) throw new Unsupported(`${name} position of this form`);
  // A value that is not a number (JSON writes NaN as null) drops its sample.
  const values = series.values.map((v) =>
    typeof v === "number" ? v : Number.NaN,
  );
  return { times: series.times, positions: toDegrees(values, radians) };
}

/** The heading of a model: along its velocity with `velocityReference`. */
function readHeading(
  orientation: unknown,
  skip: (reason: string) => void,
): number | "direction" {
  if (isRecord(orientation)) {
    if (orientation.velocityReference !== undefined) return "direction";
    if (orientation.unitQuaternion !== undefined) {
      skip("orientation other than velocityReference");
    }
  }
  // Without an orientation a model's +Z (its front) faces east.
  return 90;
}

/**
 * The model, or `undefined` when it cannot be read and the packet has a
 * point to draw instead.
 */
function readModelOr(
  model: Record<string, unknown>,
  baseUrl: string | undefined,
  hasPoint: boolean,
  skip: (reason: string) => void,
): ReturnType<typeof readModel> | undefined {
  try {
    return readModel(model, baseUrl);
  } catch (error) {
    if (!hasPoint || !(error instanceof Unsupported)) throw error;
    skip(error.message);
    return undefined;
  }
}

function readModel(
  model: Record<string, unknown>,
  baseUrl: string | undefined,
): { model: MovingModel; color: number[] } {
  const uri = unwrap(model.gltf, "uri");
  if (typeof uri !== "string") {
    throw new Unsupported("model without a constant gltf");
  }
  return {
    model: {
      url: resolveUri(uri, baseUrl, "model gltf"),
      scale: readConstant(model.scale, "model scale", 1),
      // A size below 0 never applies; a motion target refuses one.
      minimumPixelSize: Math.max(
        0,
        readConstant(model.minimumPixelSize, "model minimumPixelSize", 0),
      ),
    },
    color: readConstantColor(model.color, "model color", WHITE),
  };
}

/**
 * A packet with a sampled position, drawn by its model, or by its point when
 * it has no model or one that cannot be read.
 */
function readMoving(
  packet: CZMLPacket,
  availability: Interval | undefined,
  baseUrl: string | undefined,
  skip: (reason: string) => void,
): MovingEntry | undefined {
  const { model, point } = packet;
  const drawsModel = isRecord(model) && isDrawn(model, "model");
  const drawsPoint = isRecord(point) && isDrawn(point, "point");
  if (!drawsModel && !drawsPoint) return undefined;
  const { times, positions } = readSampledPosition(
    packet.position as Record<string, unknown>,
    drawsModel ? "model" : "point",
  );
  const base = { id: packet.id, times, positions, availability };
  const read = drawsModel
    ? readModelOr(model, baseUrl, drawsPoint, skip)
    : undefined;
  if (read) {
    if (drawsPoint) skip("point of a packet drawn by its model");
    if (read.color[3] < 255) skip("model color opacity");
    return {
      ...base,
      ...read,
      heading: readHeading(packet.orientation, skip),
    };
  }
  const p = point as Record<string, unknown>;
  const color = readConstantColor(p.color, "point color", WHITE);
  if (color[3] < 255) skip("moving point color opacity");
  return {
    ...base,
    color,
    pixelSize: readConstant(p.pixelSize, "point pixelSize", 1),
    heading: 0,
  };
}

function readBillboard(
  billboard: Record<string, unknown>,
  position: unknown,
  id: unknown,
  availability: Interval | undefined,
  baseUrl: string | undefined,
): BillboardEntry {
  const uri = unwrap(billboard.image, "uri");
  if (typeof uri !== "string") {
    throw new Unsupported("billboard without a constant image");
  }
  const image = resolveUri(uri, baseUrl, "billboard image");
  // Only the height of a billboard can be set: its width follows the image.
  if (billboard.width !== undefined || billboard.height !== undefined) {
    throw new Unsupported("billboard width or height");
  }
  const sizeInMeters = isTrue(billboard.sizeInMeters);
  const pixelOffset = readPixelOffset(billboard.pixelOffset, "billboard");
  // The offset of a billboard sized in meters is in meters too.
  if (sizeInMeters && pixelOffset.some((v) => v !== 0)) {
    throw new Unsupported("billboard pixelOffset with sizeInMeters");
  }
  const rotation = readConstant(billboard.rotation, "billboard rotation", 0);
  return {
    id,
    position: readPosition(position, "billboard"),
    image,
    scale: readConstant(billboard.scale, "billboard scale", 1),
    sizeInMeters,
    pixelOffset,
    anchor: readAnchor(billboard, "billboard"),
    // CZML turns a billboard counter-clockwise, in radians.
    rotation: (-rotation * 180) / Math.PI,
    color: {
      values: readConstantColor(billboard.color, "billboard color", WHITE),
    },
    availability,
  };
}

/**
 * Adds the shapes of a packet to `entries`: its polygon, polyline, label,
 * point and billboard, whichever it has. Whatever else the packet draws is passed to
 * `skip`, once per reason.
 */
function readPacket(
  packet: CZMLPacket,
  entries: Entries,
  baseUrl: string | undefined,
  skip: (reason: string) => void,
): void {
  const moving =
    isSampled(packet.position) &&
    (isRecord(packet.model) || isRecord(packet.point));
  const graphics = GRAPHICS.filter(
    (key) => packet[key] !== undefined && !(moving && key === "model"),
  );
  if (graphics.length > 0) skip(graphics.join(", "));

  const { polygon, polyline, label, billboard } = packet;
  const point = moving ? undefined : packet.point;
  if (!moving && ![polygon, polyline, label, point, billboard].some(isRecord)) {
    return;
  }

  let availability: Interval | undefined;
  if (packet.availability !== undefined) {
    if (typeof packet.availability !== "string") {
      skip("availability with several intervals");
      return;
    }
    let valid = false;
    readOrSkip(() => {
      availability = parseInterval(packet.availability, "availability");
      valid = true;
    }, skip);
    if (!valid) return;
  }

  const read = <T>(
    into: T[],
    graphic: Record<string, unknown>,
    name: string,
    entry: () => T,
  ) => {
    readOrSkip(() => {
      if (isDrawn(graphic, name)) into.push(entry());
    }, skip);
  };
  if (moving) {
    readOrSkip(() => {
      const entry = readMoving(packet, availability, baseUrl, skip);
      if (entry) entries.moving.push(entry);
    }, skip);
  }
  if (isRecord(polygon)) {
    read(entries.polygons, polygon, "polygon", () =>
      readPolygon(polygon, packet.id, availability),
    );
  }
  if (isRecord(polyline)) {
    read(entries.polylines, polyline, "polyline", () =>
      readPolyline(polyline, packet.id, availability),
    );
  }
  if (isRecord(label)) {
    read(entries.labels, label, "label", () =>
      readLabel(label, packet.position, packet.id, availability),
    );
  }
  if (isRecord(point)) {
    read(entries.points, point, "point", () =>
      readPoint(point, packet.position, packet.id, availability),
    );
  }
  if (isRecord(billboard)) {
    read(entries.billboards, billboard, "billboard", () =>
      readBillboard(
        billboard,
        packet.position,
        packet.id,
        availability,
        baseUrl,
      ),
    );
  }
}

/** The points of a flat position list, with or without their heights. */
function toCoordinates(positions: number[], withHeight: boolean): number[][] {
  const coordinates: number[][] = [];
  for (let i = 0; i < positions.length; i += 3) {
    coordinates.push(
      withHeight
        ? [positions[i], positions[i + 1], positions[i + 2]]
        : [positions[i], positions[i + 1]],
    );
  }
  return coordinates;
}

function toFeatureCollection<T extends { id: unknown }>(
  entries: T[],
  geometry: (entry: T) => Feature["geometry"],
): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: entries.map((entry, index) => ({
      type: "Feature",
      properties: { id: entry.id, index },
      geometry: geometry(entry),
    })),
  };
}

/** The one list of sample times every sampled value has to share. */
function sharedTimes(entries: Entries): Float64Array {
  let shared: number[] | undefined;
  const check = (series: Series | undefined) => {
    const times = series?.times;
    if (!times) return;
    if (!shared) {
      shared = times;
      return;
    }
    if (
      times.length !== shared.length ||
      times.some((time, i) => time !== shared?.[i])
    ) {
      throw new Error(
        "CZMLPlugin: every sampled value in a document must use the same sample times.",
      );
    }
  };
  for (const entry of entries.polygons) {
    check(entry.color);
    check(entry.extrudedHeight);
  }
  for (const entry of entries.polylines) check(entry.color);

  const times = Float64Array.from(shared ?? []);
  for (let i = 1; i < times.length; i++) {
    if (times[i] <= times[i - 1]) {
      throw new Error("CZMLPlugin: the sample times must increase.");
    }
  }
  return times;
}

/** The entries sharing a key, in the order the keys first appear. */
function groupBy<T>(entries: T[], key: (entry: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const group = groups.get(key(entry));
    if (group) group.push(entry);
    else groups.set(key(entry), [entry]);
  }
  return [...groups.values()];
}

function buildAvailability(
  entries: { availability?: Interval }[],
): Float64Array | undefined {
  if (!entries.some((entry) => entry.availability)) return undefined;
  const availability = new Float64Array(entries.length * 2);
  entries.forEach((entry, index) => {
    availability[index * 2] = entry.availability?.[0] ?? -Infinity;
    availability[index * 2 + 1] = entry.availability?.[1] ?? Infinity;
  });
  return availability;
}

/** The color and opacity tables of a group, `samples` values per entry. */
function buildColors(entries: { color: Series }[], samples: number) {
  const color = new Float32Array(entries.length * samples * 3);
  const opacity = new Float32Array(entries.length * samples);
  let translucent = false;
  entries.forEach((entry, index) => {
    for (let sample = 0; sample < samples; sample++) {
      const at = index * samples + sample;
      const rgba = entry.color.times ? sample * 4 : 0;
      for (let c = 0; c < 3; c++) {
        color[at * 3 + c] = entry.color.values[rgba + c] / 255;
      }
      opacity[at] = entry.color.values[rgba + 3] / 255;
      if (opacity[at] < 1) translucent = true;
    }
  });
  return { color, opacity, translucent };
}

function buildPolygonGroup(
  entries: PolygonEntry[],
  sampleCount: number,
): PolygonGroup {
  const { perPositionHeight } = entries[0];
  const extruded = entries[0].extrudedHeight !== undefined;
  const sampled = entries.some(
    (entry) => entry.color.times ?? entry.extrudedHeight?.times,
  );
  const samples = sampled ? sampleCount : 1;
  const heights = new Float32Array(extruded ? entries.length * samples : 0);
  if (extruded) {
    entries.forEach((entry, index) => {
      const series = entry.extrudedHeight as Series;
      for (let sample = 0; sample < samples; sample++) {
        heights[index * samples + sample] =
          series.values[series.times ? sample : 0];
      }
    });
  }

  return {
    kind: "polygon",
    geojson: toFeatureCollection(entries, ({ rings }) => ({
      type: "Polygon",
      coordinates: rings.map((positions) => {
        const ring = toCoordinates(positions, perPositionHeight);
        const first = ring[0];
        const last = ring[ring.length - 1];
        if (first[0] !== last[0] || first[1] !== last[1]) ring.push([...first]);
        return ring;
      }),
    })),
    samples,
    ...buildColors(entries, samples),
    perPositionHeight,
    extrudedHeight: extruded ? heights : undefined,
    availability: buildAvailability(entries),
  };
}

function buildPolylineGroup(
  entries: PolylineEntry[],
  sampleCount: number,
): PolylineGroup {
  const samples = entries.some((entry) => entry.color.times) ? sampleCount : 1;
  return {
    kind: "polyline",
    geojson: toFeatureCollection(entries, ({ positions }) => ({
      type: "LineString",
      coordinates: toCoordinates(positions, true),
    })),
    samples,
    ...buildColors(entries, samples),
    clampToGround: entries[0].clampToGround,
    width: Float32Array.from(entries, (entry) => entry.width),
    availability: buildAvailability(entries),
  };
}

function buildLabelGroup(entries: LabelEntry[]): LabelGroup {
  const [{ family, background }] = entries;
  const color = new Float32Array(entries.length * 3);
  const offset = new Float32Array(entries.length * 2);
  entries.forEach((entry, index) => {
    for (let c = 0; c < 3; c++) color[index * 3 + c] = entry.color[c] / 255;
    offset[index * 2] = entry.pixelOffset[0] / entry.size;
    offset[index * 2 + 1] = entry.pixelOffset[1] / entry.size;
  });
  return {
    kind: "label",
    geojson: toFeatureCollection(entries, ({ position }) => ({
      type: "Point",
      coordinates: position,
    })),
    font: family,
    background: background && [
      background[0] / 255,
      background[1] / 255,
      background[2] / 255,
    ],
    text: entries.map((entry) => entry.text),
    size: Float32Array.from(entries, (entry) => entry.size),
    offset,
    anchor: entries.map((entry) => entry.anchor),
    color,
    opacity: Float32Array.from(entries, (entry) => entry.color[3] / 255),
    availability: buildAvailability(entries),
  };
}

function buildPointGroup(entries: PointEntry[]): PointGroup {
  return {
    kind: "point",
    geojson: toFeatureCollection(entries, ({ position }) => ({
      type: "Point",
      coordinates: position,
    })),
    size: Float32Array.from(entries, (entry) => entry.size),
    ...buildColors(entries, 1),
    availability: buildAvailability(entries),
  };
}

function buildBillboardGroup(entries: BillboardEntry[]): BillboardGroup {
  const { color, opacity } = buildColors(entries, 1);
  return {
    kind: "billboard",
    geojson: toFeatureCollection(entries, ({ position }) => ({
      type: "Point",
      coordinates: position,
    })),
    sizeInMeters: entries[0].sizeInMeters,
    image: entries.map((entry) => entry.image),
    scale: Float32Array.from(entries, (entry) => entry.scale),
    offset: Float32Array.from(entries.flatMap((entry) => entry.pixelOffset)),
    anchor: entries.map((entry) => entry.anchor),
    rotation: Float32Array.from(entries, (entry) => entry.rotation),
    color,
    opacity,
    availability: buildAvailability(entries),
  };
}

/**
 * Reads the packets of a CZML document. What the plugin cannot show is left
 * out and counted in `skipped`; a document whose sampled values do not share
 * their sample times is rejected. A relative billboard `image` is resolved
 * against `baseUrl`, and left out without it.
 */
export function parseCZML(
  packets: readonly CZMLPacket[],
  baseUrl?: string,
): ParsedCZML {
  if (!Array.isArray(packets)) {
    throw new Error("CZMLPlugin: a CZML document is an array of packets.");
  }
  let name: string | undefined;
  let clock: CZMLClock = {};
  const entries: Entries = {
    polygons: [],
    polylines: [],
    labels: [],
    points: [],
    billboards: [],
    moving: [],
  };
  const skipped = new Map<string, number>();
  const skip = (reason: string) => {
    skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
  };

  for (const packet of packets) {
    if (!isRecord(packet)) continue;
    if (packet.id === "document") {
      if (typeof packet.name === "string") name = packet.name;
      clock = parseClock(packet.clock, skip);
      continue;
    }
    readPacket(packet, entries, baseUrl, skip);
  }
  const { polygons, polylines, labels, points, billboards, moving } = entries;
  const placed = [...labels, ...points, ...billboards];

  const times = sharedTimes(entries);

  let bounds: CZMLBounds | undefined;
  const extend = (positions: number[]) => {
    for (let i = 0; i < positions.length; i += 3) {
      const lng = positions[i];
      const lat = positions[i + 1];
      bounds ??= { west: lng, south: lat, east: lng, north: lat };
      bounds.west = Math.min(bounds.west, lng);
      bounds.east = Math.max(bounds.east, lng);
      bounds.south = Math.min(bounds.south, lat);
      bounds.north = Math.max(bounds.north, lat);
    }
  };
  for (const { rings } of polygons) extend(rings[0]);
  for (const { positions } of polylines) extend(positions);
  for (const { position } of placed) extend(position);
  for (const entry of moving) extend(shownPositions(entry));

  if (!clock.interval) {
    let start = Infinity;
    let stop = -Infinity;
    for (const { availability } of [...polygons, ...polylines, ...placed]) {
      if (!availability) continue;
      start = Math.min(start, availability[0]);
      stop = Math.max(stop, availability[1]);
    }
    for (const entry of moving) {
      const span = shownSpan(entry);
      if (!span) continue;
      start = Math.min(start, span[0]);
      stop = Math.max(stop, span[1]);
    }
    if (start <= stop) {
      clock.interval = { start: new Date(start), stop: new Date(stop) };
    }
  }

  // A group becomes one layer, so it is split by what only a layer can set.
  const groups: CZMLGroup[] = [
    ...groupBy(polygons, (entry) =>
      [entry.perPositionHeight, entry.extrudedHeight !== undefined].join("|"),
    ).map((group) => buildPolygonGroup(group, times.length)),
    ...groupBy(polylines, (entry) => String(entry.clampToGround)).map((group) =>
      buildPolylineGroup(group, times.length),
    ),
    ...groupBy(labels, (entry) =>
      [entry.family, ...(entry.background?.slice(0, 3) ?? [])].join("|"),
    ).map(buildLabelGroup),
    ...(points.length > 0 ? [buildPointGroup(points)] : []),
    ...groupBy(billboards, (entry) => String(entry.sizeInMeters)).map(
      buildBillboardGroup,
    ),
  ];

  const movingGroups = groupBy(moving, (entry) =>
    [entry.heading, entry.pixelSize].join("|"),
  ).map(buildMovingGroup);

  return { name, clock, times, bounds, groups, moving: movingGroups, skipped };
}

/** Whether every value of sample `i` of a moving entry is a finite number. */
function isUsableSample(entry: MovingEntry, i: number): boolean {
  const { times, positions } = entry;
  return (
    Number.isFinite(times[i]) &&
    Number.isFinite(positions[i * 3]) &&
    Number.isFinite(positions[i * 3 + 1]) &&
    Number.isFinite(positions[i * 3 + 2])
  );
}

/** The positions of the samples a moving entry is drawn from. */
function shownPositions(entry: MovingEntry): number[] {
  const out: number[] = [];
  for (let i = 0; i < entry.times.length; i++) {
    if (isUsableSample(entry, i)) {
      out.push(...entry.positions.slice(i * 3, i * 3 + 3));
    }
  }
  return out;
}

/** When a moving entry is shown, or `undefined` when it never is. */
function shownSpan(entry: MovingEntry): Interval | undefined {
  let first = Infinity;
  let last = -Infinity;
  for (let i = 0; i < entry.times.length; i++) {
    if (!isUsableSample(entry, i)) continue;
    first = Math.min(first, entry.times[i]);
    last = Math.max(last, entry.times[i]);
  }
  const start = Math.max(first, entry.availability?.[0] ?? -Infinity);
  const stop = Math.min(last, entry.availability?.[1] ?? Infinity);
  return start <= stop ? [start, stop] : undefined;
}

function buildMovingGroup(entries: MovingEntry[]): MovingGroup {
  const models: MovingModel[] = [];
  const keys = new Map<string, number>();
  const model = entries.map((entry) => {
    const m = entry.model;
    if (!m) return -1;
    const key = [m.url, m.scale, m.minimumPixelSize].join("|");
    let index = keys.get(key);
    if (index === undefined) {
      index = models.length;
      keys.set(key, index);
      models.push(m);
    }
    return index;
  });
  return {
    ids: entries.map((entry) => String(entry.id)),
    times: entries.map((entry) => entry.times),
    positions: entries.map((entry) => entry.positions),
    availability: entries.map((entry) => entry.availability),
    color: entries.map((entry) => entry.color),
    model,
    models,
    pixelSize: entries[0].pixelSize,
    heading: entries[0].heading,
  };
}
