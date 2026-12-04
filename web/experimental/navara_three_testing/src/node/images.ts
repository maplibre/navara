// reference: none, image capture helpers; the metric they call is checked in metrics.reference.test.ts.
import { randomInt } from "node:crypto";

import {
  diffHeatmap,
  largestDiffWindow,
  type DiffWindow,
  type RgbImage,
} from "./metrics.js";

export type { RgbImage } from "./metrics.js";

const sharpModule = async () => (await import("sharp")).default;

/** Decodes a PNG/JPEG file or buffer to RGB, dropping alpha. */
export async function loadRgb(input: string | Buffer): Promise<RgbImage> {
  const sharp = await sharpModule();
  const { data, info } = await sharp(input)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data), width: info.width, height: info.height };
}

export async function writePng(img: RgbImage, file: string): Promise<void> {
  const sharp = await sharpModule();
  await sharp(
    Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length),
    {
      raw: { width: img.width, height: img.height, channels: 3 },
    },
  )
    .png()
    .toFile(file);
}

const LABEL_H = 28;
const label = (text: string, width: number) =>
  Buffer.from(
    `<svg width="${width}" height="${LABEL_H}"><rect width="100%" height="100%" fill="black"/><text x="8" y="20" font-size="18" fill="white" font-family="sans-serif">${text.replace(/[<&]/g, "")}</text></svg>`,
  );

/**
 * Crops `window` from each file at 2x (nearest), labeled, two per row.
 */
export async function contactSheet(
  tiles: { label: string; file: string }[],
  window: { x0: number; y0: number },
  out: string,
  size = { width: 320, height: 200 },
): Promise<void> {
  const sharp = await sharpModule();
  const { width: W, height: H } = size;
  const composite = [];
  for (const [k, t] of tiles.entries()) {
    const img = await sharp(t.file)
      .extract({ left: window.x0, top: window.y0, width: W, height: H })
      .resize(W * 2, H * 2, { kernel: "nearest" })
      .toBuffer();
    const left = (k % 2) * W * 2;
    const top = Math.floor(k / 2) * (H * 2 + LABEL_H);
    composite.push(
      { input: label(t.label, W * 2), left, top },
      { input: img, left, top: top + LABEL_H },
    );
  }
  const rows = Math.ceil(tiles.length / 2);
  await sharp({
    create: {
      width: W * 4,
      height: rows * (H * 2 + LABEL_H),
      channels: 3,
      background: "#000",
    },
  })
    .composite(composite)
    .png()
    .toFile(out);
}

export type BlindKey = DiffWindow & { X: "a" | "b"; Y: "a" | "b" };

/**
 * Writes `<stem>-blind.png`, the window of largest diff from `a` and `b`
 * side by side as X and Y in random order, and `<stem>-heat.png`. Returns
 * which of X/Y is which, to keep apart from the viewer.
 */
export async function blindSheet(
  a: string,
  b: string,
  diff: Uint8Array,
  w: number,
  h: number,
  stem: string,
): Promise<BlindKey> {
  const window = largestDiffWindow(diff, w, h);
  const swap = randomInt(2) === 1;
  await contactSheet(
    [
      { label: "X", file: swap ? b : a },
      { label: "Y", file: swap ? a : b },
    ],
    window,
    `${stem}-blind.png`,
  );
  await writePng(diffHeatmap(diff, w, h), `${stem}-heat.png`);
  return { ...window, X: swap ? "b" : "a", Y: swap ? "a" : "b" };
}
