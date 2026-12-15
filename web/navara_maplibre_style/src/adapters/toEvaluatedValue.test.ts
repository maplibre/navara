import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

import { initSync } from "@navaramap/engine";
import { beforeAll, describe, it, expect, vi } from "vitest";

import { JsStyleEngine } from "../engine/JsStyleEngine";
import { RustStyleEngine } from "../engine/RustStyleEngine";
import type { StyleEngine } from "../engine/StyleEngine";
import type { StyleLayer } from "../engine/types";

import {
  createLayoutEvaluators,
  createPaintEvaluators,
  toEvaluatedValue,
  toNavaraColor,
} from "./toEvaluatedValue";

// Type for the mock Color class with exposed r, g, b properties
type MockColor = {
  r: number;
  g: number;
  b: number;
  setRGB(r: number, g: number, b: number): MockColor;
  setStyle(style: string): MockColor;
};

// Mock @navaramap/three to avoid importing Three.js in tests
vi.mock("@navaramap/three", () => ({
  Color: class Color implements MockColor {
    r = 0;
    g = 0;
    b = 0;

    setRGB(r: number, g: number, b: number) {
      // Set RGB values directly (0-1 range)
      this.r = r;
      this.g = g;
      this.b = b;
      return this;
    }

    setStyle(style: string) {
      // Simple color parser for testing fallback defaults
      if (style.startsWith("#")) {
        const hex = style.slice(1);
        this.r = parseInt(hex.slice(0, 2), 16) / 255;
        this.g = parseInt(hex.slice(2, 4), 16) / 255;
        this.b = parseInt(hex.slice(4, 6), 16) / 255;
      } else if (style.startsWith("rgb")) {
        const match = style.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
        if (match) {
          this.r = parseInt(match[1]) / 255;
          this.g = parseInt(match[2]) / 255;
          this.b = parseInt(match[3]) / 255;
        }
      }
      return this;
    }
  },
}));

describe("zoom-only evaluator caching", () => {
  const countingEngine = () => {
    const engine = new JsStyleEngine();
    let calls = 0;
    const createValueFn = engine.createValueFn.bind(engine);
    engine.createValueFn = ((...args: Parameters<typeof createValueFn>) => {
      const fn = createValueFn(...args);
      return (ctx: Parameters<typeof fn>[0]) => {
        calls++;
        return fn(ctx);
      };
    }) as typeof engine.createValueFn;
    return { engine, calls: () => calls };
  };

  it("evaluates a zoom-only paint expression once per zoom", () => {
    const { engine, calls } = countingEngine();
    const width = createPaintEvaluators(
      {
        id: "lines",
        type: "line",
        source: "test",
        paint: {
          "line-width": ["interpolate", ["linear"], ["zoom"], 2, 1, 6, 3],
        },
      } as StyleLayer,
      engine,
      "LineString",
    )["line-width"];

    for (let i = 0; i < 100; i++) {
      expect(width({ properties: { id: i }, zoom: 4 })).toBe(2);
    }
    expect(calls()).toBe(1);

    expect(width({ properties: {}, zoom: 6 })).toBe(3);
    expect(calls()).toBe(2);
  });

  it("evaluates data-driven expressions for every feature", () => {
    const { engine, calls } = countingEngine();
    const size = createLayoutEvaluators(
      {
        id: "labels",
        type: "symbol",
        source: "test",
        layout: { "text-size": ["get", "size"] },
      } as StyleLayer,
      engine,
      "Point",
    )["text-size"];

    expect(size({ properties: { size: 10 }, zoom: 4 })).toBe(10);
    expect(size({ properties: { size: 20 }, zoom: 4 })).toBe(20);
    expect(calls()).toBe(2);
  });
});

