export type Vec3 = [number, number, number];

/** WGS84 semi-major axis, flattening, semi-minor axis, first eccentricity². */
export const WGS84 = (() => {
  const a = 6378137;
  const f = 1 / 298.257223563;
  return { a, f, b: a * (1 - f), e2: f * (2 - f) };
})();

/** Geodetic (degrees, meters above the ellipsoid) to ECEF meters. */
export function toEcef(lng: number, lat: number, height: number): Vec3 {
  const { a, e2 } = WGS84;
  const l = (lng * Math.PI) / 180;
  const p = (lat * Math.PI) / 180;
  const N = a / Math.sqrt(1 - e2 * Math.sin(p) ** 2);
  return [
    (N + height) * Math.cos(p) * Math.cos(l),
    (N + height) * Math.cos(p) * Math.sin(l),
    (N * (1 - e2) + height) * Math.sin(p),
  ];
}

/** Height above the WGS84 ellipsoid of an ECEF point (fixed-point iteration). */
export function geodeticHeight([x, y, z]: Vec3): number {
  const { a, e2 } = WGS84;
  const p = Math.hypot(x, y);
  let lat = Math.atan2(z, p * (1 - e2));
  let h = 0;
  for (let i = 0; i < 8; i++) {
    const N = a / Math.sqrt(1 - e2 * Math.sin(lat) ** 2);
    // Stable on the polar axis, where p / cos(lat) - N is 0 / 0.
    h = p * Math.cos(lat) + z * Math.sin(lat) - (a * a) / N;
    lat = Math.atan2(z, p * (1 - (e2 * N) / (N + h)));
  }
  return h;
}

/**
 * Nearest positive `t` where the ray `origin + t * dir` meets the WGS84
 * ellipsoid, or `null`. `dir` need not be normalized; `t` is in its units.
 */
export function hitEllipsoid(origin: Vec3, dir: Vec3): number | null {
  const { a, b } = WGS84;
  const s = [1 / a, 1 / a, 1 / b];
  const c = origin.map((v, i) => v * s[i]);
  const e = dir.map((v, i) => v * s[i]);
  const qa = e[0] ** 2 + e[1] ** 2 + e[2] ** 2;
  const qb = 2 * (c[0] * e[0] + c[1] * e[1] + c[2] * e[2]);
  const qc = c[0] ** 2 + c[1] ** 2 + c[2] ** 2 - 1;
  const disc = qb * qb - 4 * qa * qc;
  if (disc < 0) return null;
  const t = (-qb - Math.sqrt(disc)) / (2 * qa);
  return t > 0 ? t : null;
}

export type PickError = {
  /** Camera-to-pick distance, meters. */
  dist: number;
  /** Geodetic height of the pick. */
  h: number;
  /**
   * `dist` minus the distance to the ellipsoid along the same ray: the
   * depth error where the surface is the bare ellipsoid, else `null`.
   */
  err: number | null;
};

/** Error of a depth pick on the camera ray through it (ECEF meters). */
export function pickAlongRayError(camera: Vec3, pick: Vec3): PickError {
  const d = pick.map((x, i) => x - camera[i]) as Vec3;
  const dist = Math.hypot(...d);
  const t = hitEllipsoid(camera, d.map((x) => x / dist) as Vec3);
  return { dist, h: geodeticHeight(pick), err: t === null ? null : dist - t };
}
