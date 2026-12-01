import ThreeView, { Color } from "@navaramap/three";
import type {
  GLTFModelDesc,
  UnderwaterFogEffectDesc,
} from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { Vector3 } from "three";

import { addButton, addSlider } from "../../../../helpers/button";
import {
  TERRAIN_DATASETS,
  TILE_DATASETS,
  TILES_3D_DATASETS,
} from "../../../../helpers/constants";
import { initializeExample } from "../../../../helpers/initialize";

const ASSETS = import.meta.env.BASE_URL; // "/examples/" on navara.world

// Shibuya scramble crossing: the street's height above the ellipsoid, a
// person at its centre and the eye 6 m south of them, facing north.
const STREET = 51.8;
const PERSON = { lng: 139.7005, lat: 35.6595 };
const EYE = { lng: 139.7005, lat: 35.65944 };
// The flooded blocks around the crossing; the water is a thin slab whose top
// is the water level.
const FLOOD = { west: 139.699, east: 139.702, south: 35.658, north: 35.661 };
const SLAB_THICKNESS = 0.2;
const START_DEPTH = 2;
const EXPOSURE = 10;

const view = new ThreeView<DefaultDescriptions>();

const defaultPlugin = new DefaultPlugin();
view.addPlugin(defaultPlugin);

await view.init();

// The idle animation only advances while the view keeps rendering.
view.animation = true;
view.toneMappingExposure = EXPOSURE;
view.atmosphere.date = new Date("2026-07-16T03:00:00Z");
defaultPlugin.addDefaultPhotorealScene();
// The water surface, seen from below, reflects this sky.
view.addMesh({ sky: { envMap: true } });

// Eye height on the street, facing the person.
const resetCamera = () => {
  view.setCamera({
    ...EYE,
    height: STREET + 1.6,
    heading: 0,
    pitch: 5,
    roll: 0,
  });
};
resetCamera();

const terrain = view.addSource({
  type: "quantized-mesh",
  url: TERRAIN_DATASETS.reearthQuantizedMesh.url,
  maxZoom: 18,
});
view.addLayer({ type: "terrain", source: terrain });

const imagery = view.addSource({
  type: "raster-tile",
  url: TILE_DATASETS.gsiSeamlessphoto.url,
  maxZoom: 18,
});
view.addLayer({ type: "raster", source: imagery });

const buildings = view.addSource({
  type: "3d-tiles",
  url: TILES_3D_DATASETS.plateauShibuya.url,
});
view.addLayer({
  type: "3d-tiles",
  source: buildings,
  model: {
    color: new Color().setStyle("#ffffff"),
    metalness: 0,
    roughness: 0.5,
  },
});

const person = view.addMesh<GLTFModelDesc>({
  gltfModel: {
    url: `${ASSETS}glTF/Soldier/Soldier.glb`,
    animationEnabled: true,
    animationActiveClip: "Idle",
    animationAutoPlay: true,
  },
  geodetic: { ...PERSON, heading: 0, heightReference: "terrain" },
});

const water = view.addSource({
  type: "geojson",
  data: {
    type: "Feature",
    properties: null,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [FLOOD.west, FLOOD.north],
          [FLOOD.west, FLOOD.south],
          [FLOOD.east, FLOOD.south],
          [FLOOD.east, FLOOD.north],
          [FLOOD.west, FLOOD.north],
        ],
      ],
    },
  },
});
const flood = view.addLayer({
  type: "vector",
  source: water,
  polygon: {
    color: new Color().setStyle("#2d7a86"),
    height: STREET + START_DEPTH - SLAB_THICKNESS,
    extrudedHeight: SLAB_THICKNESS,
    clampToGround: false,
    water: true,
    waveStrength: 3,
  },
});

// Fog colours are light before tone mapping: divided by the exposure, they
// show as given.
const fogColor = (style: string) => {
  const color = new Color().setStyle(style);
  color.raw.multiplyScalar(1 / EXPOSURE);
  return color;
};

// Clear sea water: red goes first, so the view sinks into blue-green with
// distance. Half strength per column keeps a 2 m flood see-through for a few
// metres.
const fog = view.addEffect<UnderwaterFogEffectDesc>({
  underwaterFog: {
    waterLevel: STREET + START_DEPTH,
    waterStrength: new Vector3(1, 0.65, 0.45),
    waterFalloff: 0.5,
    color: fogColor("#2d7a86"),
  },
});

// The water rises around the camera, which stays at eye height.
addSlider(
  "Water depth",
  { min: 0, max: 12, value: START_DEPTH, step: 0.1, unit: "m" },
  (depth) => {
    const level = STREET + depth;
    flood.update({ polygon: { height: level - SLAB_THICKNESS } });
    fog.update({ underwaterFog: { waterLevel: level } });
  },
);

addButton("Reset camera", resetCamera);

view.attribution?.add([
  TERRAIN_DATASETS.reearthQuantizedMesh,
  TILE_DATASETS.gsiSeamlessphoto,
  TILES_3D_DATASETS.plateauShibuya,
]);

initializeExample(view, [person]);
