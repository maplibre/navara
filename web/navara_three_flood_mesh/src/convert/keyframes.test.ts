import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { keyframes } from "./keyframes";

const tolerance = { maxLevelError: 0.1, maxErrorShare: 0, shoreDistance: 25 };

describe("keyframes", () => {
  it("keeps the frames around one off the straight line", () => {
    const levels = Float32Array.from([0, 1, 2, 3.5, 4, 5, 6]);
    const distances = new Float32Array(7).fill(-10);
    const times = [0, 1, 2, 3, 4, 5, 6];
    expect(keyframes(times, levels, distances, 1, tolerance)).toEqual([
      0, 2, 3, 4, 6,
    ]);
  });

  it("keeps the widest frame, though its extra cell is near the shore", () => {
    // Two cells over five frames; the second is wet only in the middle one.
    const levels = Float32Array.from([0, 0, 1, 1, 2, 2, 3, 3, 4, 4]);
    const distances = Float32Array.from([
      -10, 10, -10, 10, -10, -1, -10, 10, -10, 10,
    ]);
    const times = [0, 1, 2, 3, 4];
    expect(keyframes(times, levels, distances, 2, tolerance)).toEqual([
      0, 2, 4,
    ]);
  });

  /**
   * Interpolating linearly between the kept frames draws every dropped frame
   * within the tolerance as the docs define it: at most `maxErrorShare` of
   * its wet cells off in level by more than `maxLevelError`, and as many wet
   * or dry the wrong way further than `shoreDistance` from the shoreline.
   * The first, last and widest frames are kept, and no kept frame could have
   * been dropped by reaching one frame further from the one before it.
   */
  it("keeps the frames the others do not draw within the tolerance", async () => {
    const series = fc
      .record({
        frames: fc.integer({ min: 2, max: 12 }),
        count: fc.integer({ min: 1, max: 8 }),
        maxLevelError: fc.double({ min: 0, max: 1, noNaN: true }),
        maxErrorShare: fc.double({ min: 0, max: 0.5, noNaN: true }),
        shoreDistance: fc.double({ min: 0, max: 20, noNaN: true }),
      })
      .chain((s) =>
        fc.record({
          ...Object.fromEntries(
            Object.entries(s).map(([k, v]) => [k, fc.constant(v)]),
          ),
          gaps: fc.array(fc.integer({ min: 1, max: 100 }), {
            minLength: s.frames,
            maxLength: s.frames,
          }),
          levels: fc.array(fc.double({ min: 0, max: 5, noNaN: true }), {
            minLength: s.frames * s.count,
            maxLength: s.frames * s.count,
          }),
          distances: fc.array(fc.integer({ min: -30, max: 30 }), {
            minLength: s.frames * s.count,
            maxLength: s.frames * s.count,
          }),
        }),
      ) as fc.Arbitrary<{
      frames: number;
      count: number;
      maxLevelError: number;
      maxErrorShare: number;
      shoreDistance: number;
      gaps: number[];
      levels: number[];
      distances: number[];
    }>;
    await fc.assert(
      fc.property(series, (s) => {
        const times: number[] = [];
        s.gaps.reduce((t, gap) => (times.push(t + gap), t + gap), 0);
        const levels = Float32Array.from(s.levels);
        const distances = Float32Array.from(s.distances);
        const tolerance = {
          maxLevelError: s.maxLevelError,
          maxErrorShare: s.maxErrorShare,
          shoreDistance: s.shoreDistance,
        };
        const kept = keyframes(times, levels, distances, s.count, tolerance);

        const wetIn = (k: number) => {
          let wet = 0;
          for (let n = 0; n < s.count; n++)
            wet += +(distances[k * s.count + n] < 0);
          return wet;
        };
        // Whether frame `i`, drawn between frames `a` and `b`, is within it.
        const drawnWithin = (a: number, i: number, b: number) => {
          const t = (times[i] - times[a]) / (times[b] - times[a]);
          const at = (values: Float32Array, k: number, n: number) =>
            values[k * s.count + n];
          // GLSL's mix, as the surface interpolates.
          const mix = (values: Float32Array, n: number) =>
            at(values, a, n) * (1 - t) + at(values, b, n) * t;
          let offInLevel = 0;
          let wrongSide = 0;
          for (let n = 0; n < s.count; n++) {
            const truth = at(distances, i, n);
            const drawn = mix(distances, n);
            const wetTruly = truth < 0;
            if (wetTruly !== drawn < 0) {
              if (Math.abs(truth) > s.shoreDistance) wrongSide++;
            } else if (wetTruly) {
              const level = mix(levels, n);
              if (Math.abs(level - at(levels, i, n)) > s.maxLevelError)
                offInLevel++;
            }
          }
          const allowed = s.maxErrorShare * wetIn(i);
          return offInLevel <= allowed && wrongSide <= allowed;
        };

        const wets = Array.from({ length: s.frames }, (_, k) => wetIn(k));
        const widest = wets.indexOf(Math.max(...wets));
        expect(kept[0]).toBe(0);
        expect(kept[kept.length - 1]).toBe(s.frames - 1);
        expect(kept).toContain(widest);
        for (let j = 1; j < kept.length; j++) {
          expect(kept[j]).toBeGreaterThan(kept[j - 1]);
          for (let i = kept[j - 1] + 1; i < kept[j]; i++) {
            expect(drawnWithin(kept[j - 1], i, kept[j])).toBe(true);
          }
        }
        for (let j = 1; j + 1 < kept.length; j++) {
          const [a, c] = [kept[j - 1], kept[j]];
          if (c === widest) continue;
          let fits = true;
          for (let i = a + 1; i <= c; i++) fits &&= drawnWithin(a, i, c + 1);
          expect(fits).toBe(false);
        }
      }),
      { seed: 42, numRuns: 1000 },
    );
  });

  it("keeps only the first and last frames of a straight line", () => {
    const levels = Float32Array.from([0, 1, 2, 3, 4, 5, 6]);
    const distances = new Float32Array(7).fill(-10);
    expect(
      keyframes([0, 1, 2, 3, 4, 5, 6], levels, distances, 1, tolerance),
    ).toEqual([0, 6]);
  });
});
