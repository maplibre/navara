import { describe, expect, it } from "vitest";

import { headingWithoutModel, modelOfHeading } from "./scatterHeading";

describe("scatter models in headings", () => {
  it("reads the model from whole turns", () => {
    expect(modelOfHeading(147.25)).toBe(0);
    expect(modelOfHeading(147.25 + 360 * 2)).toBe(2);
    expect(modelOfHeading(359.99 + 360 * 7)).toBe(7);
  });

  it("leaves the heading as the instance had it", () => {
    expect(headingWithoutModel(147.25 + 360 * 2)).toBeCloseTo(147.25, 3);
    expect(headingWithoutModel(12.5)).toBe(12.5);
  });
});