describe("createPaintEvaluators", () => {
  const engine = new JsStyleEngine();

  it("should return empty object when no paint properties", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "fill",
      source: "test",
    };

    const evaluators = createPaintEvaluators(layer, engine, "Polygon");

    expect(evaluators).toEqual({});
  });

  it("leaves line-gradient to the layer: it has no per-feature value", () => {
    const layer = {
      id: "test",
      type: "line",
      source: "test",
      paint: {
        "line-color": "#ff0000",
        "line-gradient": [
          "interpolate",
          ["linear"],
          ["line-progress"],
          0,
          "red",
          1,
          "blue",
        ],
      },
    } as StyleLayer;

    const evaluators = createPaintEvaluators(layer, engine, "LineString");

    expect(Object.keys(evaluators)).toEqual(["line-color"]);
  });

  it("leaves heatmap-color to the layer: it is a ramp over the density", () => {
    const layer = {
      id: "test",
      type: "heatmap",
      source: "test",
      paint: {
        "heatmap-weight": ["get", "w"],
        "heatmap-color": [
          "interpolate",
          ["linear"],
          ["heatmap-density"],
          0,
          "rgba(0, 0, 0, 0)",
          1,
          "red",
        ],
      },
    } as StyleLayer;

    const evaluators = createPaintEvaluators(layer, engine, "Point");

    expect(Object.keys(evaluators)).toEqual(["heatmap-weight"]);
  });

  it("should create evaluators for fill paint properties", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "fill",
      source: "test",
      paint: {
        "fill-color": "#ff0000",
        "fill-opacity": 0.5,
      },
    };

    const evaluators = createPaintEvaluators(layer, engine, "Polygon");

    expect(evaluators["fill-color"]).toBeDefined();
    expect(evaluators["fill-opacity"]).toBeDefined();

    // Test evaluation - MapLibre returns Color object
    const color = evaluators["fill-color"]({ properties: {} }) as {
      r: number;
      g: number;
      b: number;
    };
    expect(color.r).toBeCloseTo(1, 2);
    expect(color.g).toBeCloseTo(0, 2);
    expect(color.b).toBeCloseTo(0, 2);

    const opacity = evaluators["fill-opacity"]({ properties: {} });
    expect(opacity).toBe(0.5);
  });

  it("should create evaluators with expressions", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "fill",
      source: "test",
      paint: {
        "fill-color": ["get", "color"],
      },
    };

    const evaluators = createPaintEvaluators(layer, engine, "Polygon");

    const colorEvaluator = evaluators["fill-color"];
    const color = colorEvaluator({ properties: { color: "#00ff00" } }) as {
      r: number;
      g: number;
      b: number;
    };
    expect(color.r).toBeCloseTo(0, 2);
    expect(color.g).toBeCloseTo(1, 2);
    expect(color.b).toBeCloseTo(0, 2);
  });

  it("should use default value when property value is undefined", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "fill",
      source: "test",
      paint: {
        "fill-color": undefined,
      },
    };

    const evaluators = createPaintEvaluators(layer, engine, "Polygon");

    expect(evaluators["fill-color"]).toBeDefined();
    // Default fill-color is black
    const color = evaluators["fill-color"]({ properties: {} }) as {
      r: number;
      g: number;
      b: number;
    };
    expect(color.r).toBeCloseTo(0, 2);
    expect(color.g).toBeCloseTo(0, 2);
    expect(color.b).toBeCloseTo(0, 2);
  });

  // standard: MapLibre Style Spec root transition (`*-transition` of a transitionable property)
  // ref: https://maplibre.org/maplibre-style-spec/transition/
  it("takes a property's -transition as its timing, not as a paint property", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const layer = {
      id: "test",
      type: "fill",
      source: "test",
      paint: {
        "fill-color": "#ff0000",
        "fill-color-transition": { duration: 500 },
      },
    } as StyleLayer;

    const evaluators = createPaintEvaluators(layer, engine, "Polygon");

    expect(Object.keys(evaluators)).toEqual(["fill-color"]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("toEvaluatedValue", () => {
  it("should convert fill-color Color object to Navara color", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "fill",
      source: "test",
    };

    // MapLibre always returns Color objects from expression evaluation
    const paintValues = {
      "fill-color": { r: 1, g: 0, b: 0, a: 1 },
    };

    const result = toEvaluatedValue(layer, paintValues);

    expect(result.color).toBeDefined();
    expect(result.show).toBe(true);
  });

  it("leaves the material's default color to apply when fill-color is unset, and overrides it when set", () => {
    const engine = new JsStyleEngine();
    const evaluate = (paint?: Record<string, unknown>) => {
      const layer = {
        id: "test",
        type: "fill",
        source: "test",
        ...(paint && { paint }),
      } as StyleLayer;
      const paintValues = Object.fromEntries(
        Object.entries(createPaintEvaluators(layer, engine, "Polygon")).map(
          ([key, fn]) => [key, fn({ properties: {}, zoom: 0 })],
        ),
      );
      return toEvaluatedValue(layer, paintValues);
    };

    // `toLayerDescription` puts the spec's black on the material; an unset
    // color must not set one per feature, or it would hide that default.
    expect(evaluate().color).toBeUndefined();

    const color = evaluate({ "fill-color": "#ff0000" }).color as unknown as {
      r: number;
      g: number;
      b: number;
    };
    expect(color.r).toBeCloseTo(1);
    expect(color.g).toBeCloseTo(0);
    expect(color.b).toBeCloseTo(0);
  });

  it("should handle undefined color values", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "fill",
      source: "test",
    };

    const paintValues = {
      "fill-color": undefined,
    };

    const result = toEvaluatedValue(layer, paintValues);

    expect(result.color).toBeUndefined();
    expect(result.show).toBe(true);
  });

  it("should handle CSS string fallback defaults", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "fill",
      source: "test",
    };

    // spec.default often returns CSS strings like "#000000"
    const paintValues = {
      "fill-color": "#ff0000",
    };

    const result = toEvaluatedValue(layer, paintValues);

    expect(result.color).toBeDefined();
    expect(result.show).toBe(true);
  });

  it("should handle invalid Color objects gracefully", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "fill",
      source: "test",
    };

    // Invalid Color object with missing numeric fields
    const paintValues = {
      "fill-color": { r: 1, g: "invalid", b: 0 },
    };

    const result = toEvaluatedValue(layer, paintValues);

    // Should not crash, but color will be undefined
    expect(result.color).toBeUndefined();
    expect(result.show).toBe(true);
  });

  it("should map fill-opacity to result opacity", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "fill",
      source: "test",
    };

    const paintValues = {
      "fill-color": { r: 1, g: 0, b: 0, a: 1 },
      "fill-opacity": 0.5,
    };

    const result = toEvaluatedValue(layer, paintValues);

    expect(result.opacity).toBeCloseTo(0.5, 2);
  });

  it("should use color alpha when no paint opacity specified", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "fill",
      source: "test",
    };

    const paintValues = {
      "fill-color": { r: 1, g: 0, b: 0, a: 0.7 },
    };

    const result = toEvaluatedValue(layer, paintValues);

    expect(result.opacity).toBeCloseTo(0.7, 2);
  });

  it("should multiply color alpha with paint opacity", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "fill",
      source: "test",
    };

    const paintValues = {
      "fill-color": { r: 1, g: 0, b: 0, a: 0.8 },
      "fill-opacity": 0.5,
    };

    const result = toEvaluatedValue(layer, paintValues);

    expect(result.opacity).toBeCloseTo(0.4, 2); // 0.8 * 0.5
  });

  it("should handle line-opacity for line layers", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "line",
      source: "test",
    };

    const paintValues = {
      "line-color": { r: 0, g: 0, b: 1, a: 0.6 },
      "line-opacity": 0.5,
    };

    const result = toEvaluatedValue(layer, paintValues);

    expect(result.opacity).toBeCloseTo(0.3, 2); // 0.6 * 0.5
  });

  it("should handle circle-opacity for circle layers", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "circle",
      source: "test",
    };

    const paintValues = {
      "circle-color": { r: 0, g: 1, b: 0, a: 1 },
      "circle-opacity": 0.75,
    };

    const result = toEvaluatedValue(layer, paintValues);

    expect(result.opacity).toBeCloseTo(0.75, 2);
  });

  it("converts circle-radius to a point size twice as large", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "circle",
      source: "test",
    };

    const result = toEvaluatedValue(layer, { "circle-radius": 8 });

    expect(result.size).toBe(16);
  });

  it("takes heatmap-radius and heatmap-weight as the kernel radius and weight", () => {
    const layer: StyleLayer = { id: "test", type: "heatmap", source: "test" };

    const result = toEvaluatedValue(layer, {
      "heatmap-radius": 12,
      "heatmap-weight": 0.25,
      "heatmap-intensity": 3,
    });

    expect(result).toEqual({ radius: 12, weight: 0.25, show: true });
  });

  it("should default to alpha 1.0 for CSS color strings", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "fill",
      source: "test",
    };

    const paintValues = {
      "fill-color": "#ff0000",
    };

    const result = toEvaluatedValue(layer, paintValues);

    expect(result.opacity).toBeCloseTo(1.0, 2);
  });

  describe("symbol layer geometryType requirement", () => {
    it("should warn and skip processing when geometryType is undefined", () => {
      const consoleWarnSpy = vi
        .spyOn(console, "warn")
        .mockImplementation(() => {});

      const layer: StyleLayer = {
        id: "test",
        type: "symbol",
        source: "test",
      };

      const paintValues = {
        "icon-color": { r: 1, g: 0, b: 0, a: 1 },
        "text-color": { r: 0, g: 0, b: 1, a: 1 },
      };

      const layoutValues = {
        "icon-image": "/icons/marker.svg",
        "text-field": "Label",
      };

      // geometryType is undefined - should warn and skip
      const warnedLayers = new Set<string>();
      const result = toEvaluatedValue(
        layer,
        paintValues,
        layoutValues,
        undefined,
        warnedLayers,
      );

      // Should have logged a warning (once per layer)
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Symbol layer "test": missing meshGeomType'),
      );

      // Should not process any symbol properties
      expect(result.image).toBeUndefined();
      expect(result.text).toBeUndefined();
      expect(result.size).toBeUndefined();

      // But should still set show flag
      expect(result.show).toBe(true);

      consoleWarnSpy.mockRestore();
    });

    it("should only process icon when geometryType is billboard", () => {
      const layer: StyleLayer = {
        id: "test",
        type: "symbol",
        source: "test",
      };

      const paintValues = {
        "icon-color": { r: 1, g: 0, b: 0, a: 1 },
        "text-color": { r: 0, g: 0, b: 1, a: 1 },
      };

      const layoutValues = {
        "icon-image": "/icons/marker.svg",
        "text-field": "Label",
      };

      // geometryType is explicitly "billboard"
      const result = toEvaluatedValue(
        layer,
        paintValues,
        layoutValues,
        "billboard",
      );

      // Only icon should be processed
      expect(result.image).toBe("/icons/marker.svg");
      expect(result.text).toBeUndefined();
    });

    it("should only process text when geometryType is text", () => {
      const layer: StyleLayer = {
        id: "test",
        type: "symbol",
        source: "test",
      };

      const paintValues = {
        "icon-color": { r: 1, g: 0, b: 0, a: 1 },
        "text-color": { r: 0, g: 0, b: 1, a: 1 },
      };

      const layoutValues = {
        "icon-image": "/icons/marker.svg",
        "text-field": "Label",
      };

      // geometryType is explicitly "text"
      const result = toEvaluatedValue(layer, paintValues, layoutValues, "text");

      // Only text should be processed
      expect(result.text).toBe("Label");
      expect(result.image).toBeUndefined();
    });

    it("should map icon-rotate and symbol-sort-key for billboards", () => {
      const layer: StyleLayer = { id: "test", type: "symbol", source: "test" };

      const result = toEvaluatedValue(
        layer,
        {},
        { "icon-image": "marker", "icon-rotate": 45, "symbol-sort-key": 3 },
        "billboard",
      );

      expect(result.rotation).toBe(45);
      // Lower sort keys are placed first, so they get higher priority.
      expect(result.declutterPriority).toBe(-3);
    });

    it("should name a sprite icon with a sprite, or an image URL without one", () => {
      const layer: StyleLayer = { id: "test", type: "symbol", source: "test" };
      const evaluate = (sprite?: string) =>
        toEvaluatedValue(
          layer,
          {},
          { "icon-image": "marker", "icon-size": 1.5, "icon-offset": [2, 0] },
          "billboard",
          undefined,
          sprite,
        );

      // The engine looks the name up and divides its size by the sheet's
      // pixel ratio, so `size` is `icon-size` either way.
      const fromSprite = evaluate("https://example.com/sprite");
      expect(fromSprite).toMatchObject({ icon: "marker", size: 1.5 });
      expect(fromSprite.image).toBeUndefined();
      // `icon-offset` is in pixels scaled by `icon-size`.
      expect(fromSprite.offset).toEqual({ x: 3, y: 0 });

      const fromUrl = evaluate();
      expect(fromUrl).toMatchObject({ image: "marker", size: 1.5 });
      expect(fromUrl.icon).toBeUndefined();
    });

    it("should take icon opacity from icon-opacity alone, not icon-color's alpha", () => {
      const layer: StyleLayer = { id: "test", type: "symbol", source: "test" };
      const evaluate = (paintValues: Record<string, unknown>) =>
        toEvaluatedValue(
          layer,
          paintValues,
          { "icon-image": "marker", "icon-size": 1 },
          "billboard",
        );

      const translucent = evaluate({
        "icon-color": { r: 1, g: 0, b: 0, a: 0.3 },
        "icon-opacity": 0.5,
      });
      expect(translucent.color).toMatchObject({ r: 1, g: 0, b: 0 });
      // The alpha would also fade plain icons and the SDF halo.
      expect(translucent.opacity).toBe(0.5);

      const colorOnly = evaluate({ "icon-color": { r: 1, g: 0, b: 0, a: 0 } });
      expect(colorOnly).not.toHaveProperty("opacity");
    });

    it("should map icon-halo-* to the billboard outline in pixels", () => {
      const layer: StyleLayer = { id: "test", type: "symbol", source: "test" };
      const evaluate = (paintValues: Record<string, unknown>) =>
        toEvaluatedValue(
          layer,
          paintValues,
          { "icon-image": "marker", "icon-size": 2 },
          "billboard",
        );

      const halo = evaluate({
        "icon-halo-color": { r: 1, g: 1, b: 1, a: 0.5 },
        "icon-halo-width": 3,
        "icon-halo-blur": 1,
      });
      expect(halo.outlineColor).toMatchObject({ r: 1, g: 1, b: 1 });
      expect(halo).toMatchObject({
        outlineOpacity: 0.5,
        // Screen pixels, not scaled by icon-size.
        outlineWidth: 3,
        outlineBlur: 1,
      });

      // An unset halo color is transparent, MapLibre's default.
      expect(evaluate({ "icon-halo-width": 2 })).toMatchObject({
        outlineOpacity: 0,
        outlineWidth: 2,
        outlineBlur: 0,
      });
      expect(evaluate({ "icon-halo-width": -1 }).outlineWidth).toBe(0);

      // No icon-halo-* leaves the material's halo alone.
      expect(evaluate({})).not.toHaveProperty("outlineWidth");
    });

    it("should keep the icon halo blur at width 0 only when the width reads feature data", () => {
      const evaluate = (haloWidth: unknown) =>
        toEvaluatedValue(
          {
            id: "test",
            type: "symbol",
            source: "test",
            paint: { "icon-halo-width": haloWidth },
          } as StyleLayer,
          { "icon-halo-width": 0, "icon-halo-blur": 2 },
          { "icon-image": "marker", "icon-size": 1 },
          "billboard",
        );

      // MapLibre skips the halo, blur included, for a constant width of 0.
      expect(evaluate(0)).toMatchObject({ outlineWidth: 0, outlineBlur: 0 });
      expect(evaluate(["get", "w"])).toMatchObject({
        outlineWidth: 0,
        outlineBlur: 2,
      });
    });

    it("should map text-rotate, text-transform and symbol-sort-key for text", () => {
      const layer: StyleLayer = { id: "test", type: "symbol", source: "test" };

      const upper = toEvaluatedValue(
        layer,
        {},
        {
          "text-field": "Main Street",
          "text-rotate": -30,
          "text-transform": "uppercase",
          "symbol-sort-key": -2,
        },
        "text",
      );
      expect(upper.text).toBe("MAIN STREET");
      expect(upper.rotation).toBe(-30);
      expect(upper.declutterPriority).toBe(2);

      const lower = toEvaluatedValue(
        layer,
        {},
        { "text-field": "Main Street", "text-transform": "lowercase" },
        "text",
      );
      expect(lower.text).toBe("main street");
      expect(lower).not.toHaveProperty("declutterPriority");
    });

    it("should warn and skip when geometryType is invalid (not billboard or text)", () => {
      const consoleWarnSpy = vi
        .spyOn(console, "warn")
        .mockImplementation(() => {});

      const layer: StyleLayer = {
        id: "test",
        type: "symbol",
        source: "test",
      };

      const paintValues = {
        "icon-color": { r: 1, g: 0, b: 0, a: 1 },
        "text-color": { r: 0, g: 0, b: 1, a: 1 },
      };

      const layoutValues = {
        "icon-image": "/icons/marker.svg",
        "text-field": "Label",
      };

      // meshGeomType is "point" (wiring mistake - should be "billboard" or "text")
      const warnedLayers = new Set<string>();
      const result = toEvaluatedValue(
        layer,
        paintValues,
        layoutValues,
        "point" as any,
        warnedLayers,
      );

      // Should warn about invalid meshGeomType
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('invalid meshGeomType "point"'),
      );
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Expected "billboard" or "text"'),
      );

      // Should not process any symbol properties
      expect(result.image).toBeUndefined();
      expect(result.text).toBeUndefined();
      expect(result.size).toBeUndefined();

      // But should still set show flag
      expect(result.show).toBe(true);

      consoleWarnSpy.mockRestore();
    });
  });

  describe("fill-extrusion layer conversion", () => {
    const layer: StyleLayer = {
      id: "test",
      type: "fill-extrusion",
      source: "test",
    };

    // Per-feature values are absolute: the bottom cap at `height`, the top
    // cap at `extrudedHeight`.
    it.each([
      { base: 0, top: 50, height: 0, extrudedHeight: 50 },
      { base: 20, top: 80, height: 20, extrudedHeight: 80 },
      // MapLibre clamps both caps to ground level.
      { base: -30, top: 40, height: 0, extrudedHeight: 40 },
      { base: 10, top: -5, height: 10, extrudedHeight: 0 },
      // Kept as given when the top is below the base, as in MapLibre.
      { base: 100, top: 50, height: 100, extrudedHeight: 50 },
    ])(
      "should place base=$base, height=$top at $height..$extrudedHeight",
      ({ base, top, height, extrudedHeight }) => {
        const result = toEvaluatedValue(layer, {
          "fill-extrusion-base": base,
          "fill-extrusion-height": top,
        });

        expect(result.height).toBe(height);
        expect(result.extrudedHeight).toBe(extrudedHeight);
      },
    );

    it("should set both caps to 0 when values are missing", () => {
      const result = toEvaluatedValue(layer, {});

      expect(result.height).toBe(0);
      expect(result.extrudedHeight).toBe(0);
    });
  });
});

