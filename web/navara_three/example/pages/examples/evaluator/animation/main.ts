import ThreeView, { Color, ease } from "@navaramap/three";
import type { SelectiveBloomEffectDesc } from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";

import { addReadout } from "../../../../helpers/button";
import { LOCAL_DATASETS } from "../../../../helpers/constants";
import { initializeExample } from "../../../../helpers/initialize";
import { addPlayer } from "../../../../helpers/player";

const START = 1820;
const END = 2025;

const GLOW_COLOR = new Color().setStyle("#0091ff");
const GLOW = 1;
const RISE_MS = 1000;
const GLOW_MS = 2700;
const DURATION_MS = 14000;
// Playback time until the glow of a building finished in END has faded.
const PLAYBACK_MS = DURATION_MS + Math.max(GLOW_MS - RISE_MS, 0);
const HOLD_MS = 1600;

const yearToTime = (year: number) =>
  ((year - START) / (END - START)) * DURATION_MS;
const timeToYear = (time: number) =>
  START + (time / DURATION_MS) * (END - START);

const view = new ThreeView<DefaultDescriptions>({
  backgroundColor: new Color().setStyle("#0b0d12"),
});

const defaultPlugin = new DefaultPlugin();
view.addPlugin(defaultPlugin);
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);

await view.init();

view.globe.color = new Color().setStyle("#15181c");

view.atmosphere.date = new Date("2026-06-21T21:00:00Z");
view.addLight({ ambient: { intensity: 0.5 } });
view.addLight({ sun: { intensity: Math.PI } });

view.setCamera({
  lng: -73.9991,
  lat: 40.7224,
  distance: 5200,
  heading: 59,
  pitch: -17.5,
  roll: 0,
});
view.camera.fov = 28;

view.addLayer({ type: "terrain", ellipsoid: {} });

const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/papers-dark/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });

const bloom = view.addEffect<SelectiveBloomEffectDesc>({
  selectiveBloom: { strength: 0.6, radius: 0.4, threshold: 0 },
});

const buildings = view.addSource({
  type: "geojson",
  url: LOCAL_DATASETS.manhattanBuildings.url,
});
const layer = view.addLayer({
  type: "vector",
  source: buildings,
  polygon: {
    color: new Color().setStyle("#5b6577"),
    height: 0,
    extrudedHeight: 0,
    // A clamped layer re-bakes its tile textures on every frame of a transition.
    clampToGround: false,
    effectIds: [bloom.id],
  },
});

// The transitions run on the GPU, so the layer is evaluated again only when
// the playback starts, pauses or jumps.
let playing = true;
let anchor = 0;
let anchoredAt: number | undefined;
const playbackTime = () =>
  playing && anchoredAt !== undefined
    ? anchor + (performance.now() - anchoredAt)
    : anchor;
const moveTo = (time: number, play: boolean) => {
  anchor = time;
  anchoredAt = performance.now();
  playing = play;
  layer.forceUpdate();
};

layer.on("featureUpdated", ({ evaluator }) => {
  anchoredAt ??= performance.now();
  const now = playbackTime();
  evaluator.evaluate(
    ({ properties }) => {
      const height = properties?.["height"] as number;
      const start = yearToTime(properties?.["year"] as number) - RISE_MS;
      if (!playing) {
        // The values the transitions below show at `now`.
        const since = now - start;
        return {
          emissive: GLOW_COLOR,
          show: since >= 0,
          extrudedHeight: height * ease("quad-out", since / RISE_MS),
          emissiveIntensity:
            since < 0 ? 0 : GLOW * (1 - ease("cubic-out", since / GLOW_MS)),
        };
      }
      const delay = start - now;
      return {
        emissive: GLOW_COLOR,
        show: true,
        extrudedHeight: height,
        emissiveIntensity: 0,
        transition: {
          show: { duration: RISE_MS, delay, from: false },
          extrudedHeight: {
            duration: RISE_MS,
            delay,
            easing: "quad-out",
            from: 0,
          },
          emissiveIntensity: {
            duration: GLOW_MS,
            delay,
            easing: "cubic-out",
            from: GLOW,
          },
        },
      };
    },
    { filters: ["year", "height"] },
  );
});

const yearReadout = addReadout("Year");

const player = addPlayer({
  min: 0,
  max: PLAYBACK_MS,
  value: 0,
  playing,
  onToggle: (next) => moveTo(playbackTime(), next),
  onScrub: (time) => moveTo(time, playing),
});

const tick = () => {
  requestAnimationFrame(tick);
  const time = playbackTime();
  if (time > PLAYBACK_MS + HOLD_MS) moveTo(0, true);
  player.setValue(Math.min(time, PLAYBACK_MS));
  yearReadout.textContent = String(Math.min(Math.floor(timeToYear(time)), END));
};
requestAnimationFrame(tick);

view.attribution?.add([LOCAL_DATASETS.manhattanBuildings]);

initializeExample(view);
