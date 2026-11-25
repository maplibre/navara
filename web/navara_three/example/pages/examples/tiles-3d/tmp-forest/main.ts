import { MapLibreStylePlugin } from "@navaramap/maplibre-style";
import ThreeView, { type FeatureEvaluator } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import {
  DevtoolsPlugin,
  PersonViewPlugin,
  TileJsonPlugin,
} from "@navaramap/three-plugins";

import { addReadout, addSwitch } from "../../../../helpers/button";
import { atZoneTime } from "../../../../helpers/control";

import { createControlsHelp, watchFrameTime, type Mode } from "./controls";

// URL params:
//   ?models=island:2:16,fir_a:1:20   name:weight:size:values (values "+"-joined)
//     (default: the stylized trees of public/tmp-forest-models/make-trees.mjs)
//   &fill=4e8a3e  forest fill color under the trees
//   &speciesProperty=subclass  &wind=0.03  &animation=0  &noshadow  &hour=14
//   &shadow (shadows on; off by default)  &terrainZoom=15 (terrain max zoom)
//   &notrees (the forest fill only)  &nowood (no fill, no trees)
//   &osmZoom=17 (OSM raster max zoom)  &nofill (trees without the forest fill)
//   &depth=log (logarithmic depth instead of the reversed depth buffer)
// Models are read from public/tmp-forest-models/<name>.glb.
const params = new URLSearchParams(location.search);
const ASSETS = import.meta.env.BASE_URL;
const MODELS = `${ASSETS}tmp-forest-models`;

// A meadow by La Grande Cascade in the Bois de Boulogne, Paris, facing the
// forest edge 40 m to the east.
const START = { lng: 2.24019, lat: 48.86317, heading: 80 };

const view = new ThreeView<DefaultDescriptions>({
  shadow: false,
  animation: params.get("animation") !== "0",
  reversedDepthBuffer: params.get("depth") !== "log",
  // Coarser far tiles toward the horizon: a camera at fox height sees miles
  // of terrain, and each tile costs the engine time while the camera moves.
  dynamicSse: { density: 1e-3, sseFactor: 48 },
  lodFog: { density: 1e-3, sseFactor: 8 },
});
const defaultPlugin = new DefaultPlugin();
view.addPlugin(defaultPlugin);
const devtools = new DevtoolsPlugin();
view.addPlugin(devtools);
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);

const models = (
  params.get("models") ??
  "toon_round:4:14,toon_pine:3:16,toon_poplar:2:15,toon_autumn:1:13"
)
  .split(",")
  .map((entry) => {
    const [name, weight, size, values] = entry.split(":");
    return {
      url: `${MODELS}/${name}.glb`,
      weight: Number(weight || 1),
      ...(size ? { size: Number(size) } : {}),
      ...(values ? { values: values.split("+") } : {}),
    };
  });
const trees = {
  models,
  density: 300,
  wind: Number(params.get("wind") ?? 0.03),
  castShadow: !params.has("noshadow"),
  receiveShadow: true,
  ...(params.has("speciesProperty")
    ? { speciesProperty: params.get("speciesProperty") }
    : {}),
};

view.addPlugin(
  new MapLibreStylePlugin({
    version: 8,
    center: [START.lng, START.lat],
    zoom: 16,
    pitch: 70,
    sources: {
      osm: {
        type: "raster",
        tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
        tileSize: 256,
        maxzoom: Number(params.get("osmZoom") ?? 19),
        attribution: "© OpenStreetMap contributors",
      },
      openmaptiles: {
        type: "vector",
        url: "https://tiles.openfreemap.org/planet",
      },
    },
    layers: [
      { id: "osm", type: "raster", source: "osm" },
      ...(params.has("nowood") || params.has("nofill")
        ? []
        : [
            {
              id: "wood",
              type: "fill",
              source: "openmaptiles",
              "source-layer": "landcover",
              filter: ["==", ["get", "class"], "wood"],
              paint: { "fill-color": `#${params.get("fill") ?? "4e8a3e"}` },
              metadata: params.has("notrees") ? {} : { "navara:trees": trees },
            },
          ]),
    ],
  } as never),
);

const fox = new PersonViewPlugin({
  character: {
    modelUrl: `${ASSETS}glTF/Fox/Fox.glb`,
    animation: {
      idleClip: "Survey",
      walkClip: "Walk",
      dashClip: "Run",
      dashSpeed: 2,
      crossfadeDuration: 0.3,
    },
    modelRotationOffset: { x: Math.PI / 2, y: Math.PI, z: 0 },
    modelScale: 0.02,
    castShadow: true,
    receiveShadow: true,
  },
  collision: { mode: "ground" },
  moveSpeed: 3,
  dashSpeedMultiplier: 3,
  cameraDistance: 6,
  cameraPitch: 12,
  fpvHeightOffset: 0.5,
  startLng: START.lng,
  startLat: START.lat,
  startHeading: START.heading,
});
view.addPlugin(fox);

