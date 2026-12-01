import ThreeView, { Color } from "@navaramap/three";
import type {
  LightProbeDesc,
  SSAOEffectDesc,
} from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { CZMLPlugin, TileJsonPlugin } from "@navaramap/three-plugins";

import { addReadout } from "../../../../helpers/button";
import { CZML_DATASETS } from "../../../../helpers/constants";
import { initializeExample } from "../../../../helpers/initialize";
import { addPlayer } from "../../../../helpers/player";

const SAMPLE_MS = 600;
const HOLD_MS = 4000;
const DRIFT = 4;

const view = new ThreeView<DefaultDescriptions>({
  backgroundColor: new Color().setStyle("#05070b"),
});

const defaultPlugin = new DefaultPlugin();
view.addPlugin(defaultPlugin);
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);
const czml = new CZMLPlugin();
view.addPlugin(czml);

await view.init();

view.globe.color = new Color().setStyle("#15181c");

// Only the constant spherical-harmonics term is set, so the globe is lit
// evenly from every direction and the SSAO below shades the gaps between the
// columns.
view.addLight<LightProbeDesc>({
  lightProbe: {
    intensity: 3,
    coefficients: [[1, 1, 1], ...Array.from({ length: 8 }, () => [0, 0, 0])],
  },
});
// In meters, about the width of one 2° grid cell of the CZML.
view.addEffect<SSAOEffectDesc>({
  ssao: { intensity: 3, radius: 300_000, quality: "High" },
});

const camera = {
  lng: -30,
  lat: 30,
  height: 0,
  distance: 15_000_000,
  heading: 0,
  pitch: -90,
  roll: 0,
};
view.setCamera(camera);

const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/papers-dark/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });

const doc = await czml.load({ url: CZML_DATASETS.gistempWarming.url });
// The layers build their features after the load resolves, and the first
// frame drawing them can take long (shader compilation); the playback starts
// after that frame, so it does not run ahead of what is shown.
await Promise.all(
  doc.layers.map(
    (layer) =>
      new Promise<void>((resolve) =>
        layer.once("featureCreated", () => resolve()),
      ),
  ),
);
await new Promise<void>((resolve) => view.once("postRender", () => resolve()));
const last = doc.times.length - 1;
const play = () => {
  if (doc.sample === last) doc.setSample(0);
  doc.play({ sampleDuration: SAMPLE_MS });
};
play();

const yearReadout = addReadout("Year");

let playing = true;
let endedAt: number | undefined;

const player = addPlayer({
  min: 0,
  max: last,
  step: 0.01,
  value: 0,
  playing: true,
  onToggle: (next) => {
    playing = next;
    if (playing) play();
    else doc.pause();
  },
  onScrub: (sample) => doc.setSample(sample),
});

let drifting = true;
view.on("pointerdown", () => {
  drifting = false;
});

let previous = performance.now();
const tick = (time: number) => {
  requestAnimationFrame(tick);
  const elapsed = Math.min(time - previous, 100);
  previous = time;
  if (drifting) {
    camera.lng += (DRIFT * elapsed) / 1000;
    view.setCamera(camera);
  }
  // The document's clock range is CLAMPED, so the playback stops on the last
  // sample.
  if (playing && !doc.playing) {
    endedAt ??= time;
    if (time - endedAt > HOLD_MS) {
      endedAt = undefined;
      play();
    }
  }
  player.setValue(doc.sample ?? 0);
  yearReadout.textContent = String(doc.time?.getUTCFullYear() ?? "—");
};
requestAnimationFrame(tick);

view.attribution?.add([CZML_DATASETS.gistempWarming]);

initializeExample(view);
