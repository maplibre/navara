/**
 * The code of the "Outlining clamped polygons" snippet in
 * docs/src/content/docs/three/Layer/vector-layer.md, as written, after the
 * `container` it assumes. Keep it identical to the docs.
 */
import ThreeView, { Color } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";

const container = document.createElement("div");
container.style.width = "100vw";
container.style.height = "100vh";
document.body.appendChild(container);

const view = new ThreeView<DefaultDescriptions>({ container });
view.addPlugin(new DefaultPlugin());
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);
await view.init();

view.setCamera({
  lng: 139.7622,
  lat: 35.6745,
  height: 600,
  heading: 30,
  pitch: -60,
  roll: 0,
});

// A basemap for the polygons to drape on, lit by an ambient light.
view.addLight({ ambient: {} });
const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/protomaps-light/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });

// OpenMapTiles building footprints.
// Credit: OpenFreeMap © OpenMapTiles Data from OpenStreetMap (https://openfreemap.org/)
const tiles = await tilejson.addSource({
  type: "vector-tile",
  url: "https://tiles.openfreemap.org/planet",
});

view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["building"],
  polygon: {
    color: new Color().setStyle("#8a93a6"),
    clampToGround: true,
  },
  polyline: {
    color: new Color().setStyle("#f4f7ff"),
    width: 1.5,
    clampToGround: true,
    geometryTypes: ["polygon"],
  },
});
