import ThreeView from "@navaramap/three";
import { DefaultPlugin } from "@navaramap/three-default-plugin";

import { TILE_DATASETS } from "../../../helpers/constants";

/**
 * The whole globe without terrain, against black: its outline is the grid of
 * the flat low-zoom tiles.
 */

const params = new URLSearchParams(location.search);
const segments = params.get("segments");

const view = new ThreeView({
  ...(segments ? { segments: Number(segments) } : {}),
});
view.addPlugin(new DefaultPlugin());
await view.init();

view.setCamera({
  lng: -40,
  lat: 45,
  height: Number(params.get("height") ?? 14_000_000),
  heading: 0,
  pitch: -90,
  roll: 0,
});

view.addLayer({
  type: "raster",
  source: view.addSource({
    type: "raster-tile",
    url: TILE_DATASETS.openstreetmap.url,
    maxZoom: 18,
  }),
});
view.attribution?.add([TILE_DATASETS.openstreetmap]);
