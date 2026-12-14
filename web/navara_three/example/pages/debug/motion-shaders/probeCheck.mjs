// Checks the probe page `debug/motion-shaders` on the GPU: every three
// material a mesh is drawn with, and the docs' minimal ShaderMaterial, moved
// by a `sampledPositions` motion, on the evaluation pass and on the
// per-vertex path (`?direct=1`):
//
// 1. Every `ShaderLib` entry is a material the page selects or one it lists,
//    with the reason, as drawn by no moved mesh, so a new entry fails here.
// 2. No program fails to compile or link, and the page logs no error and no
//    failed request. The programs three last drew the boxes' material and the
//    shadow pass's depth material with are both the motion's, and each
//    evaluates per vertex exactly on `?direct=1`.
// 3. A material the motion accepts draws one box per object: the pixels that
//    differ from the empty view form exactly 3 blobs, each longer east-west
//    than north-south and centred within half a box width of where its box
//    must be (the page computes that from its data and the camera, not from
//    the motion). Each box is moved ahead of its object by the instance's own
//    `instanceMatrix`, so a lost instance matrix or a wrong heading shows.
//    Advancing the time by half the samples moves each blob there.
// 4. `shadow` draws only where a shadow falls, so only (2) holds for it; the
//    motion refuses `points`, `dashed` and `sprite`, which no InstancedMesh
//    is drawn with, and the check expects that refusal. Where the shadow
//    falls is not compared: the boxes are captured with the shadows off, and
//    the page shows them for a person to judge.
//
//   node example/pages/debug/motion-shaders/probeCheck.mjs <origin>/examples [<dir for the captures>]
//
// <origin> defaults to http://localhost:5173, where `pnpm dev` starts.
// Exit: 0 pass, 1 findings, 2 a usage or tool error, or nothing it could
// judge (no blob compared, or a view that never went idle).
//
// Faults planted by hand, each seen failing here (exit 1), on both paths:
// - the translation of `nvr_motionModelViewMatrix` set to zero in
//   `instanceMotion.ts`: every drawn material places no box (3);
// - a GLSL syntax error in the motion's setup: a shader error for every
//   material, `shadow` and `minimal` included (2);
// - `setTime` not updating the motion: every drawn material's boxes stay
//   where they were (3);
// - `* own` dropped from `nvr_motionInstanceMatrix`: every box is drawn at
//   its object instead of ahead of it (3);
// - `castShadow` off on the boxes: the shadow pass draws nothing (2);
// - the page's `?direct=1` override removed: the per-vertex run finds
//   programs that do not evaluate per vertex (2).
//
// test: none, a page check run by hand against a dev server (navara-page-testing).
/* global console, process, window */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { launchBrowser, openPage } from "@navaramap/three-testing/node";
import sharp from "sharp";

const [originArg, shots, ...extra] = process.argv.slice(2);
if (extra.length > 0 || [originArg, shots].some((a) => a?.startsWith("-"))) {
  console.error(
    "usage: probeCheck.mjs [<origin>/examples] [<dir for the captures>]",
  );
  process.exit(2);
}
const origin = originArg ?? "http://localhost:5173/examples";
if (shots) mkdirSync(shots, { recursive: true });
const DRAWN_ONLY_WHERE_SHADOWED = new Set(["shadow"]);
const REFUSED = new Set(["points", "dashed", "sprite"]);
const REFUSAL =
  /which is neither a mesh material of three nor a ShaderMaterial/;
/** A channel that differs by more than this from the empty view is drawn. */
const THRESHOLD = 24;
/** Blobs smaller than this are noise at the edge of a box. */
const MIN_BLOB = 30;
/** A box is 3 times longer than wide; seen from above, at least this. */
const MIN_ASPECT = 2;

const findings = [];
let compared = 0;
let notRun = 0;

