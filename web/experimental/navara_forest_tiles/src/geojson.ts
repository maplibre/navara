import type { TreeInput } from "./tileset";

export type GeoJsonTreeOptions = {
  /** Property holding the tree's species key. */
  species?: string;
  /** Species of trees without that property. Default `"default"`. */
  defaultSpecies?: string;
  /** Property holding the tree's height in meters. */
  size?: string;
  /** Property holding the tree's heading in degrees clockwise from north. */
  rotation?: string;
};

type Geometry = { type: string; coordinates?: unknown };
type Feature = {
  geometry: Geometry | null;
  properties: Record<string, unknown> | null;
};

const numberOf = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/**
 * Trees from the `Point` and `MultiPoint` features of a GeoJSON feature
 * collection: `[lng, lat, height?]`, the height ellipsoidal in meters and 0
 * when absent. Other geometries are counted as skipped.
 */
export function treesFromGeoJson(
  geojson: { features: readonly Feature[] },
  options: GeoJsonTreeOptions = {},
): { trees: TreeInput[]; skipped: number } {
  const trees: TreeInput[] = [];
  let skipped = 0;
  for (const feature of geojson.features) {
    const geometry = feature.geometry;
    const points =
      geometry?.type === "Point"
        ? [geometry.coordinates]
        : geometry?.type === "MultiPoint"
          ? (geometry.coordinates as unknown[])
          : undefined;
    if (!points) {
      skipped++;
      continue;
    }
    const properties = feature.properties ?? {};
    const species = options.species ? properties[options.species] : undefined;
    const size = options.size ? numberOf(properties[options.size]) : undefined;
    const heading = options.rotation
      ? numberOf(properties[options.rotation])
      : undefined;
    for (const point of points as number[][]) {
      trees.push({
        lng: point[0],
        lat: point[1],
        height: point[2] ?? 0,
        species:
          species === undefined || species === null
            ? (options.defaultSpecies ?? "default")
            : String(species),
        ...(size !== undefined && size > 0 && { size }),
        ...(heading !== undefined && { yaw: (-heading * Math.PI) / 180 }),
        properties,
      });
    }
  }
  return { trees, skipped };
}
