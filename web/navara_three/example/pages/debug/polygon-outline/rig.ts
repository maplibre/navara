/**
 * Outlines of clamped polygons, drawn by a `polyline` material with
 * `geometryTypes: ["polygon"]`, as in the "Outlining clamped polygons" recipe
 * of docs/src/content/docs/three/Layer/vector-layer.md (`?m=snippet` runs the
 * recipe's code as written).
 *
 * ?src=mvt|geojson   OpenFreeMap buildings or two touching GeoJSON blocks; default mvt
 * ?outline=0         no outline
 * ?w=<px>            outline width; default 1.5
 */
import ThreeView, { Color } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";

import { OPEN_FREE_MAP_TILEJSON } from "../../../helpers/constants";

const q = new URLSearchParams(location.search);
const SRC = q.get("src") ?? "mvt";
const OUTLINE = q.get("outline") !== "0";
const WIDTH = Number(q.get("w") ?? 1.5);

const view = new ThreeView<DefaultDescriptions>();
view.addPlugin(new DefaultPlugin());
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);
await view.init();

view.addLight({ ambient: {} });

view.setCamera({
  lng: Number(q.get("lng") ?? 139.7622),
  lat: Number(q.get("lat") ?? 35.6745),
  height: Number(q.get("h") ?? 600),
  heading: Number(q.get("hd") ?? 30),
  pitch: Number(q.get("p") ?? -60),
  roll: 0,
});

view.addLayer({ type: "terrain", ellipsoid: {} });
view.globe.color = new Color().setStyle("#c9ccd1");

const tiles =
  SRC === "mvt"
    ? await tilejson.addSource({
        type: "vector-tile",
        url: OPEN_FREE_MAP_TILEJSON,
      })
    : view.addSource({ type: "geojson", data: blocks() });

view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: SRC === "mvt" ? ["building"] : undefined,
  polygon: {
    color: new Color().setStyle("#8a93a6"),
    clampToGround: true,
  },
  ...(OUTLINE && {
    polyline: {
      color: new Color().setStyle("#f4f7ff"),
      width: WIDTH,
      clampToGround: true,
      geometryTypes: ["polygon"],
    },
  }),
});

(window as unknown as { __view: unknown }).__view = view;

/** Two touching blocks, the second with a hole. */
function blocks(): GeoJSON.FeatureCollection {
  const lng0 = 139.7622;
  const lat0 = 35.6745;
  const d = 0.0004;
  const square = (x: number, y: number, size: number) => [
    [lng0 + x, lat0 + y],
    [lng0 + x + size, lat0 + y],
    [lng0 + x + size, lat0 + y + size],
    [lng0 + x, lat0 + y + size],
    [lng0 + x, lat0 + y],
  ];
  const block = (coordinates: number[][][]): GeoJSON.Feature => ({
    type: "Feature",
    properties: {},
    geometry: { type: "Polygon", coordinates },
  });
  return {
    type: "FeatureCollection",
    features: [
      block([square(0, 0, d)]),
      block([square(d, 0, d), square(d * 1.25, d * 0.25, d * 0.5).reverse()]),
    ],
  };
}
