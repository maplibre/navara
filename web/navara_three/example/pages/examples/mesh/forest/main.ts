import ThreeView, {
  Color,
  TERRARIUM_ELEVATION_DECODER,
} from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin, TreesPlugin } from "@navaramap/three-plugins";

import { initializeExample } from "../../../../helpers/initialize";

const ASSETS = import.meta.env.BASE_URL; // "/examples/" on navara.world

const view = new ThreeView<DefaultDescriptions>({
  backgroundColor: new Color().setStyle("#dddddd"),
});

const defaultPlugin = new DefaultPlugin();
view.addPlugin(defaultPlugin);
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);
const trees = new TreesPlugin();
view.addPlugin(trees);

await view.init();

view.atmosphere.date = new Date("2026-07-16T09:00:00Z");
view.addLight({ ambient: { intensity: 0.6 } });
view.addLight({ sun: { intensity: 1.8 } });

view.setCamera({
  lng: 8.098,
  lat: 47.868,
  height: 1100,
  distance: 450,
  heading: 70,
  pitch: -30,
  roll: 0,
});

const dem = view.addSource({
  type: "raster-dem",
  url: "https://terrain.reearth.land/terrarium/elevation/{z}/{x}/{y}.png",
  elevationDecoder: TERRARIUM_ELEVATION_DECODER(),
  tileSize: 512,
  maxZoom: 15,
});
view.addLayer({ type: "terrain", source: dem });

const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/grayscale/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });

const tiles = await tilejson.addSource({
  type: "vector-tile",
  url: "https://tiles.openfreemap.org/planet",
});

// Trees grow in the forest polygons of OpenMapTiles `landcover`: each model
// lists the `class` values it is placed in, so grass and farmland stay empty.
trees.addLayer({
  source: tiles,
  sourceLayers: ["landcover"],
  trees: {
    modelProperty: "class",
    models: [
      { url: `${ASSETS}glTF/trees/toon_pine.glb`, values: ["wood"], size: 18 },
      { url: `${ASSETS}glTF/trees/toon_round.glb`, values: ["wood"] },
    ],
    // Trees switch level at once, never drawn half faded.
    dither: false,
  },
});

view.attribution?.add([
  {
    attribution: "OpenFreeMap © OpenMapTiles Data from OpenStreetMap",
    attributionUrl: "https://openfreemap.org/",
  },
  {
    attribution: "Re:Earth Terrain",
    attributionUrl: "https://terrain.reearth.land/",
  },
  {
    attribution: "© Mapterhorn",
    attributionUrl: "https://mapterhorn.com/attribution",
  },
]);

initializeExample(view);