// standard: MapLibre Style Spec line-blur
// ref: https://maplibre.org/maplibre-style-spec/layers/#line-blur
describe("line-blur", () => {
  const engine = new JsStyleEngine();
  const blurAt = (
    lineBlur: unknown,
    properties: Record<string, unknown>,
    zoom: number,
  ) => {
    const layer = {
      id: "lines",
      type: "line",
      source: "test",
      paint: { "line-blur": lineBlur },
    } as StyleLayer;
    const evaluators = createPaintEvaluators(layer, engine, "LineString");
    const paintValues = {
      "line-blur": evaluators["line-blur"]({ properties, zoom }),
    };
    return toEvaluatedValue(layer, paintValues).blur;
  };

  it("maps a constant to the line's blur, in pixels", () => {
    expect(blurAt(4, {}, 10)).toBe(4);
  });

  // The material's blur, 0 under the plugin, draws an unwritten feature.
  it("leaves blur unset for a 0 that does not change with zoom", () => {
    expect(blurAt(0, {}, 10)).toBeUndefined();
    expect(blurAt(["get", "glow"], { glow: 0 }, 10)).toBeUndefined();
  });

  // A feature keeps the last blur written for it.
  it("writes a 0 that a zoom expression reaches", () => {
    const expr = ["step", ["zoom"], 0, 12, 5];
    expect(blurAt(expr, {}, 10)).toBe(0);
    expect(blurAt(expr, {}, 13)).toBe(5);
  });

  it("writes a 0 that a global-state expression reaches", () => {
    expect(blurAt(["case", ["global-state", "glow"], 5, 0], {}, 10)).toBe(0);
  });

  it("follows a zoom expression", () => {
    const expr = ["interpolate", ["linear"], ["zoom"], 10, 0, 14, 8];
    expect(blurAt(expr, {}, 10)).toBe(0);
    expect(blurAt(expr, {}, 12)).toBe(4);
    expect(blurAt(expr, {}, 14)).toBe(8);
  });

  it("follows a data-driven expression per feature", () => {
    const expr = ["get", "glow"];
    expect(blurAt(expr, { glow: 2 }, 10)).toBe(2);
    expect(blurAt(expr, { glow: 6 }, 10)).toBe(6);
  });

  it("leaves blur unset when the style does not set line-blur", () => {
    const layer = { id: "lines", type: "line", source: "test" } as StyleLayer;
    expect(toEvaluatedValue(layer, { "line-width": 3 }).blur).toBeUndefined();
  });
});

