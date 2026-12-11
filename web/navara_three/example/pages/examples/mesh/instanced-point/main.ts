import ThreeView, { Color, geodeticToVector3 } from "@navaramap/three";
import type {
  InstancedPointMeshDesc,
  PointChildConfig,
} from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";

import { addReadout } from "../../../../helpers/button";
import { GEOJSON_DATASETS } from "../../../../helpers/constants";
import { initializeExample } from "../../../../helpers/initialize";

import { loadCities } from "./data";

const SELECTED = new Color().setStyle("#ff6b2c");

const view = new ThreeView<DefaultDescriptions>({
  backgroundColor: new Color().setStyle("#000000"),
});

const defaultPlugin = new DefaultPlugin();
view.addPlugin(defaultPlugin);
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);

await view.init();

view.setCamera({
  lng: 128,
  lat: 24,
  height: 7_000_000,
  heading: 0,
  pitch: -90,
  roll: 0,
});

const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/papers-dark/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });
view.globe.color = new Color().setStyle("#15181c");

const cities = await loadCities(GEOJSON_DATASETS.worldCities.url);

// Positions are ECEF meters; a child's own color wins over `color`.
const toChildren = (selected: number): PointChildConfig[] =>
  cities.map(({ lng, lat }, i) => {
    const p = geodeticToVector3({ lng, lat, height: 0 });
    return {
      position: { x: p.x, y: p.y, z: p.z },
      color: i === selected ? SELECTED : undefined,
    };
  });

let selected = cities.findIndex(({ name }) => name === "Taipei");

const points = view.addMesh<InstancedPointMeshDesc>({
  points: {
    color: new Color().setStyle("#0091ff"),
    pixelSize: 10,
    children: toChildren(selected),
  },
  pickable: true,
});

const city = addReadout("City", cities[selected]?.name);

view.on("featureHover", (info) => {
  const hit = info && points.ref.batchIds.includes(info.batchId);
  view.canvas.style.cursor = hit ? "pointer" : "";
});

// A pick reports the point's batch id, in the order of `children`.
view.on("featureClick", (info) => {
  selected = info ? points.ref.batchIds.indexOf(info.batchId) : -1;
  city.textContent = cities[selected]?.name ?? "—";
  points.update({ points: { children: toChildren(selected) } });
});

view.attribution?.add([GEOJSON_DATASETS.worldCities]);

initializeExample(view);
