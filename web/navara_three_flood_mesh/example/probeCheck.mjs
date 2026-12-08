// Checks the probe page (`probe.html`) of the flood mesh example:
//
// 1. Oracle: at every cell center whose neighbours show the same class, the
//    color the surface draws is the one the `colorBy` scale gives
//    `sampleTimeSeriesFlood`'s value there, for a category and a threshold
//    scale, interpolated and not, at frames 0, 1, 1.5, -1, the last + 3 and
//    "max". The scale is applied here, from the page's palette; the drawn
//    color is told apart by the nearest palette entry. The cells beside a
//    wet cell without a value are compared too: an interpolated color there
//    leaves that cell out and shows the cell's own value at its center.
// 2. Seen failing: the nearest-cell colors compared with the interpolated
//    sample (the sampler before `interpolate`) must disagree somewhere.
// 3. Cycle: deleting and adding the mesh five times gives the WebGL
//    textures and buffers back, logs no error, and no `load` follows a delete.
//
//   node example/probeCheck.mjs http://localhost:5343
//
// Exit: 0 pass, 1 findings, 2 nothing it could judge (no cell compared).
// test: none, a page check run by hand against a dev server (navara-page-testing).
/* global console, process, setTimeout, window */
import { launchBrowser, openPage } from "@navaramap/three-testing/node";
import sharp from "sharp";

const origin = process.argv[2] ?? "http://localhost:5343";
const findings = [];
const browser = await launchBrowser();
const opened = await openPage(browser, `${origin}/probe.html`, {
  waitFor: "probe",
  bench: { trackGlResources: true },
});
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

const settle = () =>
  probe(async (p) => {
    await p.actions.settle(20000);
    await p.render(3);
  });
await settle();
const palette = await probe((p) => p.actions.palette());
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const paletteRgb = Object.entries(palette).map(([name, hex]) => [
  name,
  rgb(hex),
]);

/** The colors of the scales, as the page defines them, applied here. */
const SCALES = {
  kind: (v) =>
    ({ 1: "red", 2: "green", 3: "blue", 4: "yellow" })[v] ?? "magenta",
  value: (v) => (v < 10 ? "red" : v < 20 ? "green" : "blue"),
};

/** The palette entry nearest the pixel, or `none` for the black globe. */
const classify = ([r, g, b]) => {
  if (r + g + b < 120) return "none";
  let best = "none";
  let distance = Infinity;
  for (const [name, [pr, pg, pb]] of paletteRgb) {
    // Hue only: tone mapping changes the brightness, not the dominant channels.
    const scale = Math.max(r, g, b) / 255;
    const d =
      (r - pr * scale) ** 2 + (g - pg * scale) ** 2 + (b - pb * scale) ** 2;
    if (d < distance) [best, distance] = [name, d];
  }
  return best;
};

const capture = async () => {
  const png = await page.screenshot();
  const { data, info } = await sharp(png)
    .raw()
    .toBuffer({ resolveWithObject: true });
  return ([x, y]) => {
    const i = (Math.round(y) * info.width + Math.round(x)) * info.channels;
    return [data[i], data[i + 1], data[i + 2]];
  };
};

const cells = await probe((p) => p.actions.cells());
const expectedAt = async (property, frame, interpolate) => {
  const out = new Map();
  for (const cell of cells) {
    const sample = await probe(
      (p, position, f, i) => p.actions.sample(position, f, i),
      { lng: cell.lng, lat: cell.lat },
      frame,
      interpolate,
    );
    let color = "none";
    if (sample?.wet) {
      const value = sample.properties[property];
      color = value === undefined ? "cyan" : SCALES[property](value);
    }
    out.set(`${cell.x},${cell.y}`, color);
  }
  return out;
};

const NEIGHBOURS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
/**
 * Cells whose 4-neighbours expect the same color, so a pixel off the center
 * cannot decide. A neighbour without a value (cyan) does not count: the
 * surface leaves it out of the interpolation, so a cell beside it shows its
 * own value at its center.
 */
const uniform = (expected, { x, y }) =>
  NEIGHBOURS.every(([dx, dy]) => {
    const neighbour = expected.get(`${x + dx},${y + dy}`);
    return (
      neighbour === undefined ||
      neighbour === "cyan" ||
      neighbour === expected.get(`${x},${y}`)
    );
  });