async function capture(page, name) {
  const png = await page.screenshot();
  if (shots && name) writeFileSync(join(shots, `${name}.png`), png);
  const { data, info } = await sharp(png)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** Connected groups of pixels that differ from `base`: centroid and extent. */
function blobs(image, base) {
  const { width, height, data } = image;
  const differs = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    for (let c = 0; c < 3; c++) {
      if (Math.abs(data[i * 3 + c] - base.data[i * 3 + c]) > THRESHOLD) {
        differs[i] = 1;
      }
    }
  }
  const seen = new Uint8Array(width * height);
  const found = [];
  for (let start = 0; start < differs.length; start++) {
    if (!differs[start] || seen[start]) continue;
    const stack = [start];
    seen[start] = 1;
    const blob = {
      n: 0,
      x: 0,
      y: 0,
      minX: width,
      maxX: 0,
      minY: height,
      maxY: 0,
    };
    while (stack.length > 0) {
      const i = stack.pop();
      const x = i % width;
      const y = (i - x) / width;
      blob.n++;
      blob.x += x;
      blob.y += y;
      blob.minX = Math.min(blob.minX, x);
      blob.maxX = Math.max(blob.maxX, x);
      blob.minY = Math.min(blob.minY, y);
      blob.maxY = Math.max(blob.maxY, y);
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const j = ny * width + nx;
        if (differs[j] && !seen[j]) {
          seen[j] = 1;
          stack.push(j);
        }
      }
    }
    if (blob.n < MIN_BLOB) continue;
    blob.x /= blob.n;
    blob.y /= blob.n;
    found.push(blob);
  }
  return found;
}

/** Each expected place's nearest blob, and how far it is. */
function match(found, expected) {
  return expected.map((e) => {
    let best;
    for (const b of found) {
      const d = Math.hypot(b.x - e.x, b.y - e.y);
      if (!best || d < best.d) best = { ...b, d };
    }
    return { id: e.id, expected: e, blob: best };
  });
}

