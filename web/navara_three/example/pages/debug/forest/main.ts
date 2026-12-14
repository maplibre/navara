import { MapLibreStylePlugin } from "@navaramap/maplibre-style";
import ThreeView, { type Quality } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import {
  DevtoolsPlugin,
  PersonViewPlugin,
  TileJsonPlugin,
  TreesPlugin,
} from "@navaramap/three-plugins";

import {
  addCheckbox,
  addReadout,
  addSelect,
  addSwitch,
} from "../../../helpers/button";
import { atZoneTime } from "../../../helpers/control";

import { createControlsHelp, watchFrameTime, type Mode } from "./controls";

// URL params:
//   ?preset=0  the tree models (index into the Trees dropdown)
//   &models=oak_a:2:18,pine_a:1:24   name:weight:size:values (values "+"-joined,
//     default forest+wood); adds a "From URL" entry to the Trees dropdown
//   &fill=4e8a3e  forest fill color under the trees
//   &wind=0.03  &animation=0  &noshadow  &hour=14
//   &terrainZoom=15 (terrain max zoom)
//   &notrees (the forest fill only)  &nowood (no fill, no trees)
//   &modelProperty=subclass (the landcover property the models' values match)
//   &osmZoom=17 (OSM raster max zoom)  &nofill (trees without the forest fill)
//   &canopy (TreesPlugin's canopy fill, colored by the models, instead of &fill)
//   &streettrees  &streetlamps (start with the rows along streets on)
//   &lampHeading=0 (the lamps' heading from the street's direction)
//   &noimpostor (draw far street lamps in full instead of as impostors)
//   &depth=log (logarithmic depth instead of the reversed depth buffer)
//   &nodither (trees switch level and thin out at once, without dithering)
//   &quality=ultra (low, medium, high or ultra; the Quality dropdown)
// Trees are read from public/glTF/trees/<name>.glb (see its README); a name
// with a slash is a path under public/, e.g. tmp-forest-models/fir in &models
// for a model kept out of the repository.
const params = new URLSearchParams(location.search);
const QUALITIES = ["low", "medium", "high", "ultra"] as const;
let quality: Quality =
  QUALITIES.find((q) => q === params.get("quality")) ?? "ultra";
const ASSETS = import.meta.env.BASE_URL;
const urlOf = (name: string) =>
  name.includes("/")
    ? `${ASSETS}${name}.glb`
    : `${ASSETS}glTF/trees/${name}.glb`;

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
const treesPlugin = new TreesPlugin();
view.addPlugin(treesPlugin);

// The forest polygons are OpenMapTiles landcover with class "wood"; their
// `subclass` tells a managed forest (landuse=forest) from a natural wood
// (natural=wood). Every model lists the subclasses it grows in, so the trees
// layer reads all of landcover and grows nothing in grass, sand or farmland.
const FOREST = ["forest", "wood"];
type TreeModel = {
  url: string;
  weight: number;
  size?: number;
  values?: string[];
};
const model = (
  name: string,
  weight: number,
  size: number,
  values = FOREST,
): TreeModel => ({ url: urlOf(name), weight, size, values });

const PRESETS: { label: string; models: TreeModel[] }[] = [
  {
    label: "Mixed",
    models: [
      model("toon_round", 4, 14),
      model("toon_pine", 3, 16),
      model("toon_poplar", 2, 15),
      model("toon_autumn", 1, 13),
    ],
  },
  { label: "Pines", models: [model("toon_pine", 1, 16)] },
  { label: "Round", models: [model("toon_round", 1, 14)] },
  { label: "Poplars", models: [model("toon_poplar", 1, 15)] },
  {
    label: "Autumn",
    models: [model("toon_autumn", 3, 13), model("toon_round", 1, 14)],
  },
  {
    // Chosen by the polygon's metadata: pines in managed forests, broadleaf
    // trees in natural woods, and small round bushes in scrub.
    label: "By land type",
    models: [
      model("toon_pine", 3, 16, ["forest"]),
      model("toon_poplar", 1, 15, ["forest"]),
      model("toon_round", 3, 14, ["wood"]),
      model("toon_autumn", 1, 13, ["wood"]),
      model("toon_round", 1, 3, ["scrub"]),
    ],
  },
  {
    // EZ-Tree presets with levels of detail (see public/glTF/trees).
    label: "Realistic",
    models: [
      model("oak_a", 2, 18),
      model("oak_b", 2, 20),
      model("pine_a", 2, 24),
      model("pine_b", 1, 22),
      model("aspen_a", 1, 20),
      model("ash_a", 1, 19),
    ],
  },
];
const urlModels = params.get("models");
if (urlModels) {
  PRESETS.unshift({
    label: "From URL",
    models: urlModels.split(",").map((entry) => {
      const [name, weight, size, values] = entry.split(":");
      return {
        url: urlOf(name),
        weight: Number(weight || 1),
        ...(size ? { size: Number(size) } : {}),
        values: values ? values.split("+") : FOREST,
      };
    }),
  });
}

