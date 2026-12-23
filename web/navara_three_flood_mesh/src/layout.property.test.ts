import * as fc from "fast-check";
import { DataUtils } from "three";
import { describe, expect, it } from "vitest";

import { HALF_FLOAT_MAX, halfFloatScale } from "./layout";

describe("a property's values stored as half floats with its scale", () => {
  /** A value stored above its minimum, divided by the scale, reads back within a half-float step. */
  it("read back within half-float precision over ranges far wider than half floats hold", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1e12, noNaN: true }),
        fc.array(fc.double({ min: 0, max: 1, noNaN: true }), {
          minLength: 1,
          maxLength: 20,
        }),
        (span, fractions) => {
          const scale = halfFloatScale(span);
          for (const f of [0, 1, ...fractions]) {
            const above = f * span;
            const stored = above / scale;
            // Never clamped.
            expect(stored).toBeLessThanOrEqual(HALF_FLOAT_MAX);
            const back =
              DataUtils.fromHalfFloat(DataUtils.toHalfFloat(stored)) * scale;
            // A half-float step (three's conversion truncates), or the
            // smallest subnormal's.
            expect(Math.abs(back - above)).toBeLessThanOrEqual(
              above * 2 ** -10 + 2 ** -24 * scale,
            );
          }
        },
      ),
      { seed: 7, numRuns: 500 },
    );
  });
});
