import ThreeView, { Color } from "@navaramap/three";
import type { SkyMeshDesc } from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import {
  TimeSeriesFloodMeshDesc,
  timeToFrame,
  type TimeSeriesFloodColorBy,
  type TimeSeriesFloodMeshConfig,
} from "@navaramap/three-flood-mesh";
import { TileJsonPlugin } from "@navaramap/three-plugins";

import { addReadout, addSwitch } from "../../../../helpers/button";
import {
  TERRAIN_DATASETS,
  TILE_DATASETS,
  TILES_3D_DATASETS,
} from "../../../../helpers/constants";
import { initializeExample } from "../../../../helpers/initialize";
import { addPlayer } from "../../../../helpers/player";

import { SATELLITE_TILEJSON, SCENARIOS, TURBO } from "./data";

const params = new URLSearchParams(location.search);
const keys = Object.keys(SCENARIOS) as (keyof typeof SCENARIOS)[];
const key = keys.find((k) => k === params.get("scenario")) ?? keys[0];
const scenario = SCENARIOS[key];

const view = new ThreeView<
  DefaultDescriptions | { mesh: TimeSeriesFloodMeshConfig }
>({ shadow: true, animation: true });

const defaultPlugin = new DefaultPlugin();
view.addPlugin(defaultPlugin);
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);

await view.init();
view.registerMesh("timeSeriesFlood", TimeSeriesFloodMeshDesc);

// Shown while the data loads, and if any of it fails.
view.attribution?.add([
  TERRAIN_DATASETS.reearthQuantizedMesh,
  TILE_DATASETS.gsiSeamlessphoto,
  TILES_3D_DATASETS.reearthBuildings,
  scenario,
]);

// A mesh draws one series: the page loads again with the other scenario.
addSwitch(
  keys.map((k) => SCENARIOS[k].label),
  keys.indexOf(key),
  (index) => {
    params.set("scenario", keys[index]);
    location.replace(`?${params}`);
  },
);

const { sun } = defaultPlugin.addDefaultPhotorealScene();
sun.update({ sun: { shadowCascadeCount: 2, shadowFar: 1e4 } });
// The water reflects this sky.
view.addMesh<SkyMeshDesc>({ sky: { envMap: true } });
view.toneMappingExposure = 10;

view.setCamera({ ...scenario.camera, roll: 0 });
// About 10 am local solar time at the camera.
view.atmosphere.date = new Date(
  Date.UTC(2024, 9, 21, 10) - (scenario.camera.lng / 15) * 3_600_000,
);

const terrain = view.addSource({
  type: "quantized-mesh",
  url: TERRAIN_DATASETS.reearthQuantizedMesh.url,
  maxZoom: 18,
  requestVertexNormals: true,
  requestWaterMask: true,
});
view.addLayer({
  type: "terrain",
  source: terrain,
  terrain: { castShadow: true, receiveShadow: true },
});

const satellite = await tilejson.addSource({
  type: "raster-tile",
  url: SATELLITE_TILEJSON,
});
view.addLayer({ type: "raster", source: satellite });
const photo = view.addSource({
  type: "raster-tile",
  url: TILE_DATASETS.gsiSeamlessphoto.url,
  minZoom: 9,
  maxZoom: 18,
});
view.addLayer({ type: "raster", source: photo });

const buildings = view.addSource({
  type: "3d-tiles",
  url: TILES_3D_DATASETS.reearthBuildings.url,
});
view.addLayer({
  type: "3d-tiles",
  source: buildings,
  model: {
    color: new Color().setStyle("#ffffff"),
    metalness: 0,
    roughness: 1,
    castShadow: true,
    receiveShadow: true,
  },
});

// The mesh loads the Zarr group in a worker and holds every step on the GPU;
// a fractional frame blends two steps.
const water = view.addMesh<TimeSeriesFloodMeshDesc>({
  timeSeriesFlood: {
    url: scenario.url,
    color: new Color().setStyle(scenario.waterColor),
    opacity: 0.98,
    shallowOpacity: 0.5,
    absorption: 0.6,
    // Keeps the surface visible from a camera under the water.
    doubleSide: true,
    // Shows the water where the terrain lies up to 2 m above the simulation's ground.
    showUnderground: 2,
  },
});
const elapsed = addReadout(scenario.since, "Loading 0%");
water.ref.on("progress", (fraction) => {
  elapsed.textContent = `Loading ${Math.round(fraction * 100)}%`;
});
let loaded = false;
water.ref.on("error", (error) => {
  console.error(error);
  // After the load, a `colorBy` that cannot be shown; the surface stays water.
  if (!loaded) elapsed.textContent = "Failed to load";
});

water.ref.on("load", (series) => {
  loaded = true;
  const origin = Date.parse(scenario.origin);
  const minutesOf = (time: Date) => (time.getTime() - origin) / 60_000;
  const first = minutesOf(series.times[0]);
  const last = minutesOf(series.times[series.times.length - 1]);
  let minutes = scenario.start;
  const showMinutes = (next: number) => {
    minutes = next;
    const frame = timeToFrame(series, origin + minutes * 60_000);
    water.update({ timeSeriesFlood: { frame } });
    elapsed.textContent =
      minutes < 120
        ? `${Math.round(minutes)} min`
        : `${Math.round(minutes / 60)} h`;
  };
  showMinutes(scenario.start);

  // A gradient over the property's range, leaving its outliers out.
  const heatmap = (
    property: string,
    colors: string[],
  ): TimeSeriesFloodColorBy => ({
    property,
    scale: {
      type: "linear",
      stops: colors.map((c, i) => [
        (series.properties[property].high * i) / (colors.length - 1),
        new Color().setStyle(c),
      ]),
    },
    // Nothing where the value is missing, such as the sea of a tsunami that
    // stores no depth there, so the terrain's own water shows.
    missing: null,
  });
  const colorings: { label: string; colorBy: TimeSeriesFloodColorBy | null }[] =
    [
      { label: "Water", colorBy: null },
      { label: "Depth", colorBy: heatmap("depth", TURBO) },
      // Hours from the first step until the water reached each cell; red first.
      { label: "Arrival", colorBy: heatmap("arrival", [...TURBO].reverse()) },
    ];
  // Derived from the flow velocity, for a series that has one.
  if (series.properties.speed) {
    colorings.push({ label: "Speed", colorBy: heatmap("speed", TURBO) });
  }
  addSwitch(
    colorings.map((c) => c.label),
    0,
    (index) =>
      water.update({ timeSeriesFlood: { colorBy: colorings[index].colorBy } }),
  );

  let playing = false;
  const player = addPlayer({
    min: first,
    max: last,
    step: 0.1,
    value: minutes,
    playing,
    onToggle: (next) => (playing = next),
    onScrub: showMinutes,
  });

  let prevTimestamp: number | undefined;
  const tick = (timestamp: number) => {
    requestAnimationFrame(tick);
    if (playing && prevTimestamp !== undefined) {
      const seconds = Math.min(timestamp - prevTimestamp, 100) / 1000;
      const next = minutes + seconds * scenario.playSpeed;
      showMinutes(next > last ? first : next);
      player.setValue(minutes);
    }
    prevTimestamp = timestamp;
  };
  requestAnimationFrame(tick);
});

initializeExample(view, [water]);
