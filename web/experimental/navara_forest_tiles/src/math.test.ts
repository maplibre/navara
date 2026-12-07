import { describe, expect, it } from "vitest";

import {
  compose,
  decompose,
  ecef,
  enuFrame,
  invertRigid,
  multiply,
  quatMultiply,
  quatRotate,
  quatYaw,
  transformPoint,
  type Quat,
} from "./math";

const close = (a: number[], b: number[], digits = 9) =>
  a.forEach((v, i) => expect(v).toBeCloseTo(b[i], digits));

describe("math", () => {
  it("decomposes what it composes", () => {
    const q: Quat = [0.1, 0.7, -0.2, 0.67];
    const n = Math.hypot(...q);
    const unit = q.map((v) => v / n) as Quat;
    const { t, q: r, s } = decompose(compose([1, 2, 3], unit, [2, 3, 4]));
    close(t, [1, 2, 3]);
    close(s, [2, 3, 4]);
    close(r[3] < 0 ? r.map((v) => -v) : r, unit);
  });

  it("puts the ENU frame's origin on the ellipsoid, up along the normal", () => {
    const frame = enuFrame(139.75, 35.68);
    close(transformPoint(frame, [0, 0, 0]), ecef(139.75, 35.68, 0), 6);
    close(transformPoint(frame, [0, 0, 100]), ecef(139.75, 35.68, 100), 6);
  });

  it("inverts a rigid frame", () => {
    const frame = enuFrame(-70.2, -33.4);
    close(
      multiply(invertRigid(frame), frame),
      compose([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]),
      6,
    );
  });

  it("rotates by yaw counterclockwise seen from above (+Y)", () => {
    // East (+X) turns to north (-Z in glTF) after a quarter turn.
    close(quatRotate(quatYaw(Math.PI / 2), [1, 0, 0]), [0, 0, -1]);
    const both = quatMultiply(quatYaw(0.3), quatYaw(0.4));
    close(both, quatYaw(0.7));
  });
});