// standard: MapLibre Style Spec line-cap
// ref: https://maplibre.org/maplibre-style-spec/layers/#line-cap
describe.each([
  ["JsStyleEngine", () => new JsStyleEngine()],
  // The engine the plugin uses.
  ["RustStyleEngine", () => new RustStyleEngine()],
] as const)("line-cap with %s", (_name, createEngine) => {
  let engine: StyleEngine;
  beforeAll(() => {
    initSync({
      module: readFileSync(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "../../../wasm/navara_engine/navara_wasm_bg.wasm",
        ),
      ),
    });
    engine = createEngine();
  });
  const line = (lineCap: unknown): StyleLayer =>
    ({
      id: "lines",
      type: "line",
      source: "test",
      layout: lineCap === undefined ? undefined : { "line-cap": lineCap },
    }) as StyleLayer;
  const capAt = (
    lineCap: unknown,
    properties: Record<string, unknown>,
    zoom: number,
  ) => {
    const layer = line(lineCap);
    const evaluators = createLayoutEvaluators(layer, engine, "LineString");
    const layoutValues = Object.fromEntries(
      Object.entries(evaluators).map(([key, evalFn]) => [
        key,
        evalFn({ properties, zoom }),
      ]),
    );
    return toEvaluatedValue(layer, {}, layoutValues).cap;
  };

  // The layer's material carries a constant line-cap (toLayerDescription).
  it("evaluates no line-cap per feature when it is constant or unset", () => {
    expect(createLayoutEvaluators(line("round"), engine, "LineString")).toEqual(
      {},
    );
    expect(
      createLayoutEvaluators(line(undefined), engine, "LineString"),
    ).toEqual({});
  });

  it("follows a data-driven expression per feature", () => {
    const expr = ["get", "cap"];
    expect(capAt(expr, { cap: "round" }, 10)).toBe("round");
    expect(capAt(expr, { cap: "square" }, 10)).toBe("square");
  });

  // The material's cap, butt under the plugin, draws an unwritten feature.
  it("leaves cap unset for a butt that does not change with zoom", () => {
    expect(capAt(["get", "cap"], { cap: "butt" }, 10)).toBeUndefined();
    expect(capAt(["get", "cap"], {}, 10)).toBeUndefined();
  });

  // A feature keeps the last cap written for it.
  it("writes a butt that a zoom expression reaches", () => {
    const expr = ["step", ["zoom"], "butt", 12, "round"];
    expect(capAt(expr, {}, 10)).toBe("butt");
    expect(capAt(expr, {}, 13)).toBe("round");
  });

  it("writes a butt that a global-state expression reaches", () => {
    const expr = ["case", ["global-state", "rounded"], "round", "butt"];
    expect(capAt(expr, {}, 10)).toBe("butt");
  });

  // MapLibre falls back to the spec default for a value that is not a cap.
  it("takes a value that is not a cap as butt", () => {
    const expr = ["step", ["zoom"], ["get", "cap"], 12, "round"];
    expect(capAt(expr, { cap: "bogus" }, 10)).toBe("butt");
    expect(capAt(expr, { cap: 3 }, 10)).toBe("butt");
    expect(capAt(["get", "cap"], { cap: "bogus" }, 10)).toBeUndefined();
  });
});

