import { describe, it, expect } from "vitest";

import {
  expressionReadsFeature,
  expressionUsesFeatureData,
  expressionUsesGeometryType,
  expressionUsesState,
  expressionUsesZoom,
} from "./expressionHelpers";

describe("expressionUsesFeatureData", () => {
  it("is false for constants and zoom-only expressions", () => {
    for (const expr of [
      1,
      "#ff0000",
      ["literal", [1, 2]],
      ["interpolate", ["linear"], ["zoom"], 2, 1, 6, 1.6],
      ["step", ["zoom"], "viewport", 5, "map"],
      {
        stops: [
          [2, 1],
          [6, 2],
        ],
      },
    ]) {
      expect(expressionUsesFeatureData(expr)).toBe(false);
    }
  });

  it("is true for any operator that reads the feature", () => {
    for (const expr of [
      ["get", "name"],
      ["has", "name"],
      ["properties"],
      ["feature-state", "hover"],
      ["geometry-type"],
      ["id"],
      ["global-state", "theme"],
      ["line-progress"],
    ]) {
      expect(expressionUsesFeatureData(expr)).toBe(true);
    }
  });

  it("finds feature reads nested in zoom expressions", () => {
    expect(
      expressionUsesFeatureData([
        "step",
        ["zoom"],
        ["get", "abbrev"],
        4,
        ["to-string", ["get", "name"]],
      ]),
    ).toBe(true);
  });

  it("treats legacy property and composite functions as feature data", () => {
    expect(
      expressionUsesFeatureData({
        property: "pop",
        stops: [
          [0, 1],
          [10, 2],
        ],
      }),
    ).toBe(true);
  });
});

describe("expressionUsesState", () => {
  it("finds global and feature state at any depth", () => {
    expect(expressionUsesState(["case", ["global-state", "glow"], 5, 0])).toBe(
      true,
    );
    expect(
      expressionUsesState(["+", 1, ["number", ["feature-state", "x"], 0]]),
    ).toBe(true);
  });

  it("ignores zoom, feature properties and constants", () => {
    expect(
      expressionUsesState(["interpolate", ["linear"], ["zoom"], 0, 1]),
    ).toBe(false);
    expect(expressionUsesState(["get", "glow"])).toBe(false);
    expect(expressionUsesState(0)).toBe(false);
  });
});

describe("expressionUsesGeometryType", () => {
  it("detects legacy $type and geometry-type expressions", () => {
    expect(expressionUsesGeometryType(["==", "$type", "Point"])).toBe(true);
    expect(
      expressionUsesGeometryType([
        "all",
        ["has", "name"],
        ["==", ["geometry-type"], "LineString"],
      ]),
    ).toBe(true);
  });

  it("ignores filters that only test properties", () => {
    expect(expressionUsesGeometryType(["!=", "name", "x"])).toBe(false);
    expect(expressionUsesGeometryType(undefined)).toBe(false);
  });
});

describe("expressionUsesZoom", () => {
  describe("Modern expressions", () => {
    it("should detect zoom expression", () => {
      expect(expressionUsesZoom(["zoom"])).toBe(true);
      expect(expressionUsesZoom(["+", ["zoom"], 5])).toBe(true);
    });

    it("should return false for non-zoom expression", () => {
      expect(expressionUsesZoom(["get", "name"])).toBe(false);
      expect(expressionUsesZoom("#ff0000")).toBe(false);
    });
  });

  describe("Legacy zoom functions", () => {
    it("should detect zoom function with stops", () => {
      expect(
        expressionUsesZoom({
          stops: [
            [5, 10],
            [10, 20],
          ],
        }),
      ).toBe(true);
    });
  });

  describe("Property-only functions", () => {
    it("should return false for property-only function", () => {
      const propertyFunction = {
        property: "temperature",
        stops: [
          [0, "#0000ff"],
          [100, "#ff0000"],
        ],
      };
      expect(expressionUsesZoom(propertyFunction)).toBe(false);
    });
  });

  describe("Composite functions (zoom-and-property)", () => {
    it("should detect composite with zoom in all stops", () => {
      const composite = {
        property: "temp",
        stops: [
          [{ zoom: 5, value: 0 }, "#00f"],
          [{ zoom: 10, value: 100 }, "#f00"],
        ],
      };
      expect(expressionUsesZoom(composite)).toBe(true);
    });

    it("should detect composite with zoom only in middle stop", () => {
      const composite = {
        property: "density",
        stops: [
          [0, 2],
          [{ zoom: 10, value: 50 }, 5],
          [100, 10],
        ],
      };
      expect(expressionUsesZoom(composite)).toBe(true);
    });
  });

  describe("Invalid property values", () => {
    it("should treat invalid property as zoom function", () => {
      expect(
        expressionUsesZoom({ property: undefined, stops: [[5, 10]] }),
      ).toBe(true);
      expect(expressionUsesZoom({ property: null, stops: [[5, 10]] })).toBe(
        true,
      );
      expect(expressionUsesZoom({ property: "", stops: [[5, 10]] })).toBe(true);
      expect(expressionUsesZoom({ property: 123, stops: [[5, 10]] })).toBe(
        true,
      );
    });
  });

  describe("Nested structures", () => {
    it("should detect zoom in nested objects", () => {
      const nested = {
        paint: { color: { stops: [[5, "#f00"]] } },
      };
      expect(expressionUsesZoom(nested)).toBe(true);
    });

    it("should return false for non-zoom nested structures", () => {
      const noZoom = {
        paint: {
          color: "#ff0000",
          opacity: { property: "x", stops: [[0, 0.5]] },
        },
      };
      expect(expressionUsesZoom(noZoom)).toBe(false);
    });
  });
});

describe("expressionReadsFeature", () => {
  it("is false for global state, unlike expressionUsesFeatureData", () => {
    const expr = ["coalesce", ["global-state", "fonts"], ["literal", ["A"]]];
    expect(expressionReadsFeature(expr)).toBe(false);
    expect(expressionUsesFeatureData(expr)).toBe(true);
  });

  it("is true for feature data and feature state", () => {
    expect(expressionReadsFeature(["get", "name"])).toBe(true);
    expect(expressionReadsFeature(["feature-state", "hover"])).toBe(true);
  });
});
