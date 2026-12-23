import * as fc from "fast-check";
import proj4 from "proj4";
import { describe, expect, it } from "vitest";

import {
  geodeticHeight,
  hitEllipsoid,
  toEcef,
  WGS84,
  type Vec3,
} from "./ellipsoid.js";

// standard: WGS84 geodetic <-> geocentric (ECEF) conversion. Cross-checked
// against proj4 (EPSG:4326 + height <-> EPSG:4978 geocentric).
// ref: https://proj.org/en/stable/operations/conversions/geocent.html
proj4.defs("EPSG:4978", "+proj=geocent +datum=WGS84 +units=m +no_defs");
const geocent = proj4("EPSG:4326", "EPSG:4978");
const refEcef = (lng: number, lat: number, h: number) =>
  geocent.forward([lng, lat, h]) as Vec3;
const refHeight = (p: Vec3) => geocent.inverse([...p])[2];

const lng = fc.double({ min: -180, max: 180, noNaN: true });
const lat = fc.oneof(
  fc.double({ min: -90, max: 90, noNaN: true }),
  fc.constantFrom(-90, 90, 0),
);
// Ocean floor (-11 km) to far beyond geostationary orbit (100,000 km).
const height = fc.double({ min: -11_000, max: 1e8, noNaN: true });
const dir = fc
  .tuple(
    fc.double({ min: -1, max: 1, noNaN: true }),
    fc.double({ min: -1, max: 1, noNaN: true }),
    fc.double({ min: -1, max: 1, noNaN: true }),
  )
  .filter((d) => Math.hypot(...d) > 1e-3);

const norm = (v: Vec3) => Math.hypot(...v);
const dot = (u: Vec3, v: Vec3) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
const sub = (u: Vec3, v: Vec3) => u.map((x, i) => x - v[i]) as Vec3;
// A few ulps of the coordinate magnitude.
const tol = (r: number) => 1e-9 + 2e-15 * r;
const runs = { numRuns: 2000 };
/** Their cases take seconds; the default 5 s fails them on a loaded machine. */
const SLOW = { timeout: 30_000 };

describe("ellipsoid against proj4", () => {
  it("toEcef matches the geocentric conversion", async () => {
    await fc.assert(
      fc.property(lng, lat, height, (x, y, h) => {
        const e = toEcef(x, y, h);
        const r = refEcef(x, y, h);
        expect(norm(sub(e, r))).toBeLessThanOrEqual(tol(norm(r)));
      }),
      runs,
    );
  });

  it("geodeticHeight matches the inverse conversion", async () => {
    await fc.assert(
      fc.property(lng, lat, height, (x, y, h) => {
        const p = refEcef(x, y, h);
        expect(Math.abs(geodeticHeight(p) - refHeight(p))).toBeLessThanOrEqual(
          tol(norm(p)),
        );
      }),
      runs,
    );
    for (const p of [
      [0, 0, WGS84.b],
      [0, 0, -WGS84.b - 100],
    ] as Vec3[]) {
      expect(geodeticHeight(p)).toBeCloseTo(refHeight(p), 6);
    }
  });

  it(
    "hitEllipsoid lands on the surface before the target it aims at",
    SLOW,
    async () => {
      await fc.assert(
        fc.property(lng, lat, height, lng, lat, (x, y, h, tx, ty) => {
          fc.pre(h > 1);
          const o = refEcef(x, y, h);
          const target = refEcef(tx, ty, 0);
          const d = sub(target, o);
          const t = hitEllipsoid(o, d.map((v) => v / norm(d)) as Vec3) ?? NaN;
          // Not past the target; grazing rays make t ill-conditioned.
          expect(t).toBeLessThanOrEqual(norm(d) + 1e-9 * norm(o));
          const hit = o.map((v, i) => v + (t * d[i]) / norm(d)) as Vec3;
          expect(Math.abs(refHeight(hit))).toBeLessThanOrEqual(1e-14 * norm(o));
        }),
        runs,
      );
    },
  );

  it("hitEllipsoid misses rays leaving the tangent plane", SLOW, async () => {
    await fc.assert(
      fc.property(lng, lat, height, dir, (x, y, h, d) => {
        fc.pre(h > 1);
        // The ellipsoid lies behind the tangent plane at the foot point,
        // whose normal is the geodetic one.
        const l = (x * Math.PI) / 180;
        const p = (y * Math.PI) / 180;
        const n: Vec3 = [
          Math.cos(p) * Math.cos(l),
          Math.cos(p) * Math.sin(l),
          Math.sin(p),
        ];
        const away = dot(d, n) >= 0 ? d : (d.map((v) => -v) as Vec3);
        expect(hitEllipsoid(refEcef(x, y, h), away)).toBeNull();
      }),
      runs,
    );
  });

  it("hitEllipsoid misses lines outside the bounding sphere", async () => {
    // Above 30 km every point is farther than `a` from the center.
    const high = fc.double({ min: 30_000, max: 1e8, noNaN: true });
    const along = fc.double({ min: -1e8, max: 1e8, noNaN: true });
    await fc.assert(
      fc.property(lng, lat, high, dir, along, (x, y, h, d, k) => {
        // `c` is the line's closest point to the center.
        const c = refEcef(x, y, h);
        const cross: Vec3 = [
          c[1] * d[2] - c[2] * d[1],
          c[2] * d[0] - c[0] * d[2],
          c[0] * d[1] - c[1] * d[0],
        ];
        fc.pre(norm(cross) > 1e-6 * norm(c));
        const u = cross.map((v) => v / norm(cross)) as Vec3;
        const o = c.map((v, i) => v - k * u[i]) as Vec3;
        expect(hitEllipsoid(o, u)).toBeNull();
      }),
      runs,
    );
  });
});
