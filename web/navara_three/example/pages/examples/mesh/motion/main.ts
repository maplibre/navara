import ThreeView, { Color, type MotionObject } from "@navaramap/three";
import type {
  InstancedGltfModelMeshDesc,
  SampledPositionMotionDesc,
} from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";

import { addButton } from "../../../../helpers/button";
import { LOCAL_DATASETS, MOTION_DATASETS } from "../../../../helpers/constants";
import { initializeExample } from "../../../../helpers/initialize";

import { WALK_GROUPS, loadTraffic } from "./data";

const view = new ThreeView<DefaultDescriptions>();

const defaultPlugin = new DefaultPlugin();
view.addPlugin(defaultPlugin);
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);

await view.init();

view.atmosphere.date = new Date("2026-07-16T05:00:00Z");
view.addLight({ ambient: { intensity: 0.5 } });
view.addLight({ sun: { intensity: 2, applyColor: true } });

view.setCamera({
  lng: 139.7634,
  lat: 35.68179,
  height: 85,
  heading: 94,
  pitch: -17,
  roll: 0,
});
view.camera.fov = 30;

const terrain = view.addSource({
  type: "quantized-mesh",
  url: "https://terrain.reearth.land/cesium-mesh/ellipsoid/{z}/{x}/{y}.terrain",
  maxZoom: 18,
});
view.addLayer({ type: "terrain", source: terrain });

const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/papers-light/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });

for (const url of [
  "https://assets.cms.plateau.reearth.io/assets/db/070026-aa27-431b-8d53-7cc6b03244f8/13101_chiyoda-ku_pref_2023_citygml_1_op_bldg_3dtiles_13101_chiyoda-ku_lod2_no_texture/tileset.json",
  "https://assets.cms.plateau.reearth.io/assets/4c/f2436a-e2be-40e2-83da-f1781f36e30b/13102_chuo-ku_pref_2023_citygml_1_op_bldg_3dtiles_13102_chuo-ku_lod2_no_texture/tileset.json",
]) {
  view.addLayer({
    type: "3d-tiles",
    source: view.addSource({ type: "3d-tiles", url }),
    model: { color: new Color().setHex(0xffffff), metalness: 0, roughness: 1 },
  });
}

const traffic = await loadTraffic(MOTION_DATASETS.marunouchiTraffic.url);

// The meshes that draw the moving objects; a motion places their instances.
const cars = view.addMesh<InstancedGltfModelMeshDesc>({
  gltfModels: { url: LOCAL_DATASETS.carGLB.url },
});
const buses = view.addMesh<InstancedGltfModelMeshDesc>({
  gltfModels: { url: LOCAL_DATASETS.busGLB.url },
});
// One mesh per group of people, each playing the walk a quarter of a stride
// after the one before, so that the crowd does not step in time.
const people = Array.from({ length: WALK_GROUPS }, (_, group) =>
  view.addMesh<InstancedGltfModelMeshDesc>({
    gltfModels: {
      url: LOCAL_DATASETS.personGLB.url,
      animationActiveClip: `walk${group}`,
      animationAutoPlay: true,
    },
  }),
);

const motion = view.addMotion<SampledPositionMotionDesc>({
  sampledPositions: { objects: traffic.objects, time: traffic.epochMs },
  targets: [
    { mesh: cars, filter: ({ properties }) => properties.kind === "car" },
    { mesh: buses, filter: ({ properties }) => properties.kind === "bus" },
    ...people.map((mesh, group) => ({
      mesh,
      filter: ({ properties }: MotionObject) => properties.group === group,
    })),
  ],
});

let playing = true;
let elapsed = 0;
let previous: number | undefined;
// Every frame, before the view decides whether to render it, so the update
// below is drawn in the same frame.
view.on("preUpdate", (now) => {
  if (playing && previous !== undefined) {
    elapsed = (elapsed + Math.min(now - previous, 100)) % traffic.durationMs;
    // Moves every car, bus and person on the GPU.
    motion.update({ sampledPositions: { time: traffic.epochMs + elapsed } });
  }
  previous = now;
});

const button = addButton("Pause", () => {
  playing = !playing;
  // The walk is the meshes' own animation: stop it with the motion.
  for (const mesh of people) {
    mesh.update({ gltfModels: { animationSpeed: playing ? 1 : 0 } });
  }
  button.textContent = playing ? "Pause" : "Play";
});

view.attribution?.add([
  MOTION_DATASETS.marunouchiTraffic,
  {
    attribution:
      "3D City Model (Project PLATEAU) Chiyoda Ward (FY2023) - MLIT PLATEAU",
    attributionUrl:
      "https://www.geospatial.jp/ckan/dataset/plateau-13101-chiyoda-ku-2023",
  },
  {
    attribution:
      "3D City Model (Project PLATEAU) Chuo Ward (FY2023) - MLIT PLATEAU",
    attributionUrl:
      "https://www.geospatial.jp/ckan/dataset/plateau-13102-chuo-ku-2023",
  },
  {
    attribution: "© Re:Earth Terrain",
    attributionUrl: "https://terrain.reearth.land/",
  },
]);

initializeExample(view, [cars, buses, ...people]);
