/**
 * Debug page for the caps of draped (`clampToGround`) GeoJSON lines whose
 * ends lie on or near a drape tile edge.
 *
 * Longitude 0 is a tile edge at every tile level. Each row is one 30 px line
 * with round caps, looked at straight down, whose end lies at a set distance
 * from that edge (the red line), from top to bottom:
 * - `edge`: starts exactly on the edge
 * - `in6`: starts 6 px east of it, inside the tile east of the edge
 * - `out6`: starts 6 px west of it, inside the tile west of the edge
 * - `in20`: starts 20 px east of it
 * - `edge-end`: ends exactly on the edge, coming from the west
 * - `cross`: crosses the edge; the clip cuts it there, which must not add a cap
 * - `control`: far east of the edge
 *
 * Every line must show both its round caps whole, and `cross` none at the
 * edge. The distances are screen px at the initial camera.
 *
 * A line is drawn at its width in px at the view's zoom, and the GeoJSON clip
 * buffer is 1/64 of a tile, `8 · 2^(zoom − level)` px: about 12 px in a
 * 900 px tall view, where the tiles are level 12 at zoom 12.6. So `in6` and
 * `out6` lie inside the buffer of the tile across the edge, which caps them
 * too, and `in20` lies beyond it, its cap (15 px) short of the edge.
 */
import ThreeView, { Color } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";

const WIDTH = 30;
/** Vertical distance between the rows, in px. */
const ROW_GAP = 60;
/** Length of a line, in px. */
const LENGTH = 160;
/** Rows by name: where a line starts and ends, in px east of the edge. */
const ROWS: [name: string, start: number, end: number][] = [
  ["edge", 0, LENGTH],
  ["in6", 6, 6 + LENGTH],
  ["out6", -6, -6 + LENGTH],
  ["in20", 20, 20 + LENGTH],
  ["edge-end", -LENGTH, 0],
  ["cross", -LENGTH, LENGTH],
  ["control", 400, 400 + LENGTH],
];

const view = new ThreeView<DefaultDescriptions>();
view.addPlugin(new DefaultPlugin());
await view.init();

// A bare ellipsoid for the lines to drape onto.
view.addLayer({ type: "terrain", ellipsoid: {} });
view.globe.color = new Color().setStyle("#ffffff");

const HEIGHT = 12_000;
const FOV = 50;
/** Meters per px at the center of a camera looking straight down. */
const metersPerPx =
  (2 * HEIGHT * Math.tan(((FOV / 2) * Math.PI) / 180)) /
  view.canvas.clientHeight;
/** Degrees per px on the equator (lat and lng alike, close enough here). */
const degPerPx = metersPerPx / 111_320;

// The rows start 40 px north of the equator, another tile edge.
const rowLat = (row: number) =>
  (40 + (ROWS.length - 1 - row) * ROW_GAP) * degPerPx;
const centerLat = rowLat(0) / 2 + rowLat(ROWS.length - 1) / 2;
const centerLng = 200 * degPerPx;

view.setCamera({
  lng: centerLng,
  lat: centerLat,
  height: HEIGHT,
  heading: 0,
  pitch: -90,
  roll: 0,
  fov: FOV,
});

const lines = view.addSource({
  type: "geojson",
  data: {
    type: "FeatureCollection",
    features: ROWS.map(([name, start, end], row) => ({
      type: "Feature",
      properties: { name },
      geometry: {
        type: "LineString",
        coordinates: [
          [start * degPerPx, rowLat(row)],
          [end * degPerPx, rowLat(row)],
        ],
      },
    })),
  },
});
view.addLayer({
  type: "vector",
  source: lines,
  polyline: {
    color: new Color().setStyle("#000000"),
    width: WIDTH,
    cap: "round",
    clampToGround: true,
  },
});

// The tile edge at longitude 0, drawn over the lines.
const top = rowLat(0) + 2 * ROW_GAP * degPerPx;
const edge = view.addSource({
  type: "geojson",
  data: {
    type: "Feature",
    properties: {},
    geometry: {
      type: "LineString",
      coordinates: [
        [0, 0],
        [0, top],
      ],
    },
  },
});
view.addLayer({
  type: "vector",
  source: edge,
  polyline: {
    color: new Color().setStyle("#ff0000"),
    width: 1,
    clampToGround: true,
  },
});
