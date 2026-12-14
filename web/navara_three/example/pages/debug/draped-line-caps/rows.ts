/**
 * Debug page for the caps of draped (`clampToGround`) GeoJSON lines whose
 * ends lie on or near a drape tile edge.
 *
 * Longitude 0 is a tile edge at every tile level. Each row is one line with
 * round caps, 30 px wide unless noted, looked at straight down, whose end
 * lies at a set distance from that edge (the red line), from top to bottom:
 * - `edge`: starts exactly on the edge
 * - `in6`: starts 6 px east of it, inside the tile east of the edge
 * - `out6`: starts 6 px west of it, inside the tile west of the edge
 * - `in20`: starts 20 px east of it
 * - `edge-end`: ends exactly on the edge, coming from the west
 * - `cross`: crosses the edge; the clip cuts it there, which must not add a cap
 * - `control`: far east of the edge
 * - `wide-in20`: 60 px wide, starts 20 px east of it, so its cap (30 px)
 *   reaches 10 px over the edge; the only line of its layer near the edge
 *
 * Each layer also has a short line far west in the tile west of the edge,
 * out of view: a tile with no data of a layer is drawn from a coarser
 * ancestor, whose wider buffer would hold the ends near the edge.
 *
 * Every line must show both its round caps whole, and `cross` none at the
 * edge. The distances are screen px at the initial camera.
 *
 * A line is drawn at its width in px at the view's zoom, where the tiles are
 * level 12 at zoom 12.6 in a 900 px tall view. The clip buffer of a draped
 * GeoJSON layer is 1/4 of a tile, `128 · 2^(zoom − level)` px, about 190 px
 * there, so every end in the rows lies within the buffer of the tile across
 * the edge, which caps it too.
 *
 * `?buffer=<px>` sets the lines' source `buffer` (px of a 512 px tile,
 * about 1.5 times that on screen here). `?buffer=8` keeps 1/64 of a tile, so
 * the cap of `wide-in20` is cut at the edge; `?buffer=0` keeps nothing past a
 * tile, so the caps of `edge`, `in6`, `edge-end` and `wide-in20` are.
 */
import ThreeView, { Color } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";

const WIDTH = 30;
const WIDE = 60;
/** Vertical distance between the rows, in px. */
const ROW_GAP = 60;
/** Length of a line, in px. */
const LENGTH = 160;
/** Rows by name: where a line starts and ends, in px east of the edge, and
 * its width in px. */
const ROWS: [name: string, start: number, end: number, width: number][] = [
  ["edge", 0, LENGTH, WIDTH],
  ["in6", 6, 6 + LENGTH, WIDTH],
  ["out6", -6, -6 + LENGTH, WIDTH],
  ["in20", 20, 20 + LENGTH, WIDTH],
  ["edge-end", -LENGTH, 0, WIDTH],
  ["cross", -LENGTH, LENGTH, WIDTH],
  ["control", 400, 400 + LENGTH, WIDTH],
  ["wide-in20", 20, 20 + LENGTH, WIDE],
];

const bufferParam = new URLSearchParams(location.search).get("buffer");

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

/** A z12 tile's width in degrees: the tile west of the edge ends there. */
const TILE = 360 / 4096;
const line = (name: string, row: number, from: number, to: number) => ({
  type: "Feature" as const,
  properties: { name },
  geometry: {
    type: "LineString" as const,
    coordinates: [
      [from, rowLat(row)],
      [to, rowLat(row)],
    ],
  },
});

// One layer per width.
for (const width of new Set(ROWS.map(([, , , width]) => width))) {
  const rows = ROWS.flatMap(([name, start, end, rowWidth], row) =>
    rowWidth === width
      ? [line(name, row, start * degPerPx, end * degPerPx)]
      : [],
  );
  const row = ROWS.findIndex(([, , , rowWidth]) => rowWidth === width);
  const farWest = line("far-west", row, -0.99 * TILE, -0.95 * TILE);
  const lines = view.addSource({
    type: "geojson",
    ...(bufferParam === null ? {} : { buffer: Number(bufferParam) }),
    data: { type: "FeatureCollection", features: [...rows, farWest] },
  });
  view.addLayer({
    type: "vector",
    source: lines,
    polyline: {
      color: new Color().setStyle("#000000"),
      width,
      cap: "round",
      clampToGround: true,
    },
  });
}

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
