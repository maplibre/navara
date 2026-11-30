import { describe, expect, it } from "vitest";

import { Color } from "../../../../Color";

import {
  MAX_LINE_GRADIENT_STOPS,
  packLineGradient,
  type LineGradientStop,
  type PackedLineGradient,
} from "./gradient";

type Rgba = [r: number, g: number, b: number, a: number];

/**
 * `nvr_lineGradientColor` of `chunks/line_gradient_pars_fragment.glsl`, read
 * from the packed arrays as the shader reads its uniforms.
 */
const shaderColor = (packed: PackedLineGradient, progress: number): Rgba => {
  const color = (i: number) =>
    Array.from(packed.colors.subarray(i * 4, i * 4 + 4)) as Rgba;
  const mix = (a: Rgba, b: Rgba, t: number) =>
    a.map((x, k) => x + (b[k] - x) * t) as Rgba;
  let result = color(0);
  let from = packed.progress[0];
  for (let i = 1; i < MAX_LINE_GRADIENT_STOPS; i++) {
    if (i >= packed.count || progress < from) break;
    const to = packed.progress[i];
    result =
      to > from
        ? mix(
            color(i - 1),
            color(i),
            Math.min(Math.max((progress - from) / (to - from), 0), 1),
          )
        : color(i);
    from = to;
  }
  return result;
};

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

// The packed arrays are 32-bit floats.
const expectColor = (actual: Rgba, wanted: Rgba) => {
  actual.forEach((value, k) => expect(value).toBeCloseTo(wanted[k], 4));
};

/** Progress values from below 0 to above 1, hitting every stop exactly. */
const progressSamples = (stops: LineGradientStop[]) => [
  -0.5,
  ...Array.from({ length: 41 }, (_, i) => i / 40),
  ...stops.map((s) => s.progress),
  1.5,
];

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
      "the most stops",
      Array.from({ length: MAX_LINE_GRADIENT_STOPS }, (_, i) =>
        stop(
          i / (MAX_LINE_GRADIENT_STOPS - 1),
          i % 2 ? "#ffffff" : "#102030",
          i % 3 ? 1 : 0.25,
        ),
      ),
    ],
  ];

  it.each(cases)(
    "colors %s as the linear interpolation of the bracketing stops, clamped outside them",
    (_, stops) => {
      const packed = packLineGradient(stops);
      if (!packed) throw new Error("no gradient");
      for (const progress of progressSamples(stops)) {
        expectColor(shaderColor(packed, progress), expected(stops, progress));
      }
    },
  );

  it("packs straight-alpha sRGB colors with an opacity of 1 by default", () => {
    const packed = packLineGradient([
      stop(0, "#ff0000", 0.5),
      stop(1, "rgb(0, 128, 255)"),
    ]);
    expect(packed?.count).toBe(2);
    expect(Array.from(packed?.progress.subarray(0, 2) ?? [])).toEqual([0, 1]);
    expectColor(
      Array.from(packed?.colors.subarray(0, 4) ?? []) as Rgba,
      [1, 0, 0, 0.5],
    );
    expectColor(Array.from(packed?.colors.subarray(4, 8) ?? []) as Rgba, [
      0,
      128 / 255,
      1,
      1,
    ]);
    expect(packed?.progress).toHaveLength(MAX_LINE_GRADIENT_STOPS);
    expect(packed?.colors).toHaveLength(MAX_LINE_GRADIENT_STOPS * 4);
  });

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
    [
      "more stops than the shader holds",
      Array.from({ length: MAX_LINE_GRADIENT_STOPS + 1 }, () =>
        stop(0, "#fff"),
      ),
    ],
  ])("throws on %s", (_, stops) => {
    expect(() => packLineGradient(stops)).toThrow(RangeError);
  });
});
