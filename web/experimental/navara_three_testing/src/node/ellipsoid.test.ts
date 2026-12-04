// Faults: `pnpm mutants --ts --files web/experimental/navara_three_testing/src/node/ellipsoid.ts`
// (StrykerJS, with ellipsoid.reference.test.ts): 82 killed, 1 timed out,
// 7 survived. Equivalent: the initial latitude guess and a ninth iteration
// of geodeticHeight (the iteration converges either way), `t >= 0` and
// `disc <= 0` (a ray from or tangent to the surface). Missing assertions,
// open: a ray that misses the ellipsoid (`disc < 0` returning null, and
// pickAlongRayError's `t === null`).
import { describe, expect, it } from "vitest";

import {
  geodeticHeight,
  hitEllipsoid,
  pickAlongRayError,
  toEcef,
  type Vec3,
} from "./ellipsoid.js";

describe("ellipsoid", () => {
  it("round-trips the geodetic height", () => {
    for (const [lng, lat, h] of [
      [0, 0, 0],
      [139.76, 35.68, 3776],
      [-70, -89.9, 100000],
      [12, 60, -400],
    ]) {
      expect(geodeticHeight(toEcef(lng, lat, h))).toBeCloseTo(h, 4);
    }
  });

  it("hits the ellipsoid along the surface normal at the height", () => {
    const top = toEcef(139.76, 35.68, 1000);
    const foot = toEcef(139.76, 35.68, 0);
    const dir = foot.map((v, i) => v - top[i]) as Vec3;
    const len = Math.hypot(...dir);
    expect(hitEllipsoid(top, dir.map((v) => v / len) as Vec3)).toBeCloseTo(
      1000,
      4,
    );
    expect(hitEllipsoid(top, dir.map((v) => -v) as Vec3)).toBeNull();
  });

  it("reports the along-ray error of a depth pick", () => {
    const cam = toEcef(10, 45, 1000);
    expect(pickAlongRayError(cam, toEcef(10, 45, 0)).err).toBeCloseTo(0, 4);
    const above = pickAlongRayError(cam, toEcef(10, 45, 5));
    expect(above.err).toBeCloseTo(-5, 4);
    expect(above.h).toBeCloseTo(5, 4);
  });
});
