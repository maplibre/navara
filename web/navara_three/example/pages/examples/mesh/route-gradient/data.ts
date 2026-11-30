import { geodeticToVector3, type LatLngHeight } from "@navaramap/three";

/**
 * A drive through central Kyoto: south on Karasuma-dori, east on Shijo-dori,
 * then north on Kawaramachi-dori. Traced from the road centerlines of the GSI
 * vector tiles.
 */
export const route: LatLngHeight[] = [
  [135.759634, 35.00833],
  [135.75966, 35.00367],
  [135.76327, 35.00369],
  [135.76719, 35.00372],
  [135.76883, 35.00377],
  [135.76918, 35.00378],
  [135.76915, 35.006528],
  [135.76911, 35.007098],
  [135.768977, 35.008785],
  [135.76896, 35.009615],
].map(([lng, lat]) => ({ lng, lat, height: 0 }));

let segmentLengths: number[] | undefined;

/**
 * The position `meters` along the route from its start. Call it after
 * `view.init()`, which `geodeticToVector3` needs.
 */
export const pointAlong = (meters: number): LatLngHeight => {
  segmentLengths ??= route
    .slice(1)
    .map((p, i) =>
      geodeticToVector3(route[i]).distanceTo(geodeticToVector3(p)),
    );
  let rest = meters;
  let i = 0;
  while (i < segmentLengths.length - 1 && rest > segmentLengths[i]) {
    rest -= segmentLengths[i];
    i++;
  }
  const t = Math.min(Math.max(rest / segmentLengths[i], 0), 1);
  const a = route[i];
  const b = route[i + 1];
  return {
    lng: a.lng + (b.lng - a.lng) * t,
    lat: a.lat + (b.lat - a.lat) * t,
    height: 0,
  };
};