describe("toNavaraColor", () => {
  it("should parse CSS color strings with MapLibre Color.parse", () => {
    const result = toNavaraColor("#ff0000");

    expect(result).toBeDefined();
    expect((result?.color as unknown as MockColor).r).toBe(1);
    expect((result?.color as unknown as MockColor).g).toBe(0);
    expect((result?.color as unknown as MockColor).b).toBe(0);
    expect(result?.alpha).toBe(1.0);
  });

  it("should extract alpha from rgba() strings", () => {
    const result = toNavaraColor("rgba(255, 0, 0, 0.5)");

    expect(result).toBeDefined();
    expect(result?.alpha).toBe(0.5);
  });

  it("should extract alpha from #RRGGBBAA strings", () => {
    const result = toNavaraColor("#ff0000cc");

    expect(result).toBeDefined();
    expect(result?.alpha).toBeCloseTo(0.8, 1);
  });

  it("should handle MapLibreColor objects", () => {
    const maplibreColor = { r: 1, g: 0, b: 0, a: 0.7 };
    const result = toNavaraColor(maplibreColor);

    expect(result).toBeDefined();
    expect((result?.color as unknown as MockColor).r).toBe(1);
    expect((result?.color as unknown as MockColor).g).toBe(0);
    expect((result?.color as unknown as MockColor).b).toBe(0);
    expect(result?.alpha).toBe(0.7);
  });

  it("should return undefined for invalid color strings", () => {
    const result = toNavaraColor("invalid-color");

    expect(result).toBeUndefined();
  });
});

