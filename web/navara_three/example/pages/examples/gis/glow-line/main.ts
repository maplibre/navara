import ThreeView, { Color } from "@navaramap/three";
import { TileJsonPlugin } from "@navaramap/three-plugins";

import { LOCAL_DATASETS } from "../../../../helpers/constants";
import { initializeExample } from "../../../../helpers/initialize";

const view = new ThreeView({
  backgroundColor: new Color().setStyle("#0b0d12"),
});

const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);

await view.init();

view.globe.color = new Color().setStyle("#15181c");

view.setCamera({
  lng: 139.758,
  lat: 35.652,
  height: 5_000,
  heading: 15,
  pitch: -58,
  roll: 0,
});

const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/papers-dark/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });

const railways = view.addSource({
  type: "geojson",
  url: LOCAL_DATASETS.railways.url,
});

// Draped: the bake keeps layer order, so the glow stays under the core.
// The glow: a wide line whose edge fades out over `blur` pixels.
view.addLayer({
  type: "vector",
  source: railways,
  polyline: {
    color: new Color().setStyle("#0091ff"),
    width: 18,
    blur: 10.8,
    opacity: 0.7,
    clampToGround: true,
  },
});

// The core: a thin sharp line of a lighter tint, on top of the glow.
view.addLayer({
  type: "vector",
  source: railways,
  polyline: {
    color: new Color().setStyle("#e3f3ff"),
    width: 2.5,
    clampToGround: true,
  },
});

view.attribution?.add([
  {
    attribution: LOCAL_DATASETS.railways.attribution,
    attributionUrl: LOCAL_DATASETS.railways.attributionUrl,
  },
]);

initializeExample(view);