const treesOf = (models: TreeModel[]) => ({
  models,
  modelProperty: params.get("modelProperty") ?? "subclass",
  density: 300,
  wind: Number(params.get("wind") ?? 0.03),
  dither: !params.has("nodither"),
  quality,
  castShadow: !params.has("noshadow"),
  receiveShadow: true,
});

const showFill =
  !params.has("nowood") && !params.has("nofill") && !params.has("canopy");
const showTrees = !params.has("nowood") && !params.has("notrees");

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
      ...(showFill
        ? [
            {
              id: "wood",
              type: "fill",
              source: "openmaptiles",
              "source-layer": "landcover",
              filter: ["==", ["get", "class"], "wood"],
              paint: { "fill-color": `#${params.get("fill") ?? "4e8a3e"}` },
            },
          ]
        : []),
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
// The trees are their own layer: which models a tile draws is fixed when the
// tile is built, so switching models replaces the layer.
const openmaptiles = await tilejson.addSource({
  type: "vector-tile",
  url: "https://tiles.openfreemap.org/planet",
});
let preset = Math.max(
  0,
  Math.min(Math.trunc(Number(params.get("preset"))) || 0, PRESETS.length - 1),
);
const addTrees = () =>
  treesPlugin.addLayer({
    source: openmaptiles,
    sourceLayers: ["landcover"],
    trees: treesOf(PRESETS[preset].models),
    canopy: params.has("canopy"),
  });
let forest = showTrees ? addTrees() : undefined;

// Along lines, instances stand `spacing` meters apart, in a row `offsets`
// meters beside the line (negative: left of it). `density: 0` keeps the
// polygons of the transportation layer (squares, piers) empty.
const STREETS = ["minor", "tertiary", "secondary", "primary"];
const addStreetTrees = () =>
  treesPlugin.addLayer({
    source: openmaptiles,
    sourceLayers: ["transportation"],
    trees: {
      modelProperty: "class",
      models: [{ url: urlOf("toon_round"), values: STREETS, size: 9 }],
      density: 0,
      spacing: 12,
      offsets: [-8, 8],
      wind: Number(params.get("wind") ?? 0.03),
      castShadow: !params.has("noshadow"),
      receiveShadow: true,
    },
  }).trees;
let streetTreesLayer = params.has("streettrees") ? addStreetTrees() : undefined;

// One row on the right of the line. `heading` turns each lamp from the
// line's direction, the same on every street: at 0 the model faces along
// the line, and this one's arm (its +X axis) reaches over the street.
const addStreetLamps = () =>
  view.addLayer({
    type: "vector",
    source: openmaptiles,
    sourceLayers: ["transportation"],
    scatter: {
      modelProperty: "class",
      models: [
        {
          url: `${ASSETS}glTF/Lantern/Lantern.glb`,
          values: [...STREETS, "service", "path"],
        },
      ],
      density: 0,
      spacing: 25,
      offsets: [5],
      heading: Number(params.get("lampHeading") ?? 0),
      size: 5,
      impostor: !params.has("noimpostor"),
      castShadow: !params.has("noshadow"),
      receiveShadow: true,
    },
  } as never);
let streetLampsLayer = params.has("streetlamps") ? addStreetLamps() : undefined;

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
    attribution: "Lantern by Microsoft & Frank Galligan (CC0)",
    attributionUrl:
      "https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/Lantern",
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

if (showTrees) {
  addSelect(
    "Trees",
    PRESETS.map((p) => p.label),
    preset,
    (index) => {
      preset = index;
      forest?.trees.delete();
      forest?.canopy?.delete();
      forest = addTrees();
    },
  );
  addSelect("Quality", [...QUALITIES], QUALITIES.indexOf(quality), (index) => {
    quality = QUALITIES[index];
    forest?.trees.update({ type: "vector", scatter: { quality } });
  });
}

addCheckbox("Street trees", streetTreesLayer !== undefined, (on) => {
  streetTreesLayer?.delete();
  streetTreesLayer = on ? addStreetTrees() : undefined;
});
addCheckbox("Street lamps", streetLampsLayer !== undefined, (on) => {
  streetLampsLayer?.delete();
  streetLampsLayer = on ? addStreetLamps() : undefined;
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
