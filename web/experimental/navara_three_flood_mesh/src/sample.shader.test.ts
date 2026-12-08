/**
 * `sampleTimeSeriesFlood` gives at a cell center what the surface draws
 * there: the same wetness, level and `colorBy` values as the shader of
 * `TimeSeriesFloodMeshDesc`, interpolated or not. The shader's rules are
 * transcribed below from its GLSL (`VERTEX_MAIN`, `nvr_propAt`,
 * `nvr_mixMissing` and `nvr_propShade`), reading the series' textures as
 * the GPU does, independently of the sampler's code. An interpolated value
 * is read where a fragment at the cell center reads it: from the varyings
 * of the center's node, with a trace of its neighbours', as a pixel's
 * center lies just off the vertex.
 */
import fc from "fast-check";
import { DataUtils } from "three";
import { describe, expect, it } from "vitest";

import { layerSize } from "./layout";
import { sampleTimeSeriesFlood } from "./sample";
import type { TimeSeriesFloodSeries } from "./series";
import { loadRow, nodeOf, rowCell, type RowFrame } from "./testing/rowSeries";

const half = (bits: number) => DataUtils.fromHalfFloat(bits);

/** The share of a neighbour's varyings at a fragment by a vertex. */
const TRACE = 1e-6;

/** The nodes at the 4-neighbour cells of node `n`. */
const neighboursOf = ({ grid, nodes }: TimeSeriesFloodSeries, n: number) => {
  const x = nodes[n] % grid.width;
  const y = Math.floor(nodes[n] / grid.width);
  return [
    [x - 1, y],
    [x + 1, y],
    [x, y - 1],
    [x, y + 1],
  ]
    .filter(
      ([cx, cy]) => cx >= 0 && cy >= 0 && cx < grid.width && cy < grid.height,
    )
    .map(([cx, cy]) => nodes.indexOf(cy * grid.width + cx))
    .filter((m) => m >= 0);
};

/** What the shader draws at node `n`: undefined where it discards. */
const drawn = (
  series: TimeSeriesFloodSeries,
  n: number,
  frame: number | "max",
  interpolate: boolean,
) => {
  const { times, texels, heightBases, fields } = series;
  const frames = times.length;
  const layer = layerSize(series.nodes.length);
  const water = (k: number, channel: number) =>
    half(texels[(k * layer + n) * 2 + channel]);
  // VERTEX_MAIN: the layer after the frames holds the maximum.
  let k0 = frames;
  let k1 = frames;
  let t = 0;
  if (frame !== "max") {
    const f = Math.min(Math.max(frame, 0), frames - 1);
    k0 = Math.floor(f);
    k1 = Math.min(k0 + 1, frames - 1);
    t = f - k0;
  }
  const mix = (a: number, b: number, s: number) => a * (1 - s) + b * s;
  const phase = -mix(water(k0, 1), water(k1, 1), t);
  // `if (vWaterPhase < 0.0) discard;`, and the shoreline's alpha is 0 at 0.
  if (!(phase > 0)) return undefined;
  const values: Record<string, number> = {};
  for (const [name, field] of fields) {
    const texel = (k: number, node = n) => half(field.data[k * layer + node]);
    let v: number;
    if (interpolate) {
      // slotVertexMain: nvr_propAt with nvr_mixMissing, a stepwise property
      // taking t = 0, written as a value and a weight, 0 and 0 where missing.
      const varyings = (node: number) => {
        let a: number;
        if (field.frames === 1) a = texel(0, node);
        else {
          const s = field.stepwise ? 0 : t;
          const a0 = texel(k0, node);
          const a1 = texel(k1, node);
          a =
            s === 0
              ? a0
              : Number.isNaN(a0)
                ? a1
                : Number.isNaN(a1)
                  ? a0
                  : mix(a0, a1, s);
        }
        return Number.isNaN(a) ? [0, 0] : [a, 1];
      };
      // The varyings interpolated a trace toward each neighbour.
      let value = 0;
      let weight = 0;
      const around = neighboursOf(series, n);
      for (const [node, share] of [
        [n, 1 - TRACE * around.length],
        ...around.map((m) => [m, TRACE]),
      ]) {
        const [a, w] = varyings(node);
        value += share * a;
        weight += share * w;
      }
      // nvr_propShade: missing nearer the nodes without a value.
      v = weight > 0.5 ? value / weight : NaN;
    } else {
      // nvr_propShade with uPropNearest: the next frame where dry at k0.
      let k = frames;
      if (frame !== "max") {
        const dry = water(k0, 1);
        k = dry > 0 && !field.stepwise ? k1 : k0;
      }
      v = texel(field.frames === 1 ? 0 : k);
    }
    // `isnan(v)` shows `colorBy.missing`.
    if (!Number.isNaN(v)) values[name] = v * field.scale + field.min;
  }
  return {
    level: heightBases[n] + mix(water(k0, 0), water(k1, 0), t),
    values,
  };
};

/** A row of up to 5 cells over up to 4 frames, each frame with water. */
const rowSeries = fc.integer({ min: 1, max: 4 }).chain((frames) =>
  fc.array(
    fc
      .uniqueArray(fc.integer({ min: 0, max: 4 }), {
        minLength: 1,
        maxLength: 5,
      })
      .chain((cells) =>
        fc.record({
          cells: fc.constant(cells),
          level: fc.array(fc.integer({ min: 0, max: 40 }), {
            minLength: cells.length,
            maxLength: cells.length,
          }),
          properties: fc.record({
            kind: fc.array(
              fc.oneof(fc.integer({ min: 1, max: 4 }), fc.constant(NaN)),
              { minLength: cells.length, maxLength: cells.length },
            ),
          }),
        }),
      ),
    { minLength: frames, maxLength: frames },
  ),
);

/** Its many cases take seconds; the default 5 s fails it on a loaded machine. */
const SLOW = { timeout: 30_000 };

describe("sampleTimeSeriesFlood and the surface's shader", () => {
  it("agree at every cell center, frame and interpolation", SLOW, async () => {
    await fc.assert(
      fc.asyncProperty(rowSeries, async (frames: RowFrame[]) => {
        const series = await loadRow(frames);
        const last = series.times.length - 1;
        const shownFrames = [
          ...series.times.flatMap((_, k) => [k, k + 0.5, k + 0.25]),
          -1,
          last + 3,
          "max" as const,
        ];
        for (let x = -1; x <= 5; x++) {
          const n = nodeOf(series, rowCell(x));
          for (const frame of shownFrames) {
            for (const interpolate of [true, false]) {
              const sample = sampleTimeSeriesFlood(series, rowCell(x), frame, {
                interpolate,
              });
              const expected =
                n < 0 ? undefined : drawn(series, n, frame, interpolate);
              const context = { x, frame, interpolate };
              expect({ ...context, wet: sample?.wet ?? false }).toEqual({
                ...context,
                wet: expected !== undefined,
              });
              if (!expected || !sample) continue;
              expect(sample.level).toBeCloseTo(expected.level, 3);
              expect({ ...context, ...sample.properties }).toEqual({
                ...context,
                ...Object.fromEntries(
                  Object.entries(expected.values).map(([name, v]) => [
                    name,
                    expect.closeTo(v, 3),
                  ]),
                ),
              });
            }
          }
        }
      }),
      { seed: 7, numRuns: 40 },
    );
  });
});
