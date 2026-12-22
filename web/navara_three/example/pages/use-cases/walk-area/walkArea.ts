import type {
  Feature,
  FeatureCollection,
  Point,
  Polygon,
  Position,
} from "geojson";

/**
 * Properties of the CMS `walk-area` model, keyed by field. `blocked` and
 * `order` are absent when the item leaves them unset.
 */
export type WalkAreaProperties = {
  name: string;
  blocked?: boolean;
  order?: number;
};

export type WalkAreaGeoJson = FeatureCollection<
  Point | Polygon,
  WalkAreaProperties
>;

/** Metres east and north of the area's origin. */
export type LocalPoint = { east: number; north: number };

type Attributes = { id: string; name: string; blocked: boolean; order: number };

export type WalkAreaFeature =
  | (Attributes & { kind: "point"; position: LocalPoint })
  | (Attributes & { kind: "polygon"; rings: LocalPoint[][] });

/** Features in local metres, in painting order (`order`, then `id`). */
export type WalkArea = {
  origin: { lng: number; lat: number };
  features: WalkAreaFeature[];
};

export type WalkAreaLoad = {
  area: WalkArea;
  /** The accepted features as GeoJSON, for drawing them. */
  geojson: WalkAreaGeoJson;
  /** The box around the accepted features, in degrees. */
  bounds: { west: number; south: number; east: number; north: number };
  /** Features left out, by name, with the reason. */
  skipped: { name: string; reason: string }[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isArray = (value: unknown): value is readonly unknown[] =>
  Array.isArray(value);

const isPosition = (value: unknown): value is Position =>
  isArray(value) &&
  value.length >= 2 &&
  value.every((n) => typeof n === "number");

const parseRing = (value: unknown, label: string): Position[] => {
  if (!isArray(value) || value.length < 4 || !value.every(isPosition)) {
    throw new Error(`${label}: a ring needs at least 4 positions`);
  }
  const first = value[0];
  const last = value[value.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    throw new Error(`${label}: ring is not closed`);
  }
  return [...value];
};

const ringArea = (ring: readonly Position[]) => {
  let sum = 0;
  for (let i = 0; i + 1 < ring.length; i++) {
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[i + 1];
    sum += x0 * y1 - x1 * y0;
  }
  return sum / 2;
};

/** WGS84 arc length of one degree at `lat`, along the meridian and the parallel. */
export const metresPerDegree = (lat: number) => {
  const phi = (lat * Math.PI) / 180;
  return {
    lat: 111132.954 - 559.822 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi),
    lng:
      111412.84 * Math.cos(phi) -
      93.5 * Math.cos(3 * phi) +
      0.118 * Math.cos(5 * phi),
  };
};

/** Converts between the area's local metres and GeoJSON positions. */
export const localFrame = (origin: WalkArea["origin"]) => {
  const scale = metresPerDegree(origin.lat);
  return {
    origin,
    toPosition: (p: LocalPoint): Position => [
      origin.lng + p.east / scale.lng,
      origin.lat + p.north / scale.lat,
    ],
    toLocal: ([lng, lat]: Position): LocalPoint => ({
      east: (lng - origin.lng) * scale.lng,
      north: (lat - origin.lat) * scale.lat,
    }),
  };
};

export type LocalFrame = ReturnType<typeof localFrame>;

type Accepted = Feature<Point | Polygon, Required<WalkAreaProperties>> & {
  id: string;
};

const parseFeature = (
  raw: unknown,
  index: number,
): Accepted | { skipped: WalkAreaLoad["skipped"][number] } => {
  const label = `feature ${index}`;
  if (!isRecord(raw) || raw.type !== "Feature") {
    throw new Error(`${label}: not a Feature`);
  }
  const { id, properties, geometry } = raw;
  if (typeof id !== "string") {
    throw new Error(`${label}: id is not a string`);
  }
  if (!isRecord(properties) || typeof properties.name !== "string") {
    throw new Error(`${label} (${id}): properties.name is not a string`);
  }
  const { name } = properties;
  const blocked = properties.blocked ?? false;
  const order = properties.order ?? 0;
  if (typeof blocked !== "boolean") {
    throw new Error(`${name}: blocked is not a boolean`);
  }
  if (typeof order !== "number") {
    throw new Error(`${name}: order is not a number`);
  }
  const accept = (parsed: Point | Polygon): Accepted => ({
    type: "Feature",
    id,
    properties: { name, blocked, order },
    geometry: parsed,
  });
  if (!isRecord(geometry)) {
    throw new Error(`${name}: no geometry`);
  }
  if (geometry.type === "Point") {
    if (!isPosition(geometry.coordinates)) {
      throw new Error(`${name}: point has no position`);
    }
    return accept({ type: "Point", coordinates: geometry.coordinates });
  }
  if (geometry.type === "Polygon") {
    if (!isArray(geometry.coordinates) || geometry.coordinates.length === 0) {
      throw new Error(`${name}: polygon has no ring`);
    }
    const rings = geometry.coordinates.map((ring) => parseRing(ring, name));
    if (ringArea(rings[0]) === 0) {
      return { skipped: { name, reason: "zero-area polygon" } };
    }
    return accept({ type: "Polygon", coordinates: rings });
  }
  return { skipped: { name, reason: `${String(geometry.type)} geometry` } };
};

const byPaintingOrder = (a: Accepted, b: Accepted) =>
  a.properties.order - b.properties.order ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Reads what the CMS public API returns for the `walk-area` model (one item
 * per Feature, properties by field key, `id` = item id). Throws on a
 * malformed collection; leaves out, by name, geometries it does not draw.
 * Local metres are measured from `origin`, by default the centre of the
 * collection's bounds.
 */
export const loadWalkArea = (
  input: unknown,
  origin?: WalkArea["origin"],
): WalkAreaLoad => {
  if (
    !isRecord(input) ||
    input.type !== "FeatureCollection" ||
    !isArray(input.features)
  ) {
    throw new Error("not a GeoJSON FeatureCollection");
  }
  const accepted: Accepted[] = [];
  const skipped: WalkAreaLoad["skipped"] = [];
  input.features.forEach((raw, index) => {
    const parsed = parseFeature(raw, index);
    if ("skipped" in parsed) skipped.push(parsed.skipped);
    else accepted.push(parsed);
  });
  if (accepted.length === 0) {
    const why = skipped.map((s) => `${s.name}: ${s.reason}`).join(", ");
    throw new Error(
      `no Point or Polygon feature${why ? ` (skipped ${why})` : ""}`,
    );
  }

  const positions = accepted.flatMap(({ geometry }) =>
    geometry.type === "Point"
      ? [geometry.coordinates]
      : geometry.coordinates.flat(),
  );
  const bounds = {
    west: Infinity,
    south: Infinity,
    east: -Infinity,
    north: -Infinity,
  };
  for (const [lng, lat] of positions) {
    bounds.west = Math.min(bounds.west, lng);
    bounds.south = Math.min(bounds.south, lat);
    bounds.east = Math.max(bounds.east, lng);
    bounds.north = Math.max(bounds.north, lat);
  }
  origin ??= {
    lng: (bounds.west + bounds.east) / 2,
    lat: (bounds.south + bounds.north) / 2,
  };
  const { toLocal } = localFrame(origin);

  accepted.sort(byPaintingOrder);
  const features = accepted.map(({ id, properties, geometry }) =>
    geometry.type === "Point"
      ? {
          id,
          ...properties,
          kind: "point" as const,
          position: toLocal(geometry.coordinates),
        }
      : {
          id,
          ...properties,
          kind: "polygon" as const,
          rings: geometry.coordinates.map((ring) => ring.map(toLocal)),
        },
  );
  return {
    area: { origin, features },
    geojson: { type: "FeatureCollection", features: accepted },
    bounds,
    skipped,
  };
};
