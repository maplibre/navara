import type { Source } from "@navaramap/three";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { StyleLayer } from "../engine/types";

import { toScatterLayerDescription } from "./scatter";

// Keep three.js out of the test: the adapter only builds a Color.
vi.mock("@navaramap/three", () => ({
  Color: class Color {
    r = 0;
    g = 0;
    b = 0;
    setRGB(r: number, g: number, b: number) {
      [this.r, this.g, this.b] = [r, g, b];
      return this;
    }
  },
}));

const source = {} as Source;

const wood = (metadata?: Record<string, unknown>): StyleLayer => ({
  id: "wood",
  type: "fill",
  source: "openmaptiles",
  "source-layer": "landcover",
  filter: ["==", ["get", "class"], "wood"],
  paint: { "fill-color": "#9c9" },
  ...(metadata && { metadata }),
});

describe("toScatterLayerDescription", () => {
  afterEach(() => vi.restoreAllMocks());

  it("adds nothing to a layer without navara:trees", () => {
    expect(toScatterLayerDescription(source, wood(), "vector")).toBeUndefined();
    expect(
      toScatterLayerDescription(source, wood({ "other:key": 1 }), "vector"),
    ).toBeUndefined();
  });

  it("reads the trees material over the fill's source layer", () => {
    const desc = toScatterLayerDescription(
      source,
      wood({
        "navara:trees": {
          url: "tree.glb",
          density: 400,
          size: 15,
          castShadow: true,
          color: "#ffcc00",
        },
      }),
      "vector",
    );
    expect(desc).toMatchObject({
      type: "vector",
      source,
      sourceLayers: ["landcover"],
      trees: {
        url: "tree.glb",
        // A fill layer draws polygons only: no instances at points or lines.
        geometryTypes: ["polygon"],
        density: 400,
        size: 15,
        castShadow: true,
      },
    });
    const color = (desc as { trees: { color?: object } }).trees.color;
    expect(color).toMatchObject({ r: 1, g: 0.8, b: 0 });
  });

  it("reads a weighted list of models instead of one url", () => {
    const models = [{ url: "oak.glb", weight: 3 }, { url: "birch.glb" }];
    const desc = toScatterLayerDescription(
      source,
      wood({ "navara:trees": { models, density: 200 } }),
      "vector",
    );
    expect(desc).toMatchObject({ trees: { models, density: 200 } });
  });

  it("reads models chosen by a feature property, with their own sizes", () => {
    const models = [
      { url: "oak.glb", values: ["broadleaved", "mixed"], size: 20 },
      { url: "fir.glb", values: ["needleleaved", "mixed"], sizeVariation: 0.1 },
    ];
    const desc = toScatterLayerDescription(
      source,
      wood({ "navara:trees": { models, modelProperty: "leaf_type" } }),
      "vector",
    );
    expect(desc).toMatchObject({
      trees: { models, modelProperty: "leaf_type" },
    });
  });

  it("reads a quality level and drops an unknown one, with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      toScatterLayerDescription(
        source,
        wood({ "navara:trees": { url: "tree.glb", quality: "medium" } }),
        "vector",
      ),
    ).toMatchObject({ trees: { url: "tree.glb", quality: "medium" } });
    expect(warn).not.toHaveBeenCalled();
    const desc = toScatterLayerDescription(
      source,
      wood({ "navara:trees": { url: "tree.glb", quality: "best" } }),
      "vector",
    );
    expect(desc && "quality" in (desc as { trees: object }).trees).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("skips models that are not a list of { url, weight? }", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      toScatterLayerDescription(
        source,
        wood({ "navara:trees": { models: [{ weight: 1 }] } }),
        "vector",
      ),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("skips what it cannot use, with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const trees = { url: "tree.glb" };
    // Not a fill or line layer, not a vector tile source, no url.
    const circle = { ...wood({ "navara:trees": trees }), type: "circle" };
    expect(
      toScatterLayerDescription(source, circle as StyleLayer, "vector"),
    ).toBeUndefined();
    expect(
      toScatterLayerDescription(
        source,
        wood({ "navara:trees": trees }),
        "geojson",
      ),
    ).toBeUndefined();
    expect(
      toScatterLayerDescription(source, wood({ "navara:trees": {} }), "vector"),
    ).toBeUndefined();
    // A field of the wrong type or name is dropped, the rest kept.
    const desc = toScatterLayerDescription(
      source,
      wood({ "navara:trees": { url: "tree.glb", density: "dense", leafs: 3 } }),
      "vector",
    );
    expect(desc).toMatchObject({ trees: { url: "tree.glb" } });
    expect(desc && "density" in (desc as { trees: object }).trees).toBe(false);
    expect(warn).toHaveBeenCalledTimes(5);
  });

  it("reads navara:scatter into a scatter layer, beside the trees", () => {
    const layer = wood({
      "navara:trees": { url: "tree.glb" },
      "navara:scatter": { url: "rock.glb", density: 20, impostor: false },
    });
    expect(
      toScatterLayerDescription(source, layer, "vector", "scatter"),
    ).toMatchObject({
      sourceLayers: ["landcover"],
      scatter: { url: "rock.glb", density: 20, impostor: false },
    });
    expect(
      toScatterLayerDescription(source, layer, "vector", "trees"),
    ).toMatchObject({ trees: { url: "tree.glb" } });
  });

  it("reads rows along a line layer, leaving its polygons empty", () => {
    const street = {
      id: "street",
      type: "line",
      source: "openmaptiles",
      "source-layer": "transportation",
      metadata: {
        "navara:scatter": {
          url: "lamp.glb",
          spacing: 25,
          offsets: [-6, 6],
          heading: 90,
        },
      },
    } as StyleLayer;
    expect(
      toScatterLayerDescription(source, street, "vector", "scatter"),
    ).toMatchObject({
      sourceLayers: ["transportation"],
      scatter: {
        url: "lamp.glb",
        geometryTypes: ["line"],
        spacing: 25,
        offsets: [-6, 6],
        heading: 90,
      },
    });
  });
});
