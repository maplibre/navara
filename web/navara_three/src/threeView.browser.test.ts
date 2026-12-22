import { describe, expect, it } from "vitest";

import ThreeView from "./index";

describe("ThreeView constructor", () => {
  it("leaves the container as it was when the atmosphere date is invalid", () => {
    const container = document.createElement("div");

    expect(
      () => new ThreeView({ container, atmosphere: { date: NaN } }),
    ).toThrow(RangeError);
    expect(container.outerHTML).toBe("<div></div>");
  });
});
