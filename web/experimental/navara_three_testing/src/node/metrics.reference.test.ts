import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import sharp from "sharp";
import { describe, expect, it } from "vitest";

import { compareImages, type RgbImage } from "./metrics.js";

// Cross-check of the SSIM in metrics.ts against kornelski/dssim, an external
// binary (multi-scale SSIM in Lab, reported as 1/SSIM - 1). Absolute values
// differ, so only the order of degradations is compared. Its version is in
// the root Cargo.toml [workspace.metadata.tools] (`node scripts/tools.mjs
// install dssim`); without it on PATH the cross-check is skipped.
const SHOTS = fileURLToPath(
  new URL(
    "../../../../navara_three/example/public/screenshots/",
    import.meta.url,
  ),
);
const CAPTURES = [
  "flat.avif",
  "terrain-hillshade.avif",
  "styling-mvt-line-labels.avif",
].map((f) => join(SHOTS, f));

const hasDssim = (() => {
  try {
    execFileSync("dssim", ["-h"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const decode = async (s: ReturnType<typeof sharp>): Promise<RgbImage> => {
  const { data, info } = await s
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data), width: info.width, height: info.height };
};
const encode = (img: RgbImage) =>
  sharp(Buffer.from(img.data), {
    raw: { width: img.width, height: img.height, channels: 3 },
  });
const perByte = (img: RgbImage, f: (v: number) => number): RgbImage => ({
  ...img,
  data: img.data.map((v) => Math.max(0, Math.min(255, Math.round(f(v))))),
});

/** Deterministic Gaussian noise (mulberry32 + Box-Muller). */
function addNoise(img: RgbImage, sigma: number): RgbImage {
  let s = 1;
  const rand = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return perByte(
    img,
    (v) =>
      v +
      sigma *
        Math.sqrt(-2 * Math.log(1 - rand())) *
        Math.cos(2 * Math.PI * rand()),
  );
}

/** Shifts right by `dx` pixels, repeating the left column. */
function shiftRight(img: RgbImage, dx: number): RgbImage {
  const { width: w, height: h } = img;
  const data = new Uint8Array(img.data.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + Math.max(0, x - dx)) * 3;
      data.set(img.data.subarray(i, i + 3), (y * w + x) * 3);
    }
  }
  return { ...img, data };
}

/** Degradation families, each from mild to strong. */
const FAMILIES: [string, (img: RgbImage) => Promise<RgbImage>][][] = [
  [0.75, 1, 2, 4].map((s) => [
    `blur ${s}`,
    (img) => decode(encode(img).blur(s)),
  ]),
  [2, 4, 8, 16].map((s) => [`noise ${s}`, async (img) => addNoise(img, s)]),
  [4, 8, 16, 32].map((o) => [
    `brightness +${o}`,
    async (img) => perByte(img, (v) => v + o),
  ]),
  [1, 2, 4].map((d) => [`shift ${d}`, async (img) => shiftRight(img, d)]),
  [90, 70, 50, 30, 10].map((q) => [
    `jpeg ${q}`,
    async (img) =>
      decode(sharp(await encode(img).jpeg({ quality: q }).toBuffer())),
  ]),
];

const ranks = (xs: number[]) => {
  const r = new Array<number>(xs.length);
  xs.map((x, i) => [x, i])
    .sort((a, b) => a[0] - b[0])
    .forEach(([, i], k) => (r[i] = k));
  return r;
};
const spearman = (a: number[], b: number[]) => {
  const [ra, rb] = [ranks(a), ranks(b)];
  const n = a.length;
  const d2 = ra.reduce((s, r, i) => s + (r - rb[i]) ** 2, 0);
  return 1 - (6 * d2) / (n * (n * n - 1));
};

describe("ssim against dssim", () => {
  it.skipIf(!hasDssim || !CAPTURES.every(existsSync))(
    "orders degradations of map captures like dssim (needs dssim on PATH and the repo's example screenshots)",
    { timeout: 60_000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "navara-ssim-"));
      const ours: number[] = [];
      const ref: number[] = [];
      try {
        for (const [k, file] of CAPTURES.entries()) {
          const base = await decode(sharp(file).resize(600));
          const orig = join(dir, `${k}.png`);
          await encode(base).png().toFile(orig);
          const paths: string[] = [];
          const dis: number[][] = [];
          for (const [f, family] of FAMILIES.entries()) {
            dis.push([]);
            for (const [j, [, degrade]] of family.entries()) {
              const img = await degrade(base);
              const p = join(dir, `${k}-${f}-${j}.png`);
              await encode(img).png().toFile(p);
              paths.push(p);
              dis[f].push(1 - compareImages(base, img).ssim);
            }
          }
          const out = execFileSync("dssim", [orig, ...paths], {
            encoding: "utf8",
          });
          const d = out
            .trim()
            .split("\n")
            .map((l) => Number(l.split(/\s+/)[0]));
          let at = 0;
          const flat = dis.flat();
          for (const family of dis) {
            const r = d.slice(at, (at += family.length));
            // Both grow strictly with the strength of each degradation.
            for (let j = 1; j < family.length; j++) {
              expect(family[j]).toBeGreaterThan(family[j - 1]);
              expect(r[j]).toBeGreaterThan(r[j - 1]);
            }
          }
          // Across families they differ in how much noise counts against a
          // brightness offset, hence a rank correlation, not equal ranks.
          expect(spearman(flat, d)).toBeGreaterThan(0.9);
          ours.push(...flat);
          ref.push(...d);
        }
        expect(spearman(ours, ref)).toBeGreaterThan(0.9);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
