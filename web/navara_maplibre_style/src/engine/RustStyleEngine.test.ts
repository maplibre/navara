import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

import { initSync } from "@navaramap/engine";
import { describe, it, expect, beforeAll } from "vitest";

import { RustStyleEngine } from "./RustStyleEngine";

describe("RustStyleEngine", () => {
  const engine = new RustStyleEngine();

  // Initialize WASM before running tests
  beforeAll(() => {
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const wasmPath = join(
      currentDir,
      "../../../wasm/navara_engine/navara_wasm_bg.wasm",
    );
    const wasmBuffer = readFileSync(wasmPath);
    initSync({ module: wasmBuffer });
  });

  describe("createFilter", () => {
    it("should create filter that returns true for all features when no filter", () => {
      // Empty array means no filter (all features pass)
      const filter = engine.createFilter([], "fill", "Polygon");

      expect(filter({ properties: { type: "park" } })).toBe(true);
      expect(filter({ properties: { type: "water" } })).toBe(true);
    });

    it("should create filter for basic expression", () => {
      const filter = engine.createFilter(
        ["==", ["get", "type"], "park"],
        "fill",
        "Polygon",
      );

      expect(filter({ properties: { type: "park" } })).toBe(true);
      expect(filter({ properties: { type: "water" } })).toBe(false);
    });

    it("should compile a filter mixing legacy and expression syntax", () => {
      // validateAndMigrateStyle only warns about this (render test
      // filter/mixed-legacy-expression), so the engine must still accept it.
      // The legacy clause ["==", "position", "left"] compares two literals, so
      // only the expression clause can match.
      const filter = engine.createFilter(
        [
          "any",
          ["==", ["get", "position"], "left"],
          ["==", "position", "left"],
        ],
        "circle",
        "Point",
      );

      expect(filter({ properties: { position: "left" } })).toBe(true);
      expect(filter({ properties: { position: "right" } })).toBe(false);
    });
  });

  describe("createValueFn", () => {
    it("should optimize constant number values", () => {
      const spec = { type: "number" as const, default: 0 };
      const valueFn = engine.createValueFn(42, spec, "Polygon");

      expect(valueFn({ properties: {} })).toBe(42);
    });

    it("should optimize constant boolean values", () => {
      const spec = { type: "boolean" as const, default: false };
      const valueFn = engine.createValueFn(true, spec, "Polygon");

      expect(valueFn({ properties: {} })).toBe(true);
    });

    it("should optimize constant string values (non-color)", () => {
      const spec = { type: "string" as const, default: "" };
      const valueFn = engine.createValueFn("test-value", spec, "Polygon");

      expect(valueFn({ properties: {} })).toBe("test-value");
    });

    it("should handle literal array values", () => {
      const spec = { type: "array" as const, default: [] };
      const valueFn = engine.createValueFn([1, 2, 3], spec, "Polygon");

      expect(valueFn({ properties: {} })).toEqual([1, 2, 3]);
    });

    it("should treat font arrays as literals", () => {
      const spec = { type: "array" as const, default: [] };
      const valueFn = engine.createValueFn(
        ["/fonts/lineseedjp/LINESeedJP-Bold.ttf"],
        spec,
        "Point",
      );

      expect(valueFn({ properties: {} })).toEqual([
        "/fonts/lineseedjp/LINESeedJP-Bold.ttf",
      ]);
    });

    it("should create function for basic expression", () => {
      const spec = { type: "string" as const, default: "" };
      const valueFn = engine.createValueFn(["get", "name"], spec, "Polygon");

      expect(valueFn({ properties: { name: "test" } })).toBe("test");
      expect(valueFn({ properties: {} })).toBe("");
    });

    it("should evaluate a padding expression to its CSS-ordered values", () => {
      const spec = { type: "padding" as const, default: [2] };
      const valueFn = engine.createValueFn(["get", "pad"], spec, "Point");

      expect(valueFn({ properties: { pad: [1, 4] } })).toEqual([1, 4]);
    });

    it("should throw error for invalid expression", () => {
      const spec = { type: "color" as const, default: "#000000" };

      expect(() => {
        engine.createValueFn(["invalid-op", "test"], spec, "Polygon");
      }).toThrow();
    });
  });

  describe("global state", () => {
    const stateEngine = new RustStyleEngine();
    stateEngine.setGlobalState({ size: 4, kinds: ["park", "forest"] });
    const radiusSpec = { type: "number" as const };

    it("reads the global state in a value function", () => {
      const radius = stateEngine.createValueFn<number>(
        ["*", 2, ["global-state", "size"]],
        radiusSpec,
      );
      expect(radius({ properties: {} })).toBe(8);
    });

    it("reads the global state in a filter", () => {
      const filter = stateEngine.createFilter(
        ["in", ["get", "kind"], ["global-state", "kinds"]],
        "circle",
        "Point",
      );
      expect(filter({ properties: { kind: "forest" } })).toBe(true);
      expect(filter({ properties: { kind: "water" } })).toBe(false);
    });

    it("compiles expressions that do not read the state beside ones that do", () => {
      const radius = stateEngine.createValueFn<number>(
        ["+", ["get", "n"], 1],
        radiusSpec,
      );
      expect(radius({ properties: { n: 2 } })).toBe(3);

      const filter = stateEngine.createFilter(
        [
          "all",
          ["==", ["get", "kind"], "park"],
          ["in", "park", ["global-state", "kinds"]],
        ],
        "circle",
        "Point",
      );
      expect(filter({ properties: { kind: "park" } })).toBe(true);
      const plainFilter = stateEngine.createFilter(
        ["==", ["get", "kind"], "park"],
        "circle",
        "Point",
      );
      expect(plainFilter({ properties: { kind: "park" } })).toBe(true);
    });

    it("copies the global state it is given", () => {
      const state = { size: 4 };
      const copyingEngine = new RustStyleEngine();
      copyingEngine.setGlobalState(state);
      state.size = 10;
      const radius = copyingEngine.createValueFn<number>(
        ["global-state", "size"],
        radiusSpec,
      );
      expect(radius({ properties: {} })).toBe(4);
    });

    it("reads an undeclared key as null", () => {
      const radius = stateEngine.createValueFn<number>(
        ["coalesce", ["global-state", "missing"], 3],
        radiusSpec,
      );
      expect(radius({ properties: {} })).toBe(3);
    });
  });

  describe("getPaintSpec", () => {
    it("should return spec for valid property", () => {
      const spec = engine.getPaintSpec("fill", "fill-color");

      expect(spec).toBeDefined();
      expect(spec?.type).toBe("color");
    });

    it("should return undefined for unknown property", () => {
      const spec = engine.getPaintSpec("fill", "unknown-property");

      expect(spec).toBeUndefined();
    });
  });

  describe("getLayoutSpec", () => {
    it("should return spec for valid property", () => {
      const spec = engine.getLayoutSpec("symbol", "text-field");

      expect(spec).toBeDefined();
      expect(spec?.type).toBe("formatted");
    });

    it("should return undefined for unknown property", () => {
      const spec = engine.getLayoutSpec("symbol", "unknown-property");

      expect(spec).toBeUndefined();
    });
  });
});