describe("text-letter-spacing", () => {
  const engine = new JsStyleEngine();
  const symbol = (layout: StyleLayer["layout"]): StyleLayer =>
    ({ id: "test", type: "symbol", source: "test", layout }) as StyleLayer;

  it("defaults to the spec value 0 when omitted", () => {
    const evaluators = createLayoutEvaluators(symbol({}), engine, "Point");
    expect(
      evaluators["text-letter-spacing"]({ properties: {}, zoom: 10 }),
    ).toBe(0);
  });

  it("evaluates zoom and data-driven expressions", () => {
    const byZoom = createLayoutEvaluators(
      symbol({
        "text-letter-spacing": [
          "interpolate",
          ["linear"],
          ["zoom"],
          10,
          0,
          14,
          0.4,
        ],
      }),
      engine,
      "Point",
    )["text-letter-spacing"];
    expect(byZoom({ properties: {}, zoom: 12 })).toBeCloseTo(0.2);

    const byData = createLayoutEvaluators(
      symbol({ "text-letter-spacing": ["get", "tracking"] }),
      engine,
      "Point",
    )["text-letter-spacing"];
    expect(byData({ properties: { tracking: 0.3 }, zoom: 10 })).toBe(0.3);
  });

  it("maps to letterSpacing on text features", () => {
    const result = toEvaluatedValue(
      symbol({}),
      {},
      { "text-field": "Label", "text-letter-spacing": 0.25 },
      "text",
    );
    expect(result.letterSpacing).toBe(0.25);
  });

  it("is not applied to icons", () => {
    const result = toEvaluatedValue(
      symbol({}),
      {},
      { "icon-image": "/icons/marker.svg", "text-letter-spacing": 0.25 },
      "billboard",
    );
    expect(result.letterSpacing).toBeUndefined();
  });
});

