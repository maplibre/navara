/**
 * Builds the GeoJSON used by the `examples/evaluator/animation` example from the
 * NYC Open Data "Building Footprints" dataset: the buildings of Manhattan
 * south of Central Park whose construction year is known, each reduced to its
 * footprint, the year it was built (`year`) and its roof height in meters
 * (`height`).
 *
 * Usage:
 *   pnpm tsx scripts/build-manhattan-buildings.ts <output.geojson>
 */
import { writeFileSync } from "node:fs";

const ENDPOINT = "https://data.cityofnewyork.us/resource/5zhs-2jue.geojson";
// North, west, south, east. A building identification number in the
// 1,000,000s is in Manhattan.
const WHERE =
  "within_box(the_geom, 40.768, -74.03, 40.698, -73.96) AND bin >= 1000000 AND bin < 2000000";
const PAGE_SIZE = 5000;
const METERS_PER_FOOT = 0.3048;

type Position = [number, number];
type Ring = Position[];

type SourceFeature = {
  geometry: { type: "MultiPolygon"; coordinates: Ring[][] } | null;
  properties: { construction_year?: string; height_roof?: string };
};

type Feature = {
  type: "Feature";
  properties: { year: number; height: number };
  geometry:
    | { type: "Polygon"; coordinates: Ring[] }
    | { type: "MultiPolygon"; coordinates: Ring[][] };
};

const [output] = process.argv.slice(2);
if (!output) {
  console.error("Usage: build-manhattan-buildings.ts <output.geojson>");
  process.exit(1);
}

// 6 decimals of a degree is about 0.1 m.
const round = (value: number) => Math.round(value * 1e6) / 1e6;

const fetchPage = async (offset: number): Promise<SourceFeature[]> => {
  const params = new URLSearchParams({
    $select: "the_geom,construction_year,height_roof",
    $where: WHERE,
    $order: "bin,doitt_id",
    $limit: String(PAGE_SIZE),
    $offset: String(offset),
  });
  const response = await fetch(`${ENDPOINT}?${params}`);
  if (!response.ok) {
    throw new Error(`${response.status} ${await response.text()}`);
  }
  const { features } = (await response.json()) as { features: SourceFeature[] };
  return features;
};

const features: Feature[] = [];
let skipped = 0;

for (let offset = 0; ; offset += PAGE_SIZE) {
  const page = await fetchPage(offset);
  for (const { geometry, properties } of page) {
    const feet = Number(properties.height_roof);
    const year = Number(properties.construction_year);
    if (!geometry || !(feet > 0) || !(year > 0)) {
      skipped++;
      continue;
    }

    const polygons = geometry.coordinates.map((polygon) =>
      polygon.map((ring) =>
        ring.map(([lng, lat]): Position => [round(lng), round(lat)]),
      ),
    );
    features.push({
      type: "Feature",
      properties: {
        year,
        height: Math.round(feet * METERS_PER_FOOT * 10) / 10,
      },
      geometry:
        polygons.length === 1
          ? { type: "Polygon", coordinates: polygons[0] }
          : { type: "MultiPolygon", coordinates: polygons },
    });
  }
  if (page.length < PAGE_SIZE) break;
}

writeFileSync(output, JSON.stringify({ type: "FeatureCollection", features }));
console.log(
  `${features.length} buildings written, ${skipped} skipped for lacking a footprint, a height or a year.`,
);
