import {
  createExpression,
  latest,
  type StylePropertySpecification,
} from "@maplibre/maplibre-gl-style-spec";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { StyleLayer } from "../engine/types";

import { toLineGradient } from "./lineGradient";

// Mock @navaramap/three to avoid loading navara_worker
vi.mock("@navaramap/three", () => ({
  Color: class Color {
    constructor(readonly hex: number) {}
  },
  LINE_GRADIENT_RAMP_WIDTH: 256,
}));

afterEach(() => {
  vi.restoreAllMocks();
});

const lineLayer = (gradient: unknown): StyleLayer =>
  ({
    id: "line",
    type: "line",
    source: "lines",
    paint: { "line-gradient": gradient },
  }) as StyleLayer;

const GEOJSON = { type: "geojson", lineMetrics: true };

const hexOf = (stop: { color: unknown }) =>
  (stop.color as unknown as { hex: number }).hex;

/**
 * The oracle: MapLibre's texel `i` (`renderColorRamp` and
 * `RGBAImage.setPixel`): the expression evaluated by the style spec itself at
 * `i / 255`, its premultiplied color divided by alpha into 8 bits.
 */
const mapLibreTexel = (expression: unknown, texel: number) =>
  mapLibreTexelAt(expression, texel / 255);

/** {@link mapLibreTexel} at any progress. */
const mapLibreTexelAt = (expression: unknown, progress: number) => {
  const compiled = createExpression(
    expression,
    "paint",
    (latest as unknown as Record<string, Record<string, unknown>>).paint_line[
      "line-gradient"
    ] as StylePropertySpecification,
  );
  if (compiled.result === "error") throw new Error("invalid expression");
  const color = compiled.value.evaluate(
    { zoom: 0, lineProgress: progress } as never,
    { type: "LineString", properties: {} } as never,
  ) as { r: number; g: number; b: number; a: number };
  const byte = (c: number) =>
    color.a > 0 ? Math.round((c * 255) / color.a) : 0;
  return {
    hex: (byte(color.r) << 16) | (byte(color.g) << 8) | byte(color.b),
    alpha: Math.round(color.a * 255),
  };
};

