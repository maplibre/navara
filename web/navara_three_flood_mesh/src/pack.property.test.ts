import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { pack, planPacking, type PackingPlan } from "./pack";

/** The value stored as `code` by `plan`, as a reader decodes it; NaN for the fill value. */
const unpack = (code: number, plan: PackingPlan) =>
  code === plan.fill ? NaN : code * plan.scale + plan.offset;

describe("pack", () => {
  /**
   * Packing round-trips each value within half its precision and a missing
   * value through the fill value; read back as CF unpacks it.
   * standard: CF Conventions 1.11 §8.1 Packed Data
   * ref: https://cfconventions.org/Data/cf-conventions/cf-conventions-1.11/cf-conventions.html#packed-data
   */
  it("round-trips each value within half its precision, and NaN through the fill value", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: -1e4, max: 1e4, noNaN: true }),
        fc.integer({ min: 0, max: 70_000 }),
        fc.constantFrom(0.001, 0.01, 0.25, 1),
        fc.array(
          fc.oneof(
            fc.double({ min: 0, max: 1, noNaN: true }),
            fc.constant(NaN),
          ),
          {
            minLength: 1,
            maxLength: 20,
          },
        ),
        (min, steps, precision, fractions) => {
          const max = min + steps * precision;
          const values = fractions.map((f) =>
            Number.isNaN(f) ? NaN : min + f * (max - min),
          );
          const plan = planPacking(min, max, precision);
          const packed = pack(values, plan);
          values.forEach((v, i) => {
            const back = unpack(packed[i], plan);
            // float32 holds the value to its own precision.
            const tolerance =
              plan.dtype === "float32"
                ? Math.abs(v) * 2 ** -24 + 2 ** -149
                : precision / 2 + 1e-9 * Math.abs(v) + 1e-9;
            const right = Number.isNaN(v)
              ? Number.isNaN(back)
              : Math.abs(back - v) <= tolerance;
            expect({ value: v, back, right }).toMatchObject({ right: true });
          });
        },
      ),
      { seed: 7, numRuns: 300 },
    );
  });
});

describe("planPacking", () => {
  it("takes a byte up to 254 steps and 16 bits up to 65534, the top code being the fill value", () => {
    expect(planPacking(0, 254, 1).dtype).toBe("uint8");
    expect(planPacking(0, 255, 1).dtype).toBe("uint16");
    expect(planPacking(0, 65534, 1).dtype).toBe("uint16");
    expect(planPacking(0, 65535, 1).dtype).toBe("float32");
  });
});
