import ThreeView, { Color } from "@navaramap/three";
import type {
  PolylineMeshDesc,
  SphereMeshDesc,
} from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";

import { addButton } from "../../../../helpers/button";
import { VECTOR_DATASETS } from "../../../../helpers/constants";
import { initializeExample } from "../../../../helpers/initialize";

import { pointAlong, route } from "./data";

const FADE_METERS = 120;
const SPEED = 60; // meters per second

const view = new ThreeView<DefaultDescriptions>();

view.addPlugin(new DefaultPlugin());
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);

await view.init();

view.atmosphere.date = new Date("2026-07-16T03:00:00Z");
view.addLight({ ambient: { intensity: 0.6 } });
view.addLight({ sun: { intensity: 1.8 } });

view.setCamera({
  lng: 135.7644,
  lat: 35.0052,
  distance: 1100,
  heading: 0,
  pitch: -48,
  roll: 0,
});

const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/grayscale/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });

const blue = new Color().setStyle("#0091ff");

const line = view.addMesh<PolylineMeshDesc>({
  polyline: {
    positions: route,
    width: 10,
    cap: "round",
    clampToGround: true,
  },
  lit: false,
});

const vehicle = view.addMesh<SphereMeshDesc>({
  sphere: { radius: 14, color: new Color().setStyle("#ff6b2c") },
  geodetic: route[0],
});

// `progress` runs from 0 to 1 over `lineLength` meters, so dividing meters by
// it places a stop at a distance along the line.
const drive = (meters: number) => {
  const progress = meters / line.ref.lineLength;
  const fadeEnd = Math.min(progress + FADE_METERS / line.ref.lineLength, 1);
  line.update({
    polyline: {
      // Before the first stop the line keeps its opacity 0, so the part
      // already driven disappears.
      gradient: [
        { progress, color: blue, opacity: 0 },
        { progress: fadeEnd, color: blue },
      ],
    },
  });
  vehicle.update({ geodetic: pointAlong(meters) });
};

let driven = 0;
let running = true;
let prevTime: number | undefined;

const step = (time: number) => {
  const elapsed =
    prevTime === undefined ? 0 : Math.min(time - prevTime, 100) / 1000;
  prevTime = time;
  if (running) {
    driven = (driven + SPEED * elapsed) % line.ref.lineLength;
    drive(driven);
  }
  requestAnimationFrame(step);
};
drive(driven);
requestAnimationFrame(step);

const pause = addButton("Pause");
pause.onclick = () => {
  running = !running;
  pause.textContent = running ? "Pause" : "Drive";
};

view.attribution?.add([
  {
    attribution: VECTOR_DATASETS.gsiExperimentalVector.attribution,
    attributionUrl: VECTOR_DATASETS.gsiExperimentalVector.attributionUrl,
  },
]);

initializeExample(view);