const pigeon = new PersonViewPlugin({
  character: {
    modelUrl: `${ASSETS}glTF/animated_bird_pigeon/scene.gltf`,
    animation: {
      idleClip: "BirdRig|Gliding",
      walkClip: "BirdRig|Flapping",
      dashClip: "BirdRig|Flapping",
      dashSpeed: 2,
      crossfadeDuration: 0.3,
    },
    modelRotationOffset: { x: -Math.PI / 2, y: 0, z: Math.PI },
    modelScale: 0.4,
    castShadow: true,
  },
  // The terrain is a floor 30 m down, above the tree tops.
  collision: { mode: "clamp", groundOffset: 30, alignToSlope: false },
  moveSpeed: 15,
  dashSpeedMultiplier: 4,
  altSpeed: 20,
  minAlt: 0,
  maxAlt: 3000,
  cameraDistance: 12,
  cameraPitch: 18,
  fpvHeightOffset: 0,
  fpvForwardOffset: 0.3,
  startLng: START.lng,
  startLat: START.lat,
  startHeading: START.heading,
});
view.addPlugin(pigeon);

await view.init();

const terrain = view.addSource({
  type: "quantized-mesh",
  url: "https://terrain.reearth.land/cesium-mesh/ellipsoid/{z}/{x}/{y}.terrain",
  maxZoom: Number(params.get("terrainZoom") ?? 18),
  minZoom: 2,
  requestVertexNormals: true,
});
view.addLayer({
  type: "terrain",
  source: terrain,
  terrain: { castShadow: true, receiveShadow: true },
});
if (params.has("nofill")) {
  // The trees without the draped forest fill under them.
  const openmaptiles = await tilejson.addSource({
    type: "vector-tile",
    url: "https://tiles.openfreemap.org/planet",
  });
  const woodTrees = view.addLayer({
    type: "vector",
    source: openmaptiles,
    sourceLayers: ["landcover"],
    trees,
  } as never);
  const showWood = ({ evaluator }: { evaluator: FeatureEvaluator }) => {
    evaluator.evaluate(({ properties }) => ({
      show: properties?.class === "wood",
    }));
  };
  woodTrees.on("featureCreated", showWood);
  woodTrees.on("featureUpdated", showWood);
}

const scene = defaultPlugin.addDefaultPhotorealScene();
scene.sun.update({ sun: { intensity: 1, castShadow: true } });
view.atmosphere.date = atZoneTime(
  view.atmosphere.date,
  Number(params.get("hour") ?? 14),
  0,
  "Europe/Paris",
);

view.attribution?.add([
  {
    attribution: "Re:Earth Terrain",
    attributionUrl: "https://terrain.reearth.land/",
  },
  {
    attribution: "OpenFreeMap © OpenMapTiles Data from OpenStreetMap",
    attributionUrl: "https://openfreemap.org/",
  },
  {
    attribution: "Trees: Poly Haven (CC0)",
    attributionUrl: "https://polyhaven.com/models/trees",
  },
  {
    attribution:
      "Fox by PixelMannen (CC0), rig & animation by tomkranis (CC BY 4.0)",
    attributionUrl:
      "https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/Fox",
  },
  {
    attribution: 'Based on "Animated Bird, Pigeon" by dudecon (CC BY 4.0)',
    attributionUrl:
      "https://sketchfab.com/3d-models/animated-bird-pigeon-797d27b68af3453e865149435df6aa30",
  },
]);

await fox.resolveStartHeight(terrain);
await pigeon.resolveStartHeight(terrain);

const controlsHelp = createControlsHelp();
const MODES: Mode[] = ["fox", "pigeon", "free"];
const LABELS = ["Fox", "Pigeon", "Free"];
let mode: Mode = "fox";
const setMode = (next: Mode) => {
  if (mode === "fox") fox.stop();
  if (mode === "pigeon") pigeon.stop();
  mode = next;
  if (next === "fox") fox.start();
  if (next === "pigeon") {
    // Take off above wherever the fox is.
    const { lng, lat, alt, heading } = fox.getState();
    pigeon.start();
    pigeon.teleport({ lng, lat, alt: alt + 40, heading });
  }
  controlsHelp.setMode(next);
};
addSwitch(LABELS, 0, (i) => setMode(MODES[i]));
// 1 / 2 / 3 press the matching switch button.
window.addEventListener("keydown", (e) => {
  const label = LABELS[["Digit1", "Digit2", "Digit3"].indexOf(e.code)];
  if (!label) return;
  [...document.querySelectorAll("button")]
    .find((b) => b.textContent === label)
    ?.click();
});

const frame = addReadout("Frame");
watchFrameTime((ms) => {
  frame.textContent = `${ms.toFixed(1)} ms`;
});

fox.start();

Object.assign(globalThis, {
  __view: view,
  __devtools: devtools,
  __scene: scene,
  fox,
  pigeon,
});
