import ThreeView, {
  Color,
  geodeticToVector3,
  type MeshHandle,
} from "@navaramap/three";
import type {
  InstancedGltfModelMeshDesc,
  SampledPositionMotionDesc,
  SampledPositionObject,
} from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { CZMLPlugin } from "@navaramap/three-plugins";
import type { WebGLRenderer } from "three";
import { Pane } from "tweakpane";

import { TILE_DATASETS } from "../../../helpers/constants";

import { ChunklessMeshDesc, type ChunklessConfig } from "./chunklessTarget";

type Descriptions = DefaultDescriptions | { mesh: ChunklessConfig };

const ASSETS = import.meta.env.BASE_URL;
const params = new URLSearchParams(location.search);
const COUNT = Number(params.get("n") ?? 2000);
const START = Date.UTC(2026, 0, 1, 0, 0, 0);
const HOUR = 3_600_000;
const KINDS = ["car", "lantern", "walker"] as const;
/** The mesh that draws the walkers. */
const TARGET = params.get("target") ?? "points";
const CASE = params.get("case");
const ORANGE = new Color().setStyle("#ff5a36");
const YELLOW = new Color().setStyle("#ffd400");

/** Object `i` circles the station once per hour, sampled every 5 minutes. */
function makeObjects(): SampledPositionObject[] {
  const objects: SampledPositionObject[] = [];
  for (let i = 0; i < COUNT; i++) {
    const radius = 0.002 + (0.01 * ((i * 7919) % 1000)) / 1000;
    const phase = (i * 2.399963) % (Math.PI * 2);
    const times: number[] = [];
    const positions: number[] = [];
    for (let k = 0; k <= 12; k++) {
      const a = phase + (k / 12) * Math.PI * 2;
      times.push(START + (k / 12) * HOUR + (i % 60) * 60_000);
      positions.push(
        139.767125 + radius * Math.cos(a),
        35.681236 + radius * 0.8 * Math.sin(a),
        5,
      );
    }
    objects.push({
      id: `object-${i}`,
      times,
      positions,
      properties: { kind: KINDS[i % 3], index: i },
      color: i % 5 === 0 ? ORANGE : undefined,
    });
  }
  if (CASE === "long-span") {
    // Samples a year before the others move the epoch back a year, so the
    // others' times are about 3.2e7 s from it.
    const yearAgo = START - 365 * 24 * HOUR;
    objects.push({
      id: "epoch-anchor",
      times: [yearAgo, yearAgo + HOUR],
      positions: [139.767, 35.681, 5, 139.768, 35.681, 5],
      properties: { kind: "walker" },
    });
  }
  return objects;
}