async function checkPath(browser, direct) {
  const path = `direct=${direct}`;
  const opened = await openPage(
    browser,
    `${origin}/debug-motion-shaders?direct=${direct}`,
    { waitFor: "probe" },
  );
  const { page } = opened;
  const probe = (expression, ...args) =>
    page.evaluate(
      ([source, values]) =>
        new Function("probe", "args", `return (${source})(probe, ...args)`)(
          window.__navaraProbe,
          values,
        ),
      [expression.toString(), args],
    );
  const settle = async () => {
    const idle = await probe((p) => p.actions.settle(20000));
    await probe((p) => p.render(3));
    return idle;
  };
  const pageState = () => probe((p) => p.state().page);

  try {
    const first = await pageState();
    for (const key of first.shaderLib) {
      if (!first.materials.includes(key) && !(key in first.notTargets)) {
        findings.push(
          `${path}: ShaderLib.${key} is neither selected nor listed`,
        );
      }
    }

    // Still, seen straight down, without the page's panel, marks or shadows
    // on the ground, which would change pixels other than the boxes'.
    await probe((p) => {
      p.actions.setPlaying(false);
      p.actions.showPanel(false);
      p.actions.showExpected(false);
      p.actions.topView();
      p.actions.setShadow(false);
      p.actions.select(null);
    });
    if (!(await settle())) {
      notRun++;
      console.log(`${path}: not run, the empty view never went idle`);
      return;
    }
    const base = await capture(page, `${path.replace("=", "-")}-empty`);

    for (const name of first.materials) {
      const label = `${path} ${name}`;
      await probe(
        (p, n, t) => {
          p.actions.setTime(t);
          p.actions.setShadow(true);
          p.actions.select(n);
        },
        name,
        first.times.t0,
      );
      const idle = await settle();
      const state = await pageState();
      if (!idle || !state) {
        notRun++;
        console.log(`${label}: not run, the view never went idle`);
        continue;
      }
      if (state.shaderErrors.length > 0) {
        findings.push(
          `${label}: shader error\n${state.shaderErrors.join("\n")}`,
        );
      }
      if (REFUSED.has(name)) {
        if (!REFUSAL.test(state.refusal)) {
          findings.push(
            `${label}: expected the motion to refuse it, got "${state.refusal}"`,
          );
        } else {
          console.log(`${label}: refused as expected`);
        }
        continue;
      }
      if (state.refusal) {
        findings.push(`${label}: refused: ${state.refusal}`);
        continue;
      }
      for (const [pass, program] of Object.entries(state.programs)) {
        if (!program?.moved) {
          findings.push(
            `${label}: the ${pass} pass ${program ? "drew an unmoved program" : "drew nothing"}`,
          );
        } else if (program.direct !== (direct === "1")) {
          findings.push(
            `${label}: the ${pass} pass ${direct === "1" ? "does not evaluate" : "evaluates"} per vertex`,
          );
        }
      }
      // The programs stay current; the captures need the ground unshadowed.
      await probe((p) => p.actions.setShadow(false));
      if (DRAWN_ONLY_WHERE_SHADOWED.has(name)) {
        console.log(`${label}: compiled, drawing not compared`);
        continue;
      }

      const checkAt = async (time, previous) => {
        await probe((p, t) => p.actions.setTime(t), time);
        if (!(await settle())) {
          notRun++;
          console.log(`${label} at ${time}: not run, never went idle`);
          return undefined;
        }
        const expected = await probe((p) => p.actions.expected());
        const found = blobs(
          await capture(page, `${label.replace(/[ =]/g, "-")}-${time}`),
          base,
        );
        // Half a box width, in pixels at the objects' distance.
        const [a, b] = expected;
        const tolerance =
          (Math.hypot(a.x - b.x, a.y - b.y) / state.box.spacing) *
          (state.box.width / 2);
        if (found.length !== expected.length) {
          findings.push(
            `${label} at ${time}: ${found.length} blobs, expected ${expected.length}`,
          );
        }
        const matched = match(found, expected);
        for (const m of matched) {
          compared++;
          if (!m.blob || m.blob.d > tolerance) {
            findings.push(
              `${label} at ${time}: ${m.id} drawn ${m.blob ? `${m.blob.d.toFixed(1)} px` : "nowhere"} from its place (tolerance ${tolerance.toFixed(1)} px)`,
            );
            continue;
          }
          const aspect =
            (m.blob.maxX - m.blob.minX + 1) / (m.blob.maxY - m.blob.minY + 1);
          if (aspect < MIN_ASPECT) {
            findings.push(
              `${label} at ${time}: ${m.id} is ${aspect.toFixed(2)} times as wide as tall, not longer east-west`,
            );
          }
          const before = previous?.find((p) => p.id === m.id);
          if (before?.blob) {
            const moved = Math.hypot(
              m.blob.x - before.blob.x,
              m.blob.y - before.blob.y,
            );
            const should = Math.hypot(
              m.expected.x - before.expected.x,
              m.expected.y - before.expected.y,
            );
            if (Math.abs(moved - should) > tolerance) {
              findings.push(
                `${label}: ${m.id} moved ${moved.toFixed(1)} px, expected ${should.toFixed(1)} px`,
              );
            }
          }
        }
        return matched;
      };
      const atStart = await checkAt(first.times.t0);
      if (!atStart) continue;
      await checkAt((first.times.t0 + first.times.t1) / 2, atStart);
      console.log(`${label}: compared ${atStart.length} objects at 2 times`);
    }
  } finally {
    if (opened.errors.length > 0) {
      findings.push(`${path}: page errors\n${opened.errors.join("\n")}`);
    }
    if (opened.failedRequests.length > 0) {
      findings.push(
        `${path}: failed requests\n${opened.failedRequests.join("\n")}`,
      );
    }
    await opened.close();
  }
}

try {
  const browser = await launchBrowser();
  try {
    for (const direct of ["0", "1"]) await checkPath(browser, direct);
  } finally {
    await browser.close();
  }
} catch (error) {
  console.error(`motion-shaders: could not run: ${error?.stack ?? error}`);
  process.exit(2);
}

for (const finding of findings) console.log(`finding ${finding}`);
console.log(
  `motion-shaders: ${compared} placements compared, ${notRun} not run, ${findings.length} findings`,
);
process.exit(findings.length > 0 ? 1 : compared === 0 || notRun > 0 ? 2 : 0);
