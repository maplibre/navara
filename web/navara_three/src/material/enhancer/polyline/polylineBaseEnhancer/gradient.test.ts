import { describe, expect, it } from "vitest";

import { Color } from "../../../../Color";

import {
  bakeLineGradientRamp,
  LINE_GRADIENT_RAMP_WIDTH,
  lineGradientRampWidth,
  MAX_LINE_GRADIENT_RAMP_WIDTH,
  packLineGradient,
  packLineGradientHex,
  type LineGradientStop,
  type PackedLineGradient,
} from "./gradient";

type Rgba = [r: number, g: number, b: number, a: number];

/**
 * Texel `texel` of the packed ramp, as `nvr_lineGradientColor` of
 * `chunks/line_gradient_pars_fragment.glsl` reads it at the texel's own
 * progress.
 */
const rampTexel = (
  packed: PackedLineGradient,
  texel: number,
  range?: [number, number],
): Rgba =>
  Array.from(
    bakeLineGradientRamp(packed, range).subarray(texel * 4, texel * 4 + 4),
    (v) => v / 255,
  ) as Rgba;

/**
 * The oracle, MapLibre's `interpolate` `linear` over `line-progress`: the
 * straight sRGB color and opacity interpolated between the stops on either
 * side of `progress`, clamped before the first stop and after the last. At
 * a progress two stops share, the later one holds.
 */
const expected = (stops: LineGradientStop[], progress: number): Rgba => {
  const rgba = (stop: LineGradientStop): Rgba => [
    ...stop.color.srgb().toArray(),
    stop.opacity ?? 1,
  ];
  if (progress < stops[0].progress) return rgba(stops[0]);
  const last = stops[stops.length - 1];
  if (progress >= last.progress) return rgba(last);
  const upper = stops.findIndex((stop) => stop.progress > progress);
  const a = stops[upper - 1];
  const b = stops[upper];
  const t = (progress - a.progress) / (b.progress - a.progress);
  return rgba(a).map((x, k) => x + (rgba(b)[k] - x) * t) as Rgba;
};

const stop = (
  progress: number,
  style: string,
  opacity?: number,
): LineGradientStop => ({
  progress,
  color: new Color().setStyle(style),
  opacity,
});

// The ramp holds 8 bits per channel, rounded.
const expectColor = (actual: Rgba, wanted: Rgba) => {
  actual.forEach((value, k) =>
    expect(Math.abs(value - wanted[k])).toBeLessThanOrEqual(0.5 / 255 + 1e-9),
  );
};