/** Whether a 4-neighbour of the cell has no value. */
const besideMissing = (expected, { x, y }) =>
  expected.get(`${x},${y}`) !== "cyan" &&
  NEIGHBOURS.some(([dx, dy]) => expected.get(`${x + dx},${y + dy}`) === "cyan");

let compared = 0;
/** Interpolated cells compared beside a cell without a value. */
let comparedBesideMissing = 0;
let plantedMismatches = 0;
const frames = [0, 1, 1.5, -1, 5, "max"];
for (const [property, interpolate] of [
  ["kind", false],
  ["value", true],
  ["value", false],
]) {
  for (const frame of frames) {
    await probe(
      (p, property, interpolate, frame) => {
        p.actions.setColorBy(property, interpolate);
        if (frame === "max") p.actions.setExtent("max");
        else {
          p.actions.setExtent("frame");
          p.actions.setFrame(frame);
        }
      },
      property,
      interpolate,
      frame,
    );
    await settle();
    const pixel = await capture();
    const expected = await expectedAt(property, frame, interpolate);
    const planted = interpolate
      ? undefined
      : await expectedAt(property, frame, true);
    for (const cell of cells) {
      const key = `${cell.x},${cell.y}`;
      const drawn = classify(pixel(cell.screen));
      if (planted && planted.get(key) !== drawn) plantedMismatches++;
      // The interpolated colors change across a cell's area.
      if (interpolate && !uniform(expected, cell)) continue;
      compared++;
      if (interpolate && besideMissing(expected, cell)) comparedBesideMissing++;
      if (drawn !== expected.get(key)) {
        findings.push(
          `${property} interpolate=${interpolate} frame=${frame} cell ${key}: drawn ${drawn}, sampled ${expected.get(key)}`,
        );
      }
    }
  }
}
if (comparedBesideMissing === 0) {
  findings.push(
    "no interpolated cell beside a missing value was compared: the fixture does not reach that case",
  );
}
if (plantedMismatches === 0) {
  findings.push(
    "the interpolated sample agrees with every nearest-cell color: the oracle cannot tell the samplers apart",
  );
}

// Cycle: the WebGL resources without the mesh, before and after five adds
// and deletes, each shown with a nearest-cell and an interpolated coloring.
const resources = () =>
  probe((p) => {
    const { textures, buffers } = p.gl();
    const memory = p.state().memory;
    return {
      textures: textures.reduce((n, t) => n + t.count, 0),
      buffers: buffers.count,
      geometries: memory.geometries,
      threeTextures: memory.textures,
    };
  });
const removed = () =>
  probe(async (p) => {
    p.actions.remove();
    await p.render(3);
  });
await removed();
const before = await resources();
for (let i = 0; i < 5; i++) {
  await probe(async (p) => {
    await p.actions.add();
    p.actions.setColorBy("kind", false);
    await p.render(2);
    p.actions.setColorBy("value", true);
    await p.render(2);
  });
  await removed();
}
const after = await resources();
if (JSON.stringify(after) !== JSON.stringify(before)) {
  findings.push(
    `resources after 5 delete/add cycles ${JSON.stringify(after)}, before ${JSON.stringify(before)}`,
  );
}
// Deleted while loading: no load may follow.
await probe((p) => p.actions.setColorBy("kind"));
await probe(async (p) => {
  await p.actions.add();
  p.actions.remove();
  void p.actions.add();
  p.actions.remove();
  await new Promise((resolve) => setTimeout(resolve, 2000));
});
const state = await probe((p) => p.state().page);
if (state.loadsAfterDelete !== 0) {
  findings.push(`${state.loadsAfterDelete} load event(s) after a delete`);
}
if (state.errors.length)
  findings.push(`page errors: ${state.errors.join("; ")}`);
const errors = opened.errors;
// Chunks without water are not written: their 404 is the format's, not a fault.
const failed = opened.failedRequests.filter(
  (line) => !/^404 GET .*\/probe\.zarr\//.test(line),
);
if (errors.length) findings.push(`console errors: ${errors.join("; ")}`);
if (failed.length) findings.push(`failed requests: ${failed.join("; ")}`);

console.log(
  JSON.stringify(
    {
      wasm: opened.wasm,
      compared,
      comparedBesideMissing,
      plantedMismatches,
      resources: { before, after },
      loads: state.loads,
      added: state.added,
      deleted: state.deleted,
      findings,
    },
    null,
    2,
  ),
);
await opened.close();
await browser.close();
process.exitCode = compared === 0 ? 2 : findings.length ? 1 : 0;