describe("toLineGradient", () => {
  // standard: MapLibre Style Spec line-gradient
  // ref: https://maplibre.org/maplibre-style-spec/layers/#line-gradient
  it.each([
    [
      "interpolate linear with a translucent stop",
      [
        "interpolate",
        ["linear"],
        ["line-progress"],
        0,
        "rgba(0, 0, 255, 0)",
        0.1,
        "royalblue",
        0.3,
        "cyan",
        1,
        "red",
      ],
    ],
    [
      "interpolate exponential",
      [
        "interpolate",
        ["exponential", 2],
        ["line-progress"],
        0,
        "red",
        1,
        "blue",
      ],
    ],
    [
      "interpolate-hcl",
      [
        "interpolate-hcl",
        ["linear"],
        ["line-progress"],
        0,
        "blue",
        1,
        "yellow",
      ],
    ],
    [
      "interpolate-lab with a translucent stop",
      [
        "interpolate-lab",
        ["linear"],
        ["line-progress"],
        0,
        "rgba(255, 0, 0, 0.5)",
        1,
        "lime",
      ],
    ],
  ])(
    "samples %s at each texel of the ramp, as MapLibre does",
    (_, expression) => {
      const stops = toLineGradient(lineLayer(expression), GEOJSON);
      expect(stops).toHaveLength(256);
      stops?.forEach((stop, texel) => {
        expect(stop.progress).toBe(texel / 255);
        const want = mapLibreTexel(expression, texel);
        expect(hexOf(stop)).toBe(want.hex);
        expect(Math.round(stop.opacity * 255)).toBe(want.alpha);
      });
    },
  );

  it("keeps the stops of a linear interpolate of opaque colors, with the ends", () => {
    const stops = toLineGradient(
      lineLayer([
        "interpolate",
        ["linear"],
        ["line-progress"],
        0.25,
        "red",
        0.5,
        "lime",
        // Past the line's end: the end takes the color there.
        2,
        "blue",
      ]),
      GEOJSON,
    );
    expect(stops?.map((s) => [s.progress, hexOf(s), s.opacity])).toEqual([
      [0, 0xff0000, 1],
      [0.25, 0xff0000, 1],
      [0.5, 0x00ff00, 1],
      [
        1,
        mapLibreTexelAt(
          [
            "interpolate",
            ["linear"],
            ["line-progress"],
            0.25,
            "red",
            0.5,
            "lime",
            2,
            "blue",
          ],
          1,
        ).hex,
        1,
      ],
    ]);
  });

  it("reads the global state", () => {
    const stops = toLineGradient(
      lineLayer([
        "interpolate",
        ["linear"],
        ["line-progress"],
        0,
        "red",
        1,
        ["global-state", "end"],
      ]),
      GEOJSON,
      { end: "blue" },
    );
    expect(stops?.map((s) => [s.progress, hexOf(s), s.opacity])).toEqual([
      [0, 0xff0000, 1],
      [1, 0x0000ff, 1],
    ]);
  });

  it("takes a step at each of its inputs, as a pair of stops", () => {
    const expression = [
      "step",
      ["line-progress"],
      "rgba(0, 0, 255, 0.1)",
      0.25,
      "red",
      0.5,
      "green",
      // Past the line's end: never reached.
      2,
      "yellow",
    ];
    const stops = toLineGradient(lineLayer(expression), GEOJSON);
    expect(stops?.map((s) => [s.progress, hexOf(s), s.opacity])).toEqual([
      [0, 0x0000ff, expect.closeTo(0.1, 6)],
      [0.25, 0x0000ff, expect.closeTo(0.1, 6)],
      [0.25, 0xff0000, 1],
      [0.5, 0xff0000, 1],
      [0.5, 0x008000, 1],
      [1, 0x008000, 1],
    ]);
  });

  it("starts a step whose first input is 0 with that input's output", () => {
    const stops = toLineGradient(
      lineLayer(["step", ["line-progress"], "red", 0, "blue"]),
      GEOJSON,
    );
    expect(stops?.map((s) => [s.progress, hexOf(s)])).toEqual([
      [0, 0x0000ff],
      [1, 0x0000ff],
    ]);
  });

  it.each([
    ["a vector tile source", { type: "vector" }],
    ["a geojson source without lineMetrics", { type: "geojson" }],
    ["an unknown source", undefined],
  ])("draws line-color with a warning for %s", (_, source) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      toLineGradient(
        lineLayer([
          "interpolate",
          ["linear"],
          ["line-progress"],
          0,
          "red",
          1,
          "blue",
        ]),
        source,
      ),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });

  // standard: maplibre-gl-js draw_line.ts picks the pattern program before
  // the gradient ones; a dash array keeps the gradient (lineGradientSDF).
  it("leaves the gradient to a line-pattern, not to a line-dasharray", () => {
    const gradient = [
      "interpolate",
      ["linear"],
      ["line-progress"],
      0,
      "red",
      1,
      "blue",
    ];
    const withPaint = (paint: Record<string, unknown>) =>
      ({
        id: "line",
        type: "line",
        source: "lines",
        paint: { "line-gradient": gradient, ...paint },
      }) as StyleLayer;
    expect(
      toLineGradient(withPaint({ "line-pattern": "dots" }), GEOJSON),
    ).toBeUndefined();
    expect(
      toLineGradient(withPaint({ "line-dasharray": [2, 1] }), GEOJSON),
    ).toHaveLength(2);
  });

  it("ignores a layer without line-gradient", () => {
    expect(
      toLineGradient(
        { id: "line", type: "line", source: "lines", paint: {} } as StyleLayer,
        { type: "vector" },
      ),
    ).toBeUndefined();
  });

  it("warns about an invalid expression and draws line-color", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      toLineGradient(lineLayer(["no-such-operator", 1]), GEOJSON),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });
});
