/** An 8-bit RGB image, 3 bytes per pixel, rows top to bottom. */
export type RgbImage = { data: Uint8Array; width: number; height: number };

/** Rec. 709 luma per pixel. */
export function luma(img: RgbImage): Float64Array {
  const y = new Float64Array(img.width * img.height);
  const d = img.data;
  for (let i = 0, j = 0; i < y.length; i++, j += 3) {
    y[i] = 0.2126 * d[j] + 0.7152 * d[j + 1] + 0.0722 * d[j + 2];
  }
  return y;
}

/**
 * Mean SSIM over 8x8 windows at stride 4 (Wang et al. constants for 8-bit
 * values), and the worst window. With `mask`, only windows whose center is
 * masked count.
 */
export function ssim(
  a: Float64Array,
  b: Float64Array,
  w: number,
  h: number,
  mask?: Uint8Array,
): { mean: number; worst: number } {
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  let sum = 0;
  let n = 0;
  let worst = 1;
  for (let y0 = 0; y0 + 8 <= h; y0 += 4) {
    for (let x0 = 0; x0 + 8 <= w; x0 += 4) {
      if (mask && !mask[(y0 + 4) * w + x0 + 4]) continue;
      let ma = 0;
      let mb = 0;
      for (let y = y0; y < y0 + 8; y++) {
        for (let x = x0; x < x0 + 8; x++) {
          ma += a[y * w + x];
          mb += b[y * w + x];
        }
      }
      ma /= 64;
      mb /= 64;
      let va = 0;
      let vb = 0;
      let cov = 0;
      for (let y = y0; y < y0 + 8; y++) {
        for (let x = x0; x < x0 + 8; x++) {
          const da = a[y * w + x] - ma;
          const db = b[y * w + x] - mb;
          va += da * da;
          vb += db * db;
          cov += da * db;
        }
      }
      va /= 63;
      vb /= 63;
      cov /= 63;
      const s =
        ((2 * ma * mb + C1) * (2 * cov + C2)) /
        ((ma * ma + mb * mb + C1) * (va + vb + C2));
      sum += s;
      n++;
      if (s < worst) worst = s;
    }
  }
  return { mean: n ? sum / n : 1, worst };
}

export type ImageComparison = {
  ssim: number;
  ssimWorst: number;
  /** dB over RGB; `Infinity` for identical images. */
  psnr: number;
  /** 99th percentile of the per-pixel max channel difference. */
  p99: number;
  /** Fraction of pixels whose max channel difference exceeds 8. */
  over8: number;
  /** Per-pixel max channel difference, over the whole image. */
  diff: Uint8Array;
};

/** Compares two same-sized images, within `mask` when given. */
export function compareImages(
  A: RgbImage,
  B: RgbImage,
  mask?: Uint8Array,
): ImageComparison {
  if (A.width !== B.width || A.height !== B.height) {
    throw new Error(
      `image sizes differ: ${A.width}x${A.height} vs ${B.width}x${B.height}`,
    );
  }
  const { width: w, height: h } = A;
  const s = ssim(luma(A), luma(B), w, h, mask);
  const diff = new Uint8Array(w * h);
  const inMask: number[] = [];
  let se = 0;
  let over8 = 0;
  for (let i = 0, j = 0; i < diff.length; i++, j += 3) {
    const dr = A.data[j] - B.data[j];
    const dg = A.data[j + 1] - B.data[j + 1];
    const db = A.data[j + 2] - B.data[j + 2];
    diff[i] = Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db));
    if (mask && !mask[i]) continue;
    se += dr * dr + dg * dg + db * db;
    inMask.push(diff[i]);
    if (diff[i] > 8) over8++;
  }
  const mse = inMask.length ? se / (inMask.length * 3) : 0;
  inMask.sort((x, y) => x - y);
  return {
    ssim: s.mean,
    ssimWorst: s.worst,
    psnr: mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse),
    p99: inMask.length ? inMask[Math.floor(inMask.length * 0.99)] : 0,
    over8: inMask.length ? over8 / inMask.length : 0,
    diff,
  };
}

/**
 * Pixels an effect changes: where `withEffect` and `withoutEffect` differ by
 * more than `threshold` in any channel.
 */
export function effectMask(
  withEffect: RgbImage,
  withoutEffect: RgbImage,
  threshold = 6,
): Uint8Array {
  const a = withEffect.data;
  const b = withoutEffect.data;
  const mask = new Uint8Array(withEffect.width * withEffect.height);
  for (let i = 0, j = 0; i < mask.length; i++, j += 3) {
    const d = Math.max(
      Math.abs(a[j] - b[j]),
      Math.abs(a[j + 1] - b[j + 1]),
      Math.abs(a[j + 2] - b[j + 2]),
    );
    mask[i] = d > threshold ? 1 : 0;
  }
  return mask;
}

export type DiffWindow = { x0: number; y0: number; score: number };

/** The `W` x `H` window, on a `step` grid, with the largest summed diff. */
export function largestDiffWindow(
  diff: Uint8Array,
  w: number,
  h: number,
  W = 320,
  H = 200,
  step = 20,
): DiffWindow {
  let best: DiffWindow = { x0: 0, y0: 0, score: -1 };
  for (let y0 = 0; y0 + H <= h; y0 += step) {
    for (let x0 = 0; x0 + W <= w; x0 += step) {
      let s = 0;
      for (let y = y0; y < y0 + H; y += 2) {
        for (let x = x0; x < x0 + W; x += 2) s += diff[y * w + x];
      }
      if (s > best.score) best = { x0, y0, score: s };
    }
  }
  return best;
}

/** The diff amplified 8x: red, turning yellow past half scale. */
export function diffHeatmap(diff: Uint8Array, w: number, h: number): RgbImage {
  const data = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const v = Math.min(255, diff[i] * 8);
    data[i * 3] = v;
    data[i * 3 + 1] = v > 128 ? (v - 128) * 2 : 0;
  }
  return { data, width: w, height: h };
}

/** Mean of `values` within `mask`. */
export function maskedMean(values: ArrayLike<number>, mask?: Uint8Array) {
  let s = 0;
  let n = 0;
  for (let i = 0; i < values.length; i++) {
    if (mask && !mask[i]) continue;
    s += values[i];
    n++;
  }
  return n ? s / n : 0;
}

export const quantile = (xs: readonly number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

export const mean = (xs: readonly number[]) =>
  xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