describe("text-halo-*", () => {
  const symbol = (paint: Record<string, unknown>): StyleLayer =>
    ({ id: "test", type: "symbol", source: "test", paint }) as StyleLayer;
  /** `paint` holds constants, so it is also the layer's style paint unless
   *  `stylePaint` gives the expressions it evaluated from. */
  const text = (
    paint: Record<string, unknown>,
    size = 16,
    stylePaint: Record<string, unknown> = paint,
  ) =>
    toEvaluatedValue(
      symbol(stylePaint),
      paint,
      { "text-field": "Label", "text-size": size },
      "text",
    );

  it("leaves the outline alone when the layer sets no halo", () => {
    const result = text({});
    expect(result.outlineWidth).toBeUndefined();
    expect(result.outlineOpacity).toBeUndefined();
  });

  it("converts pixels of the label's text size to 1/64 em", () => {
    const result = text(
      { "text-halo-color": "#ff0000", "text-halo-width": 2 },
      16,
    );
    expect(result.outlineColor).toMatchObject({ r: 1, g: 0, b: 0 });
    expect(result.outlineOpacity).toBe(1);
    expect(result.outlineWidth).toBeCloseTo(8);
    expect(text({ "text-halo-width": 2 }, 32).outlineWidth).toBeCloseTo(4);
  });

  it("spreads the blur over MapLibre's whole fade", () => {
    expect(
      text({ "text-halo-width": 1, "text-halo-blur": 1 }, 16).outlineBlur,
    ).toBeCloseTo((1 / 16) * 64 * 2.38);
  });

  it("drops the blur when the width is 0 for every feature", () => {
    expect(text({ "text-halo-blur": 1 }).outlineBlur).toBe(0);
    expect(
      text({ "text-halo-width": 0, "text-halo-blur": 1 }).outlineBlur,
    ).toBe(0);
  });

  it("keeps the blur when a data-driven width is 0", () => {
    const paint = { "text-halo-width": 0, "text-halo-blur": 1 };
    expect(
      text(paint, 16, { ...paint, "text-halo-width": ["get", "halo"] })
        .outlineBlur,
    ).toBeCloseTo((1 / 16) * 64 * 2.38);
  });

  it("takes opacity from the color's alpha, transparent when unset", () => {
    expect(
      text({ "text-halo-color": "rgba(0, 0, 0, 0.5)", "text-halo-width": 1 })
        .outlineOpacity,
    ).toBeCloseTo(0.5);
    expect(text({ "text-halo-width": 1 }).outlineOpacity).toBe(0);
  });

  it("is not applied to icons", () => {
    const result = toEvaluatedValue(
      symbol({}),
      { "text-halo-width": 2 },
      { "icon-image": "/icons/marker.svg" },
      "billboard",
    );
    expect(result.outlineWidth).toBeUndefined();
  });
});

