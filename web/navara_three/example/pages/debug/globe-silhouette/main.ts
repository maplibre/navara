import ThreeView, { TERRARIUM_ELEVATION_DECODER } from "@navaramap/three";
import { DefaultPlugin } from "@navaramap/three-default-plugin";

import { TERRAIN_DATASETS, TILE_DATASETS } from "../../../helpers/constants";

/**
 * The whole globe against black. Its outline is the grid of the flat low-zoom
 * tiles or, with `terrain=<minZoom>`, the DEM mesh of the tiles from that
 * zoom level on.
 */

const params = new URLSearchParams(location.search);
const segments = params.get("segments");
const terrain = params.get("terrain");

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

if (terrain !== null) {
  view.addLayer({
    type: "terrain",
    source: view.addSource({
      type: "raster-dem",
      url: TERRAIN_DATASETS.reearthTerrarium.url,
      elevationDecoder: TERRARIUM_ELEVATION_DECODER(),
      tileSize: 512,
      minZoom: Number(terrain),
      maxZoom: 15,
    }),
  });
  view.attribution?.add([TERRAIN_DATASETS.reearthTerrarium]);
}
