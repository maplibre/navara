import ThreeView, { Color } from "@navaramap/three";
import type {
  GLTFModelDesc,
  PolylineMeshDesc,
} from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";

import { addButton } from "../../../../helpers/button";
import { initializeExample } from "../../../../helpers/initialize";

import { poseAlong, route } from "./data";

const ASSETS = import.meta.env.BASE_URL; // "/examples/" on navara.world
const HIGHLIGHT_METERS = 1500;
// A step between two stops at one progress moves along the line one ramp
// texel at a time (30 m on this line), so the step to the route's blue is
// spread over a few texels to move smoothly.
const EDGE_METERS = 80;
const SPEED = 120; // meters per second
// Scaled up so the car reads from a camera kilometers away. The model is 12.2
// units long, its nose 6.4 units ahead of its origin and its wheels 1.4 below.
const CAR_SCALE = 10;
// The highlight starts one car length ahead of the nose.
const HEAD_METERS = (6.4 + 12.2) * CAR_SCALE;

const view = new ThreeView<DefaultDescriptions>();

view.addPlugin(new DefaultPlugin());
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);

await view.init();

view.atmosphere.date = new Date("2026-07-16T06:00:00Z");
view.addLight({ ambient: { intensity: 1.2 } });
view.addLight({ sun: { intensity: 2 } });
view.globe.color = new Color().setStyle("#15181c");

view.setCamera({
  lng: 139.5231,
  lat: 36.7334,
  height: 1000,
  distance: 2600,
  heading: 0,
  pitch: -42,
  roll: 0,
});
view.camera.fov = 35;

const terrain = view.addSource({
  type: "quantized-mesh",
  url: "https://terrain.reearth.land/cesium-mesh/ellipsoid/{z}/{x}/{y}.terrain",
  maxZoom: 18,
  requestVertexNormals: true,
});
view.addLayer({ type: "terrain", source: terrain });

const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/papers-dark/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });

const passed = new Color().setStyle("#3c4655");
const cyan = new Color().setStyle("#4fd8ff");
const white = new Color().setStyle("#ffffff");
const active = new Color().setStyle("#1a73e8");

const line = view.addMesh<PolylineMeshDesc>({
  polyline: {
    geojson: route,
    width: 7,
    cap: "round",
    clampToGround: true,
  },
  lit: false,
});

const car = view.addMesh<GLTFModelDesc>({
  gltfModel: { url: `${ASSETS}glTF/car/scene.gltf` },
  geodetic: {
    ...poseAlong(0),
    height: 1.4 * CAR_SCALE,
    heightReference: "terrain",
    scale: CAR_SCALE,
  },
});

// `progress` runs from 0 to 1 over `lineLength` meters, so dividing meters by
// it places a stop at a distance along the line.
const drive = (meters: number) => {
  const length = line.ref.lineLength;
  const head = Math.min((meters + HEAD_METERS) / length, 1);
  const edge = Math.min(head + EDGE_METERS / length, 1);
  const tail = Math.max(head - HIGHLIGHT_METERS / length, 0);
  line.update({
    polyline: {
      // Brightest just ahead of the car, fading over the road just driven.
      // The line keeps the first stop's color before it and the last one's
      // after it: the road passed stays muted, the road ahead the route's blue.
      gradient: [
        { progress: tail, color: passed, opacity: 0.6 },
        { progress: (tail + head) / 2, color: cyan, opacity: 0.9 },
        { progress: head, color: white },
        { progress: edge, color: active },
      ],
    },
  });
  car.update({ geodetic: poseAlong(meters) });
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
    attribution: "© OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright",
  },
  {
    attribution: "© Re:Earth Terrain",
    attributionUrl: "https://terrain.reearth.land/",
  },
  {
    attribution: "Classic Muscle car by Lexyc16 (CC BY 4.0)",
    attributionUrl:
      "https://sketchfab.com/3d-models/classic-muscle-car-641efc889e5f4543bae51d0922e6f4b3",
  },
]);

initializeExample(view, [car]);
