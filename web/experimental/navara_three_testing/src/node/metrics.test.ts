// Faults: `pnpm mutants --ts --files web/experimental/navara_three_testing/src/node/metrics.ts`
// (StrykerJS, with metrics.reference.test.ts): 229 killed, 15 timed out,
// 20 survived. Six of those were then planted by hand and are caught here:
// the worst window taken as the last one, a width mismatch accepted, p99
// over unsorted differences, effectMask reading a neighboring channel (two
// cases), the heatmap sized w / h. Equivalent: loop bounds one past the end
// of a typed array (lines 8, 134, 172), `mse === 0` (log10 of Infinity),
// `s <= worst`, the window scan past the image (157-158, a NaN score never
// wins), `v >= 128` and `v + 128` in the heatmap (Uint8 wraps to the same
// byte). Missing assertion, open: one more sampled column per window
// (`x <= x0 + W`).
import { describe, expect, it } from "vitest";

import {
  compareImages,
  diffHeatmap,
  effectMask,
  largestDiffWindow,
  maskedMean,
  mean,
  quantile,
  type RgbImage,
} from "./metrics.js";

const image = (
  w: number,
  h: number,
  f: (x: number, y: number) => number,
): RgbImage => {
  const data = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++)
      data.fill(f(x, y), (y * w + x) * 3, (y * w + x) * 3 + 3);
  }
  return { data, width: w, height: h };
};

describe("compareImages", () => {
  it("scores identical images as SSIM 1 and PSNR infinity", () => {
    const a = image(32, 24, (x, y) => (x * 7 + y * 13) % 256);
    const m = compareImages(a, { ...a, data: a.data.slice() });
    expect(m.ssim).toBe(1);
    expect(m.psnr).toBe(Infinity);
    expect(m.p99).toBe(0);
    expect(m.over8).toBe(0);
  });

  it("scores a uniform offset of 10 by its closed form", () => {
    const m = compareImages(
      image(32, 32, () => 100),
      image(32, 32, () => 110),
    );
    expect(m.psnr).toBeCloseTo(10 * Math.log10(65025 / 100), 6);
    // Flat windows: SSIM reduces to the luminance term.
    const C1 = (0.01 * 255) ** 2;
    expect(m.ssim).toBeCloseTo(
      (2 * 100 * 110 + C1) / (100 ** 2 + 110 ** 2 + C1),
      9,
    );
    expect(m.p99).toBe(10);
    expect(m.over8).toBe(1);
  });

  it("measures only inside the mask", () => {
    const a = image(32, 32, (x) => x * 4);
    const b = image(32, 32, (x, y) => (y < 16 ? x * 4 : 0));
    const top = new Uint8Array(32 * 32).map((_, i) => (i < 32 * 12 ? 1 : 0));
    const masked = compareImages(a, b, top);
    expect(masked.psnr).toBe(Infinity);
    expect(masked.ssim).toBe(1);
    expect(compareImages(a, b).psnr).toBeLessThan(30);
  });

  it("finds the window of largest diff and the effect mask", () => {
    const a = image(64, 40, () => 50);
    const b = image(64, 40, (x, y) => (x >= 40 && y >= 20 ? 200 : 50));
    const m = compareImages(a, b);
    expect(largestDiffWindow(m.diff, 64, 40, 16, 10, 4)).toMatchObject({
      x0: 40,
      y0: 20,
    });
    const mask = effectMask(b, a);
    expect(mask[25 * 64 + 50]).toBe(1);
    expect(mask[0]).toBe(0);
  });
});

/** `img` with pixel (x, y) set to the RGB triple `rgb`. */
const withPixel = (img: RgbImage, x: number, y: number, rgb: number[]) => {
  const data = img.data.slice();
  data.set(rgb, (y * img.width + x) * 3);
  return { ...img, data };
};

