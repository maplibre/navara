import { describe, expect, it } from "vitest";

import { headingWithoutSpecies, speciesOfHeading } from "./treeSpecies";

describe("tree species in headings", () => {
  it("reads the species from whole turns", () => {
    expect(speciesOfHeading(147.25)).toBe(0);
    expect(speciesOfHeading(147.25 + 360 * 2)).toBe(2);
    expect(speciesOfHeading(359.99 + 360 * 7)).toBe(7);
  });

  it("leaves the heading as the tree had it", () => {
    expect(headingWithoutSpecies(147.25 + 360 * 2)).toBeCloseTo(147.25, 3);
    expect(headingWithoutSpecies(12.5)).toBe(12.5);
  });
});