describe("text-rotate and icon-rotate", () => {
  const engine = new JsStyleEngine();
  const symbol = (layout: StyleLayer["layout"]): StyleLayer =>
    ({ id: "test", type: "symbol", source: "test", layout }) as StyleLayer;

  it("defaults to the spec value 0 when omitted", () => {
    const evaluators = createLayoutEvaluators(symbol({}), engine, "Point");
    for (const key of ["text-rotate", "icon-rotate"]) {
      expect(evaluators[key]({ properties: {}, zoom: 10 })).toBe(0);
    }
  });

  it("evaluates data-driven rotation", () => {
    const byData = createLayoutEvaluators(
      symbol({ "text-rotate": ["get", "heading"] }),
      engine,
      "Point",
    )["text-rotate"];
    expect(byData({ properties: { heading: 30 }, zoom: 10 })).toBe(30);
  });

  it("maps each to its own mesh's rotation", () => {
    const layout = {
      "text-field": "Label",
      "icon-image": "/icons/marker.svg",
      "text-rotate": 15,
      "icon-rotate": 40,
    };
    expect(toEvaluatedValue(symbol({}), {}, layout, "text").rotation).toBe(15);
    expect(toEvaluatedValue(symbol({}), {}, layout, "billboard").rotation).toBe(
      40,
    );
  });
});

describe("anchor, offset and justify", () => {
  const engine = new JsStyleEngine();
  const symbol = (layout: StyleLayer["layout"]): StyleLayer =>
    ({ id: "test", type: "symbol", source: "test", layout }) as StyleLayer;

  it("evaluates spec defaults when omitted", () => {
    const evaluators = createLayoutEvaluators(symbol({}), engine, "Point");
    const ctx = { properties: {}, zoom: 10 };
    expect(evaluators["text-anchor"](ctx)).toBe("center");
    expect(evaluators["icon-anchor"](ctx)).toBe("center");
    expect(evaluators["text-justify"](ctx)).toBe("center");
    expect(evaluators["text-offset"](ctx)).toEqual([0, 0]);
    expect(evaluators["icon-offset"](ctx)).toEqual([0, 0]);
  });

  it("evaluates a data-driven anchor per feature", () => {
    const anchor = createLayoutEvaluators(
      symbol({ "text-anchor": ["get", "side"] }),
      engine,
      "Point",
    )["text-anchor"];
    expect(anchor({ properties: { side: "left" }, zoom: 10 })).toBe("left");
  });

  it("maps text placement in ems", () => {
    const result = toEvaluatedValue(
      symbol({}),
      {},
      {
        "text-field": "Label",
        "text-anchor": "top",
        "text-offset": [0, 1.5],
        "text-justify": "auto",
      },
      "text",
    );
    expect(result.anchor).toBe("top");
    expect(result.offset).toEqual({ x: 0, y: 1.5 });
    expect(result.textAlign).toBe("auto");
  });

  it("scales the icon offset by icon-size into pixels", () => {
    const result = toEvaluatedValue(
      symbol({}),
      {},
      {
        "icon-image": "/icons/marker.svg",
        "icon-anchor": "bottom",
        "icon-offset": [2, -3],
        "icon-size": 2,
      },
      "billboard",
    );
    expect(result.anchor).toBe("bottom");
    expect(result.offset).toEqual({ x: 4, y: -6 });
  });

  it("maps variable anchors only when the style sets them", () => {
    const layout = {
      "text-field": "Label",
      "text-variable-anchor": ["left", "right"],
      "text-radial-offset": ["get", "r"],
    };
    const evaluators = createLayoutEvaluators(symbol(layout), engine, "Point");
    const ctx = { properties: { r: 2 }, zoom: 10 };
    const values = Object.fromEntries(
      Object.entries(evaluators).map(([key, fn]) => [key, fn(ctx)]),
    );
    const result = toEvaluatedValue(symbol(layout), {}, values, "text");
    expect(result.variableAnchors).toEqual([
      { anchor: "left", offset: { x: 2, y: 0 } },
      { anchor: "right", offset: { x: -2, y: 0 } },
    ]);

    const plain = createLayoutEvaluators(symbol({}), engine, "Point");
    expect(plain["text-variable-anchor"]).toBeUndefined();
    expect(plain["text-radial-offset"]).toBeUndefined();
  });

  it("moves a fixed anchor by a radial offset", () => {
    const result = toEvaluatedValue(
      symbol({}),
      {},
      { "text-field": "Label", "text-anchor": "left", "text-radial-offset": 1 },
      "text",
    );
    expect(result.offset).toEqual({ x: 1, y: 0 });
    expect(result).not.toHaveProperty("variableAnchors");
  });

  it("drops values outside the spec's enums", () => {
    const result = toEvaluatedValue(
      symbol({}),
      {},
      { "text-field": "Label", "text-anchor": "middle", "text-justify": "x" },
      "text",
    );
    expect(result).not.toHaveProperty("anchor");
    expect(result).not.toHaveProperty("textAlign");
  });
});
