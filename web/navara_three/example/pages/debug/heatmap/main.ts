import ThreeView, { JAPAN_GSI_ELEVATION_DECODER } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import type { FeatureCollection, Point } from "geojson";
import { Pane } from "tweakpane";

import { TERRAIN_DATASETS, TILE_DATASETS } from "../../../helpers/constants";

/**
 * A `heatmap` vector layer of random points around Mt. Fuji, with every
 * `HeatmapMaterial` field in the pane.
 *
 * What to look for:
 * - `radius` and `intensity` change the blobs live; `opacity` fades the
 *   colored density over the basemap; `weight` scales how fast the ramp is
 *   reached. The blob size is in screen pixels, so it keeps its size as the
 *   camera moves.
 * - `weight from mag` and `radius from mag` evaluate the kernels per feature
 *   from the `mag` property (a negative radius follows the layer's `radius`).
 * - The north and south clusters lie on opposite sides of the peak: from the
 *   "oblique" camera one of them hides behind the mountain, and its points
 *   add nothing to the density.
 * - `color ramp` swaps the ramp; "empty" clears it back to the default.
 * - `show` hides the layer.
 */

const FUJI = { lng: 138.7274, lat: 35.3606 };

/** Clusters: center, spread in degrees, number of points. */
const CLUSTERS = [
  { lng: FUJI.lng, lat: FUJI.lat + 0.1, spread: 0.02, count: 300 },
  { lng: FUJI.lng, lat: FUJI.lat - 0.1, spread: 0.02, count: 300 },
  { lng: FUJI.lng - 0.1, lat: FUJI.lat, spread: 0.01, count: 150 },
  { lng: FUJI.lng, lat: FUJI.lat, spread: 0.005, count: 40 },
];

/** mulberry32, so every load shows the same points. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const points = (): FeatureCollection<Point> => {
  const next = random(1);
  // Box-Muller
  const gauss = () =>
    Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  return {
    type: "FeatureCollection",
    features: CLUSTERS.flatMap(({ lng, lat, spread, count }) =>
      Array.from({ length: count }, () => ({
        type: "Feature" as const,
        properties: { mag: 1 + Math.floor(next() * 5) },
        geometry: {
          type: "Point" as const,
          coordinates: [lng + gauss() * spread, lat + gauss() * spread],
        },
      })),
    ),
  };
};

/** Flattened straight-alpha RGBA ramps, evenly spaced over density 0 to 1. */
const RAMPS: Record<string, number[] | undefined> = {
  "default (MapLibre)": undefined,
  fire: [
    0, 0, 0, 0, 0.5, 0, 0, 0.7, 1, 0.4, 0, 0.85, 1, 0.9, 0.2, 0.95, 1, 1, 1, 1,
  ],
  "blue to red": [0, 0, 1, 0.2, 0, 1, 1, 0.6, 1, 1, 0, 0.8, 1, 0, 0, 1],
  opaque: [0, 0, 0, 1, 1, 1, 1, 1],
  empty: [],
};

const params = {
  show: true,
  radius: 30,
  weight: 1,
  intensity: 1,
  opacity: 1,
  ramp: "default (MapLibre)",
  weightFromMag: false,
  radiusFromMag: false,
  /** Pixels of radius per unit of `mag` with `radiusFromMag`. */
  radiusPerMag: 10,
};

const view = new ThreeView<DefaultDescriptions>({ debug: true });
view.addPlugin(new DefaultPlugin());
await view.init();

view.addLayer({
  type: "terrain",
  source: view.addSource({
    type: "raster-dem",
    url: TERRAIN_DATASETS.gsi.url,
    elevationDecoder: JAPAN_GSI_ELEVATION_DECODER(),
    minZoom: 5,
    maxZoom: 14,
  }),
});
view.addLayer({
  type: "raster",
  source: view.addSource({
    type: "raster-tile",
    url: TILE_DATASETS.gsiSeamlessphoto.url,
    maxZoom: 18,
  }),
});

const materialOf = () => ({
  show: params.show,
  radius: params.radius,
  weight: params.weight,
  intensity: params.intensity,
  opacity: params.opacity,
  colorMap: RAMPS[params.ramp]
    ? new Float32Array(RAMPS[params.ramp] ?? [])
    : undefined,
});

const layer = view.addLayer({
  type: "vector",
  source: view.addSource({ type: "geojson", data: points() }),
  heatmap: materialOf(),
});
// An evaluator styles every feature once it styles any, so the per-feature
// switches return the material's own value when off.
const evaluateFeature = ({
  evaluator,
}: Parameters<Parameters<typeof layer.on<"featureCreated">>[1]>[0]) => {
  evaluator.evaluate(({ properties }) => {
    const mag = Number(properties?.["mag"]);
    return {
      radius: params.radiusFromMag ? mag * params.radiusPerMag : -1,
      weight: params.weightFromMag ? mag : params.weight,
    };
  });
};
layer.on("featureCreated", evaluateFeature);
layer.on("featureUpdated", evaluateFeature);

const apply = () => layer.update({ heatmap: materialOf() });
const reevaluate = () => {
  apply();
  layer.forceUpdate();
};

const CAMERA = {
  top: {
    ...FUJI,
    lat: FUJI.lat,
    height: 45_000,
    heading: 0,
    pitch: -90,
    roll: 0,
  },
  // From the north-west at a low angle, over the peak toward the south cluster.
  oblique: {
    lng: FUJI.lng,
    lat: FUJI.lat + 0.12,
    height: 9_000,
    heading: 180,
    pitch: -25,
    roll: 0,
  },
};
view.setCamera(CAMERA.top);

view.attribution?.add([TILE_DATASETS.gsiSeamlessphoto, TERRAIN_DATASETS.gsi]);

// ── Pane ────────────────────────────────────────────────────────────────────

const pane = new Pane({ title: "Heatmap" });
pane.addBinding(params, "show").on("change", apply);
pane
  .addBinding(params, "radius", { min: 0, max: 150, step: 1 })
  .on("change", reevaluate);
pane
  .addBinding(params, "weight", { min: 0, max: 5, step: 0.05 })
  .on("change", reevaluate);
pane
  .addBinding(params, "intensity", { min: 0, max: 10, step: 0.1 })
  .on("change", apply);
pane
  .addBinding(params, "opacity", { min: 0, max: 1, step: 0.01 })
  .on("change", apply);
pane
  .addBinding(params, "ramp", {
    label: "color ramp",
    options: Object.fromEntries(Object.keys(RAMPS).map((name) => [name, name])),
  })
  .on("change", apply);

const perFeature = pane.addFolder({ title: "per feature (mag 1-5)" });
perFeature
  .addBinding(params, "weightFromMag", { label: "weight from mag" })
  .on("change", reevaluate);
perFeature
  .addBinding(params, "radiusFromMag", { label: "radius from mag" })
  .on("change", reevaluate);
perFeature
  .addBinding(params, "radiusPerMag", {
    label: "px per mag",
    min: 1,
    max: 40,
    step: 1,
  })
  .on("change", reevaluate);

const cameraFolder = pane.addFolder({ title: "camera" });
cameraFolder
  .addButton({ title: "top" })
  .on("click", () => view.setCamera(CAMERA.top));
cameraFolder
  .addButton({ title: "oblique (south cluster behind the peak)" })
  .on("click", () => view.setCamera(CAMERA.oblique));
