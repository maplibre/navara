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

import {
  FLOOD,
  HAZARD_COLORS,
  SATELLITE_TILEJSON,
  ARRIVAL_COLORS,
} from "./data";

// Simulated hours played per second.
const PLAY_SPEED = 4;
const START_HOURS = 24;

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
  FLOOD,
]);

const { sun } = defaultPlugin.addDefaultPhotorealScene();
sun.update({ sun: { shadowCascadeCount: 2, shadowFar: 1e4 } });
// The water reflects this sky.
view.addMesh<SkyMeshDesc>({ sky: { envMap: true } });
view.toneMappingExposure = 10;

view.setCamera({
  lng: 139.5988,
  lat: 35.8495,
  height: 600,
  heading: 0,
  pitch: -16,
  roll: 0,
});
view.atmosphere.date = new Date("2024-10-21T00:40:00Z");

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
    url: FLOOD.url,
    color: new Color().setStyle("#5a3f1c"),
    opacity: 0.98,
    shallowOpacity: 0.5,
    absorption: 0.6,
    // Keeps the surface visible from a camera under the water.
    doubleSide: true,
    // Shows the water where the terrain lies up to 2 m above the simulation's ground.
    showUnderground: 2,
  },
});
// Also emitted when a `colorBy` cannot be shown; the surface stays water then.
water.ref.on("error", (error) => console.error(error));

water.ref.on("load", (series) => {
  const start = series.times[0].getTime();
  const end = series.times[series.times.length - 1].getTime();
  const totalHours = (end - start) / 3_600_000;
  let hours = START_HOURS;
  const elapsed = addReadout("After the breach");
  const showHours = (next: number) => {
    hours = next;
    const frame = timeToFrame(series, start + hours * 3_600_000);
    water.update({ timeSeriesFlood: { frame } });
    elapsed.textContent = `${Math.round(hours)} h`;
  };
  showHours(START_HOURS);

  const colorings: { label: string; colorBy: TimeSeriesFloodColorBy | null }[] =
    [
      { label: "Water", colorBy: null },
      {
        label: "Depth",
        colorBy: {
          property: "depth",
          scale: {
            type: "threshold",
            breaks: [0.5, 3, 5, 10, 20],
            colors: HAZARD_COLORS.map((c) => new Color().setStyle(c)),
          },
        },
      },
      {
        // Hours from the breach until the water reached each cell.
        label: "Arrival",
        colorBy: {
          property: "arrival",
          scale: {
            type: "linear",
            stops: ARRIVAL_COLORS.map((c, i) => [
              (series.properties.arrival.high * i) /
                (ARRIVAL_COLORS.length - 1),
              new Color().setStyle(c),
            ]),
          },
        },
      },
    ];
  addSwitch(
    colorings.map((c) => c.label),
    0,
    (index) =>
      water.update({ timeSeriesFlood: { colorBy: colorings[index].colorBy } }),
  );

  let playing = false;
  const player = addPlayer({
    min: 0,
    max: totalHours,
    step: 0.1,
    value: hours,
    playing,
    onToggle: (next) => (playing = next),
    onScrub: showHours,
  });

  let prevTimestamp: number | undefined;
  const tick = (timestamp: number) => {
    requestAnimationFrame(tick);
    if (playing && prevTimestamp !== undefined) {
      const seconds = Math.min(timestamp - prevTimestamp, 100) / 1000;
      showHours((hours + seconds * PLAY_SPEED) % totalHours);
      player.setValue(hours);
    }
    prevTimestamp = timestamp;
  };
  requestAnimationFrame(tick);
});

initializeExample(view, [water]);