describe("packLineGradient", () => {
  // standard: MapLibre Style Spec line-gradient, interpolate (linear)
  // ref: https://maplibre.org/maplibre-style-spec/layers/#line-gradient
  // ref: https://maplibre.org/maplibre-style-spec/expressions/#interpolate
  const cases: [string, LineGradientStop[]][] = [
    [
      "a fade in and out",
      [
        stop(0, "#ff4f9a", 0),
        stop(0.02, "#ff4f9a"),
        stop(0.98, "#ff4f9a"),
        stop(1, "#ff4f9a", 0),
      ],
    ],
    [
      "uneven stops of different colors and opacities",
      [stop(0, "#0000ff"), stop(0.25, "#00ff00", 0.4), stop(1, "#ff0000")],
    ],
    [
      "stops inside the line",
      [stop(0.3, "#2979ff"), stop(0.7, "#d50000", 0.5)],
    ],
    [
      "a hard step",
      [
        stop(0, "#2979ff"),
        stop(0.5, "#2979ff"),
        stop(0.5, "#ff9100"),
        stop(1, "#ff9100"),
      ],
    ],
    ["one stop", [stop(0.4, "#00c853", 0.7)]],
    [
      "a stop per texel, as a sampled MapLibre expression",
      Array.from({ length: LINE_GRADIENT_RAMP_WIDTH }, (_, i) =>
        stop(
          i / (LINE_GRADIENT_RAMP_WIDTH - 1),
          i % 2 ? "#ffffff" : "#102030",
          i % 3 ? 1 : 0.25,
        ),
      ),
    ],
  ];

  it.each(cases)(
    "bakes %s into a ramp whose texel i holds the linear interpolation of the bracketing stops at i / 255, clamped outside them",
    (_, stops) => {
      const packed = packLineGradient(stops);
      if (!packed) throw new Error("no gradient");
      expect(bakeLineGradientRamp(packed)).toHaveLength(
        LINE_GRADIENT_RAMP_WIDTH * 4,
      );
      for (let texel = 0; texel < LINE_GRADIENT_RAMP_WIDTH; texel++) {
        expectColor(
          rampTexel(packed, texel),
          expected(stops, texel / (LINE_GRADIENT_RAMP_WIDTH - 1)),
        );
      }
    },
  );

  it("packs straight-alpha sRGB colors with an opacity of 1 by default", () => {
    const packed = packLineGradient([
      stop(0, "#ff0000", 0.5),
      stop(1, "rgb(0, 128, 255)"),
    ]);
    if (!packed) throw new Error("no gradient");
    const ramp = bakeLineGradientRamp(packed);
    expect(Array.from(ramp.subarray(0, 4))).toEqual([255, 0, 0, 128]);
    expect(Array.from(ramp.subarray(-4))).toEqual([0, 128, 255, 255]);
  });

  // standard: MapLibre GL JS bakes a ramp per clipped piece of a line,
  // texel i at start + (end - start) * i / (width - 1) (renderColorRamp).
  it("bakes a ramp over a part of the line, so stops close together stay apart", () => {
    const stops = [
      stop(0, "#0000ff"),
      stop(0.001, "#0000ff"),
      stop(0.001, "#ff0000"),
      stop(0.002, "#ff0000"),
      stop(0.002, "#ffff00"),
    ];
    const packed = packLineGradient(stops);
    if (!packed) throw new Error("no gradient");
    const range: [number, number] = [0.0005, 0.0025];
    for (let texel = 0; texel < LINE_GRADIENT_RAMP_WIDTH; texel++) {
      const progress =
        range[0] +
        ((range[1] - range[0]) * texel) / (LINE_GRADIENT_RAMP_WIDTH - 1);
      expectColor(rampTexel(packed, texel, range), expected(stops, progress));
    }
    // Over the whole line, the ramp widens to keep the steps four texels
    // apart, up to its limit.
    expect(lineGradientRampWidth(packed, range)).toBe(LINE_GRADIENT_RAMP_WIDTH);
    expect(lineGradientRampWidth(packed)).toBe(MAX_LINE_GRADIENT_RAMP_WIDTH);
    expect(lineGradientRampWidth(packed, [0, 0.05])).toBe(256);
    expect(lineGradientRampWidth(packed, [0, 0.5])).toBe(2048);
  });

  it("keeps a ramp that changes between its stops at its own width", () => {
    const packed = packLineGradient([
      stop(0, "#ff0000"),
      stop(0.001, "#0000ff"),
      stop(0.002, "#00ff00"),
    ]);
    if (!packed) throw new Error("no gradient");
    expect(lineGradientRampWidth(packed)).toBe(LINE_GRADIENT_RAMP_WIDTH);
  });

  it("packs hex colors as the same sRGB colors", () => {
    const stops = [
      stop(0, "#ff4f9a", 0),
      stop(0.4, "#2979ff"),
      stop(1, "#00c853"),
    ];
    const hex = packLineGradientHex(
      stops.map((s) => ({ ...s, color: s.color.toHex() })),
    );
    const color = packLineGradient(stops);
    if (!hex || !color) throw new Error("no gradient");
    expect(bakeLineGradientRamp(hex)).toEqual(bakeLineGradientRamp(color));
    expect(hex.stepped).toBe(color.stepped);
    expect(hex.translucent).toBe(color.translucent);
  });

  // standard: MapLibre GL JS samples the ramp of a `step` expression without
  // filtering (draw_line.ts, `layer.stepInterpolant`).
  it.each([
    [
      "a hard step",
      [
        stop(0, "#2979ff"),
        stop(0.5, "#2979ff"),
        stop(0.5, "#ff9100"),
        stop(1, "#ff9100"),
      ],
      true,
    ],
    ["one stop", [stop(0.4, "#00c853")], true],
    [
      "a stretch that changes opacity",
      [stop(0, "#fff", 0), stop(1, "#fff")],
      false,
    ],
    [
      "a stretch that changes color",
      [stop(0, "#fff"), stop(0.5, "#fff"), stop(1, "#000")],
      false,
    ],
  ] as [string, LineGradientStop[], boolean][])(
    "is stepped with %s: %s",
    (_, stops, stepped) => {
      expect(packLineGradient(stops)?.stepped).toBe(stepped);
    },
  );

  it("is translucent only with a stop below full opacity", () => {
    expect(
      packLineGradient([stop(0, "#fff"), stop(1, "#000", 1)])?.translucent,
    ).toBe(false);
    expect(
      packLineGradient([stop(0, "#fff"), stop(1, "#000", 0.99)])?.translucent,
    ).toBe(true);
  });

  it("is no gradient without stops", () => {
    expect(packLineGradient([])).toBeUndefined();
  });

  it.each([
    ["a progress below 0", [stop(-0.1, "#fff")]],
    ["a progress above 1", [stop(1.1, "#fff")]],
    ["a progress that is not a number", [stop(Number.NaN, "#fff")]],
    ["a descending progress", [stop(0.6, "#fff"), stop(0.4, "#000")]],
    ["an opacity above 1", [stop(0, "#fff", 2)]],
    ["an opacity below 0", [stop(0, "#fff", -1)]],
  ])("throws on %s", (_, stops) => {
    expect(() => packLineGradient(stops)).toThrow(RangeError);
  });
});
