/**
 * Debug page for rings and lines that pass through one vertex twice.
 *
 * Each row draws the same three shapes: an hourglass (two triangles meeting at
 * their apex) and two squares touching at a corner, each one polygon ring that
 * visits the shared vertex twice, and a figure-eight line through one vertex
 * twice. The top row is 3D geometry (red), the bottom row is draped (blue).
 * The white lines are the polygon rings drawn as draped lines, the outline
 * every fill must stay inside.
 */
import ThreeView, { Color } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";

type Shape = [number, number][];

const SIZE = 0.01;
const HOURGLASS: Shape = [
  [0, 0],
  [2, 0],
  [1, 1],
  [2, 2],
  [0, 2],
  [1, 1],
  [0, 0],
];
const SQUARES: Shape = [
  [0, 0],
  [1, 0],
  [1, 1],
  [2, 1],
  [2, 2],
  [1, 2],
  [1, 1],
  [0, 1],
  [0, 0],
];
const FIGURE_EIGHT: Shape = [
  [0, 0],
  [1, 1],
  [2, 0],
  [2, 2],
  [1, 1],
  [0, 2],
];

const place = (shape: Shape, lng: number, lat: number) =>
  shape.map(([x, y]) => [lng + x * SIZE, lat + y * SIZE]);

const row = (lat: number) => ({
  rings: [place(HOURGLASS, 139.7, lat), place(SQUARES, 139.73, lat)],
  line: place(FIGURE_EIGHT, 139.76, lat),
});

const ROWS = { "3d": row(35.645), draped: row(35.61) };

const view = new ThreeView<DefaultDescriptions>({});
view.addPlugin(new DefaultPlugin());
await view.init();

view.addLight({ ambient: { intensity: 1 } });
view.addLayer({ type: "terrain", ellipsoid: {} });
view.globe.color = new Color().setStyle("#12233a");

view.setCamera({
  lng: 139.74,
  lat: 35.6325,
  height: 9_000,
  heading: 0,
  pitch: -90,
  roll: 0,
});

const outlines = view.addSource({
  type: "geojson",
  data: {
    type: "FeatureCollection",
    features: Object.values(ROWS).flatMap(({ rings }) =>
      rings.map((ring) => ({
        type: "Feature" as const,
        properties: {},
        geometry: { type: "LineString" as const, coordinates: ring },
      })),
    ),
  },
});

for (const [mode, { rings, line }] of Object.entries(ROWS)) {
  const clampToGround = mode === "draped";
  const color = new Color().setStyle(clampToGround ? "#0091ff" : "#ff3b30");
  view.addLayer({
    type: "vector",
    source: view.addSource({
      type: "geojson",
      data: {
        type: "FeatureCollection",
        features: rings.map((ring) => ({
          type: "Feature",
          properties: {},
          geometry: { type: "Polygon", coordinates: [ring] },
        })),
      },
    }),
    polygon: { color, height: 10, clampToGround },
  });
  view.addLayer({
    type: "vector",
    source: view.addSource({
      type: "geojson",
      data: {
        type: "Feature",
        properties: {},
        geometry: { type: "LineString", coordinates: line },
      },
    }),
    polyline: { show: true, color, width: 6, height: 10, clampToGround },
  });
}

view.addLayer({
  type: "vector",
  source: outlines,
  polyline: {
    show: true,
    color: new Color().setStyle("#ffffff"),
    width: 2,
    clampToGround: true,
  },
});
