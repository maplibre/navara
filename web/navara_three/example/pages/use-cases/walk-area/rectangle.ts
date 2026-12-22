import type { Feature, Polygon, Position } from "geojson";

import {
  metresPerDegree,
  type WalkAreaGeoJson,
  type WalkAreaProperties,
} from "./walkArea";

/**
 * A rectangle turned `heading` degrees clockwise from north, each edge the
 * given metres from the centre.
 */
export type Rectangle = {
  lng: number;
  lat: number;
  heading: number;
  north: number;
  south: number;
  east: number;
  west: number;
};

/** To the micro-degree, about 0.1 m. */
export const round = (degrees: number) => Math.round(degrees * 1e6) / 1e6;

/** The rectangle as a closed ring: NW, SW, SE, NE. */
export const rectangleRing = (r: Rectangle): Position[] => {
  const scale = metresPerDegree(r.lat);
  const h = (r.heading * Math.PI) / 180;
  const corner = (x: number, y: number): Position => {
    const east = x * Math.cos(h) + y * Math.sin(h);
    const north = -x * Math.sin(h) + y * Math.cos(h);
    return [round(r.lng + east / scale.lng), round(r.lat + north / scale.lat)];
  };
  const ring = [
    corner(-r.west, r.north),
    corner(-r.west, -r.south),
    corner(r.east, -r.south),
    corner(r.east, r.north),
  ];
  return [...ring, ring[0]];
};

export const polygonFeature = (
  ring: Position[],
  id: string,
  properties: WalkAreaProperties,
): Feature<Polygon, WalkAreaProperties> => ({
  type: "Feature",
  id,
  properties,
  geometry: { type: "Polygon", coordinates: [ring] },
});

/**
 * The first number after `from` whose draft id `draft-N` and polygon name
 * `polygon-N` no feature has: the name is the key the field and the crowd
 * use.
 */
export const nextDraft = (
  features: WalkAreaGeoJson["features"],
  from: number,
) => {
  let n = from;
  do n++;
  while (
    features.some(
      (f) => f.id === `draft-${n}` || f.properties.name === `polygon-${n}`,
    )
  );
  return n;
};