const run = async () => {
  const view = new ThreeView<Descriptions>({
    shadow: true,
    useNormal: true,
  });
  const defaultPlugin = new DefaultPlugin();
  view.addPlugin(defaultPlugin);
  const czml = new CZMLPlugin();
  view.addPlugin(czml);
  await view.init();
  view.registerMesh("chunkless", ChunklessMeshDesc);
  if (params.get("direct") === "1") {
    // Debug only: the view keeps its renderer private.
    const renderer = (view as unknown as { _renderer: WebGLRenderer })
      ._renderer;
    const extensions = renderer.extensions;
    const has = extensions.has.bind(extensions);
    extensions.has = (name: string) =>
      name === "EXT_color_buffer_float" ? false : has(name);
  }
  const scene = defaultPlugin.addDefaultPhotorealScene();
  scene.sun.update({ sun: { castShadow: true, shadowFar: 2000 } });
  view.atmosphere.date = new Date("2026-01-01T06:00:00Z");

  const osm = view.addSource({
    type: "raster-tile",
    url: TILE_DATASETS.openstreetmap.url,
    maxZoom: 18,
  });
  view.addLayer({ type: "raster", source: osm });
  // The bare globe shows shadows only as a terrain layer with
  // `receiveShadow`, lit with the normals of `useNormal`.
  view.addLayer({ type: "terrain", ellipsoid: { receiveShadow: true } });
  view.setCamera({
    lng: 139.7671,
    lat: 35.6655,
    height: 1500,
    heading: 0,
    pitch: -40,
    roll: 0,
  });

  const czmlUrl = params.get("czml");
  if (czmlUrl) {
    // A CZML document instead of the generated objects, paused at its start.
    const doc = await czml.load({ url: czmlUrl });
    const b = doc.bounds;
    if (b) {
      view.setCamera({
        lng: (b.west + b.east) / 2,
        lat: (b.south + b.north) / 2 - 0.012,
        height: 1500,
        heading: 0,
        pitch: -45,
        roll: 0,
      });
    }
    Object.assign(window, { movingObjects: { view, doc } });
    return;
  }

  const state = {
    time: START + HOUR / 2,
    playing: true,
    speed: 60,
    picked: "",
  };
  const objects = makeObjects();
  const walkers = addWalkers(view, objects.length);
  const cars = view.addMesh<InstancedGltfModelMeshDesc>({
    gltfModels: {
      url: `${ASSETS}glTF/car/scene.gltf`,
      castShadow: true,
      motionInstance: { scale: { x: 1.2, y: 1.2, z: 1.2 } },
      minimumPixelSize: 24,
    },
    pickable: true,
  });
  const lanterns = view.addMesh<InstancedGltfModelMeshDesc>({
    gltfModels: {
      url: `${ASSETS}glTF/Lantern/Lantern.glb`,
      castShadow: true,
      motionInstance: { scale: { x: 0.5, y: 0.5, z: 0.5 } },
      minimumPixelSize: 24,
    },
    pickable: true,
  });
  const handle = view.addMotion<SampledPositionMotionDesc>({
    sampledPositions: { objects, time: state.time },
    targets: [
      { mesh: cars, filter: ({ properties }) => properties.kind === "car" },
      {
        mesh: lanterns,
        filter: ({ properties }) => properties.kind === "lantern",
      },
      {
        mesh: walkers,
        filter: ({ properties }) => properties.kind === "walker",
      },
    ],
  });

  view.on("featureClick", (info) => {
    state.picked = info ? String(info.featureId ?? "") : "";
    pane.refresh();
  });

  let last = performance.now();
  view.on("preUpdate", () => {
    const now = performance.now();
    if (state.playing) {
      state.time += (now - last) * state.speed;
      if (state.time > START + 2 * HOUR) state.time = START;
      handle.update({ sampledPositions: { time: state.time } });
    }
    last = now;
  });

  const pane = new Pane({ title: "Moving objects" });
  pane.addBinding(state, "playing");
  pane.addBinding(state, "speed", { min: 0, max: 600 });
  pane
    .addBinding(state, "time", {
      min: START,
      max: START + 2 * HOUR,
      step: 1000,
    })
    .on("change", () =>
      handle.update({ sampledPositions: { time: state.time } }),
    );
  pane.addBinding(state, "picked", { readonly: true });

  /** CSS pixel position of object `id` now, for probes. */
  const screenOf = (id: string) => {
    const p = handle.ref.getPosition(id);
    if (!p) return undefined;
    const v = geodeticToVector3(p).project(view.camera.raw);
    return {
      x: ((v.x + 1) / 2) * view.canvas.clientWidth,
      y: ((1 - v.y) / 2) * view.canvas.clientHeight,
    };
  };
  Object.assign(window, {
    movingObjects: {
      view,
      handle,
      meshes: { cars, lanterns, walkers },
      state,
      START,
      HOUR,
      screenOf,
    },
  });
};

/** The mesh of `?target=` that draws the walkers, out of `count` objects. */
function addWalkers(view: ThreeView<Descriptions>, count: number): MeshHandle {
  switch (TARGET) {
    case "chunkless":
      return view.addMesh<ChunklessMeshDesc>({
        chunkless: { capacity: count },
      });
    case "spheres":
      return view.addMesh({
        spheres: {
          color: YELLOW,
          castShadow: true,
          motionInstance: { radius: 2, position: { x: 0, y: 2, z: 0 } },
          minimumPixelSize: 6,
        },
        pickable: true,
      });
    case "boxes":
      return view.addMesh({
        boxes: {
          color: YELLOW,
          castShadow: true,
          // Longer ahead (+Z), so the heading shows.
          motionInstance: {
            width: 2,
            height: 2,
            depth: 6,
            position: { x: 0, y: 1, z: 0 },
          },
          minimumPixelSize: 6,
        },
        pickable: true,
      });
    case "cylinders":
      return view.addMesh({
        cylinders: {
          color: YELLOW,
          castShadow: true,
          motionInstance: {
            radius: 1,
            height: 6,
            position: { x: 0, y: 3, z: 0 },
          },
          minimumPixelSize: 6,
        },
        pickable: true,
      });
    case "planes":
      return view.addMesh({
        planes: {
          color: YELLOW,
          motionInstance: {
            width: 4,
            height: 4,
            position: { x: 0, y: 2, z: 0 },
          },
          minimumPixelSize: 6,
        },
        pickable: true,
      });
    default:
      return view.addMesh({
        points: { color: YELLOW, pixelSize: 8 },
        pickable: true,
      });
  }
}

run();
