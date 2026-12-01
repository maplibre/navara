import ThreeView, { Color } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";

import { initializeExample } from "../../../../helpers/initialize";

const BASE = new Color().setStyle("#d5d8de");
const HOVER = new Color().setStyle("#7fb2ff");
const SELECTED = new Color().setStyle("#ff6b2c");
const RISE_MS = 1200;
const HIGHLIGHT_MS = 250;

const view = new ThreeView<DefaultDescriptions>({
  backgroundColor: new Color().setStyle("#cccccc"),
});

const defaultPlugin = new DefaultPlugin();
view.addPlugin(defaultPlugin);
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);

await view.init();

view.atmosphere.date = new Date("2026-06-21T17:00:00Z");
view.addLight({ ambient: { intensity: 0.8 } });
view.addLight({ sun: { intensity: Math.PI } });

view.setCamera({
  lng: -87.6365,
  lat: 41.8705,
  distance: 2600,
  heading: 20,
  pitch: -24,
  roll: 0,
});

view.addLayer({ type: "terrain", ellipsoid: {} });

const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/papers-light/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });

const buildings = await tilejson.addSource({
  type: "vector-tile",
  url: "https://papers.reearth.land/overture_buildings/tilejson.json",
});
const layer = view.addLayer({
  type: "vector",
  source: buildings,
  sourceLayers: ["building"],
  polygon: {
    color: BASE,
    height: 0,
    extrudedHeight: 0,
    clampToGround: false,
  },
});

let hovered: number | undefined;
let selected: number | undefined;

layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(
    ({ batchId, properties }) => {
      // Tiles below zoom 14 carry no attributes: their buildings stay hidden
      // until a tile of zoom 14 replaces them.
      if (properties?.["id"] == null) return { show: false };
      const numFloors = properties["num_floors"] as number | undefined;
      return {
        extrudedHeight:
          (properties["height"] as number | undefined) ??
          (numFloors != null ? numFloors * 3.2 : 8),
        color:
          batchId === selected ? SELECTED : batchId === hovered ? HOVER : BASE,
        // A building entering the layer rises from the layer's height of 0.
        transition: {
          extrudedHeight: { duration: RISE_MS, easing: "cubic-out" },
          color: { duration: HIGHLIGHT_MS, easing: "cubic-out" },
        },
      };
    },
    { filters: ["id", "height", "num_floors"] },
  );
});

view.on("featureHover", (info) => {
  if (info?.batchId === hovered) return;
  layer.forceUpdate({ batchIds: [hovered, info?.batchId] });
  hovered = info?.batchId;
  view.canvas.style.cursor = info ? "pointer" : "";
});

view.on("featureClick", (info) => {
  if (info?.batchId === selected) return;
  layer.forceUpdate({ batchIds: [selected, info?.batchId] });
  selected = info?.batchId;
});

initializeExample(view);