describe("compareImages details", () => {
  const flat = image(32, 32, () => 100);

  it("takes the largest channel difference, and counts over 8 strictly", () => {
    const m = compareImages(flat, withPixel(flat, 3, 3, [100, 100, 109]));
    expect(m.diff[3 * 32 + 3]).toBe(9);
    expect(m.over8).toBe(1 / 1024);
    expect(
      compareImages(flat, withPixel(flat, 3, 3, [100, 108, 100])).over8,
    ).toBe(0);
  });

  it("sorts differences as numbers for p99", () => {
    // 200 distinct differences: a string sort would put 98 at the 99th
    // percentile.
    const a = image(20, 10, () => 0);
    // A permutation of 0..199, so no order of the pixels is already sorted.
    const b = image(20, 10, (x, y) => ((y * 20 + x) * 7) % 200);
    expect(compareImages(a, b).p99).toBe(198);
  });

  it("reports the worst window, including those at the right and bottom edges", () => {
    // A checkerboard against flat grey in the bottom-right window only.
    const a = image(32, 32, () => 50);
    const b = image(32, 32, (x, y) =>
      x >= 24 && y >= 24 ? ((x + y) % 2) * 100 : 50,
    );
    const m = compareImages(a, b);
    const C1 = (0.01 * 255) ** 2;
    const C2 = (0.03 * 255) ** 2;
    const vb = (64 * 50 * 50) / 63;
    const window = ((2 * 50 * 50 + C1) * C2) / ((2 * 50 * 50 + C1) * (vb + C2));
    expect(m.ssimWorst).toBeCloseTo(window, 9);
    // The four windows that overlap the block lower the mean, not to the worst.
    expect(m.ssim).toBeLessThan(0.99);
    expect(m.ssim).toBeGreaterThan(m.ssimWorst);
    // Only the window centered at (28, 28) is inside this mask.
    const mask = new Uint8Array(32 * 32);
    mask[28 * 32 + 28] = 1;
    expect(compareImages(a, b, mask).ssim).toBeCloseTo(window, 9);
    // The worst window is the lowest, not the last one scanned.
    const first = image(32, 32, (x, y) =>
      x < 8 && y < 8 ? ((x + y) % 2) * 100 : 50,
    );
    expect(compareImages(a, first).ssimWorst).toBeCloseTo(window, 9);
  });

  it("rejects images of different sizes", () => {
    expect(() =>
      compareImages(
        flat,
        image(32, 16, () => 0),
      ),
    ).toThrow(/32x32 vs 32x16/);
    expect(() =>
      compareImages(
        flat,
        image(16, 32, () => 0),
      ),
    ).toThrow(/32x32 vs 16x32/);
  });
});

describe("effectMask and windows", () => {
  it("marks a pixel whose largest channel differs by more than the threshold", () => {
    // Channels far apart, so reading a neighboring channel shows.
    const off = image(4, 1, () => 0);
    for (let x = 0; x < 4; x++) off.data.set([60, 100, 140], x * 3);
    let on = withPixel(off, 1, 0, [60, 100, 146]);
    on = withPixel(on, 2, 0, [60, 107, 140]);
    on = withPixel(on, 3, 0, [53, 100, 140]);
    expect([...effectMask(on, off)]).toEqual([0, 0, 1, 1]);
  });

  it("reaches the windows at the right and bottom edges, and scores zero diff as 0", () => {
    const diff = new Uint8Array(64 * 42);
    expect(largestDiffWindow(diff, 64, 42, 16, 10, 8)).toEqual({
      x0: 0,
      y0: 0,
      score: 0,
    });
    for (let y = 32; y < 42; y++) diff.fill(10, y * 64 + 48, y * 64 + 64);
    // Every second pixel of the 16 x 10 window: 8 x 5 samples of 10.
    expect(largestDiffWindow(diff, 64, 42, 16, 10, 8)).toEqual({
      x0: 48,
      y0: 32,
      score: 400,
    });
  });

  it("draws the heatmap red, turning yellow past half scale", () => {
    const h = diffHeatmap(Uint8Array.from([0, 10, 20, 40]), 2, 2);
    expect([...h.data]).toEqual([0, 0, 0, 80, 0, 0, 160, 64, 0, 255, 254, 0]);
    expect([h.width, h.height]).toEqual([2, 2]);
  });
});

describe("statistics", () => {
  it("averages within a mask", () => {
    expect(maskedMean([1, 2, 3, 4])).toBe(2.5);
    expect(maskedMean([1, 2, 3, 4], Uint8Array.from([1, 0, 1, 0]))).toBe(2);
    expect(maskedMean([1, 2], Uint8Array.from([0, 0]))).toBe(0);
  });

  it("takes quantiles of numbers, not strings", () => {
    expect(quantile([10, 9, 100], 1)).toBe(100);
    expect(quantile([3, 1, 2], 0.5)).toBe(2);
    expect(mean([1, 2, 6])).toBe(3);
    expect(mean([])).toBe(0);
  });
});
