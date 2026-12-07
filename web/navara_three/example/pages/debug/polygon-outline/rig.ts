/**
 * Outlines of clamped polygons, drawn by a `polyline` material with
 * `geometryTypes: ["polygon"]`, as in the "Outlining clamped polygons" recipe
 * of docs/src/content/docs/three/Layer/vector-layer.md (`?m=snippet` runs the
 * recipe's code as written).
 *
 * ?src=mvt|geojson|edge   OpenFreeMap buildings, two touching GeoJSON blocks,
 *                         or a GeoJSON rectangle across a vector tile row edge;
 *                         default mvt
 * ?terrain=quantized-mesh  Geographic (EPSG:4326) terrain instead of the
 *                         WebMercator ellipsoid: a terrain tile drapes several
 *                         vector tiles, and the clip edge of a ring in each
 *                         one's buffer must not show inside the other
 * ?fill=0            no fill: an outline drawn where it must not shows on
 *                    the globe instead of under a fill
 * ?outline=0         no outline
 * ?types=line,polygon  the outline's `geometryTypes`, as a MapLibre `line`
 *                    layer draws a polygon source; default polygon
 * ?w=<px>            outline width; default 1.5
 */
import ThreeView, { Color } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";

import {
  OPEN_FREE_MAP_TILEJSON,
  TERRAIN_DATASETS,
} from "../../../helpers/constants";

const q = new URLSearchParams(location.search);
const SRC = q.get("src") ?? "mvt";
const LAYER = q.get("layer") ?? "building";
const OUTLINE = q.get("outline") !== "0";
const FILL = q.get("fill") !== "0";
const WIDTH = Number(q.get("w") ?? 1.5);
const TYPES = (q.get("types") ?? "polygon").split(",") as (
  "line" | "polygon"
)[];
// The edge rectangle straddles lat 0.3516, a row edge of the z11 and finer
// WebMercator tiles, which a Geographic terrain tile there spans.
const EDGE = SRC === "edge";

const view = new ThreeView<DefaultDescriptions>();
view.addPlugin(new DefaultPlugin());
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);
await view.init();

view.addLight({ ambient: {} });

view.setCamera({
  lng: Number(q.get("lng") ?? (EDGE ? 0 : 139.7622)),
  lat: Number(q.get("lat") ?? (EDGE ? 0.35 : 35.6745)),
  height: Number(q.get("h") ?? (EDGE ? 12_000 : 600)),
  heading: Number(q.get("hd") ?? (EDGE ? 0 : 30)),
  pitch: Number(q.get("p") ?? (EDGE ? -90 : -60)),
  roll: 0,
});

if (q.get("terrain") === "quantized-mesh") {
  const terrain = view.addSource({
    type: "quantized-mesh",
    url: TERRAIN_DATASETS.reearthQuantizedMesh.url,
    maxZoom: 18,
  });
  view.addLayer({ type: "terrain", source: terrain });
} else {
  view.addLayer({ type: "terrain", ellipsoid: {} });
}
view.globe.color = new Color().setStyle("#c9ccd1");

const tiles =
  SRC === "mvt"
    ? await tilejson.addSource({
        type: "vector-tile",
        url: OPEN_FREE_MAP_TILEJSON,
      })
    : view.addSource({ type: "geojson", data: EDGE ? edge() : blocks() });

view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: SRC === "mvt" ? [LAYER] : undefined,
  ...(FILL && {
    polygon: {
      color: new Color().setStyle("#8a93a6"),
      clampToGround: true,
    },
  }),
  ...(OUTLINE && {
    polyline: {
      color: new Color().setStyle("#f4f7ff"),
      width: WIDTH,
      clampToGround: true,
      geometryTypes: TYPES,
    },
  }),
});

(window as unknown as { __view: unknown }).__view = view;

/** A rectangle across the tile row edge at lat 0.3516. */
function edge(): GeoJSON.Feature {
  // Past a quarter of a z12 tile (0.022°) on both sides, so the clip edge of
  // each tile's ring, a buffer past the row edge, lies inside the rectangle.
  const [west, east, south, north] = [-0.05, 0.05, 0.32, 0.38];
  return {
    type: "Feature",
    properties: {},
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [west, south],
          [east, south],
          [east, north],
          [west, north],
          [west, south],
        ],
      ],
    },
  };
}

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
