import ThreeView from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";

import { addReadout } from "../../../helpers/button";

const view = new ThreeView<DefaultDescriptions>();

const defaultPlugin = new DefaultPlugin();
view.addPlugin(defaultPlugin);
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);

await view.init();

view.atmosphere.date = new Date("2026-05-20T15:00:00Z");
view.addLight({ ambient: { intensity: 0.6 } });
view.addLight({ sun: { intensity: 1.8 } });

view.setCamera({
  lng: 2.3105,
  lat: 48.8565,
  distance: 600,
  heading: 300,
  pitch: -30,
  roll: 0,
});

const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/grayscale/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });

// Built by `navara-scatter-tiles` from the street trees of Paris 7e: one tree
// model per genus group, scaled to each tree's measured height.
const trees = view.addSource({
  type: "3d-tiles",
  url: "https://assets.cms.reearth.io/assets/95/b14992-3213-4557-9f2a-6f086754ca27/paris7-trees/tileset.json",
});
view.addLayer({ type: "3d-tiles", source: trees });

const picked = addReadout("Tree", "Click a tree");
view.on("featureClick", (info) => {
  const tree = info?.properties;
  picked.textContent = tree
    ? `${tree["name"]} (${tree["genus"]}), ${tree["height"]} m`
    : "Click a tree";
});

view.attribution?.add([
  {
    attribution: "Les arbres - Ville de Paris (ODbL)",
    attributionUrl: "https://opendata.paris.fr/explore/dataset/les-arbres/",
  },
]);
