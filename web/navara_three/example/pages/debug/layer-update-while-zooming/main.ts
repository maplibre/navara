import ThreeView, {
  Color,
  JAPAN_GSI_ELEVATION_DECODER,
} from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { Pane } from "tweakpane";

import {
  LOCAL_DATASETS,
  TERRAIN_DATASETS,
  VECTOR_DATASETS,
} from "../../../helpers/constants";

/**
 * Draped lines and polygons recolored while the camera zooms in: the features
 * of the tiles still being built when the update lands must take the new
 * color too. "Zoom in and recolor" zooms to half the start height and
 * updates every layer to the next color `delay` ms later; once the tiles
 * settle, `stalePixels` (pixels in a previous color) stays 0.
 *
 * Colors use only 0 and 255 channels over a dark globe with no raster layer
 * and no light, so a drawn feature keeps its exact color on screen.
 */

const q = new URLSearchParams(location.search);
const kase = q.get("case") === "mvt" ? "mvt" : "geojson";
const delay = Number(q.get("delay") ?? 100);

const COLORS = ["#ff00ff", "#00ffff", "#ffff00"];

const view = new ThreeView<DefaultDescriptions>({ debug: true });
view.addPlugin(new DefaultPlugin());
await view.init();
view.globe.color = new Color().setStyle("#202020");

view.addLayer({
  type: "terrain",
  source: view.addSource({
    type: "raster-dem",
    url: TERRAIN_DATASETS.gsi.url,
    elevationDecoder: JAPAN_GSI_ELEVATION_DECODER(),
    maxZoom: 15,
  }),
});

// A grid of small squares over Tokyo.
const polygonGrid = () => {
  const features = [];
  for (let i = 0; i < 24; i++) {
    for (let j = 0; j < 24; j++) {
      const x = 139.55 + i * 0.02;
      const y = 35.55 + j * 0.016;
      features.push({
        type: "Feature" as const,
        properties: {},
        geometry: {
          type: "Polygon" as const,
          coordinates: [
            [
              [x, y],
              [x + 0.008, y],
              [x + 0.008, y + 0.006],
              [x, y + 0.006],
              [x, y],
            ],
          ],
        },
      });
    }
  }
  return { type: "FeatureCollection" as const, features };
};

const color = () => new Color().setStyle(COLORS[0]);
let lineSource;
let polygonSource;
let height;
if (kase === "geojson") {
  lineSource = view.addSource({
    type: "geojson",
    url: LOCAL_DATASETS.railways.url,
  });
  polygonSource = view.addSource({ type: "geojson", data: polygonGrid() });
  height = 40000;
} else {
  lineSource = polygonSource = view.addSource({
    type: "vector-tile",
    url: VECTOR_DATASETS.gsiExperimentalVector.url,
    maxZoom: 16,
  });
  height = 8000;
}
const lines = view.addLayer({
  type: "vector",
  source: lineSource,
  ...(kase === "mvt" ? { sourceLayers: ["road"] } : {}),
  polyline: { color: color(), width: 6, clampToGround: true },
});
// Lines above the ground on the same source: with them, the update lands more
// often while features of the zoomed-in tiles are still being built. They draw
// black (no light), outside the pixel counts.
const lines3d =
  kase === "geojson"
    ? view.addLayer({
        type: "vector",
        source: lineSource,
        polyline: {
          color: color(),
          width: 2,
          height: 30,
          clampToGround: false,
        },
      })
    : undefined;
const polygons = view.addLayer({
  type: "vector",
  source: polygonSource,
  ...(kase === "mvt" ? { sourceLayers: ["building"] } : {}),
  polygon: { color: color(), clampToGround: true },
});

const camera = {
  lng: 139.75,
  lat: 35.68,
  height,
  heading: 0,
  pitch: -70,
  roll: 0,
};
view.setCamera(camera);

const readout = { color: COLORS[0], currentPixels: 0, stalePixels: 0 };
let colorIndex = 0;

const zoomInAndRecolor = async () => {
  view.setCamera({ ...camera, height: camera.height / 2 });
  await new Promise((resolve) => setTimeout(resolve, delay));
  colorIndex = (colorIndex + 1) % COLORS.length;
  readout.color = COLORS[colorIndex];
  const next = new Color().setStyle(COLORS[colorIndex]);
  lines.update({ type: "vector", polyline: { color: next } });
  lines3d?.update({ type: "vector", polyline: { color: next.clone() } });
  polygons.update({ type: "vector", polygon: { color: next.clone() } });
};
const zoomOut = () => view.setCamera(camera);

// Count the pixels in the current color and in a previous one. The canvas
// keeps its drawing buffer only until the frame is presented, so each frame
// is copied in `postRender` and the copy is counted twice a second.
const rgb = COLORS.map((c) => {
  const v = parseInt(c.slice(1), 16);
  return [v >> 16, (v >> 8) & 0xff, v & 0xff];
});
const frame = document.createElement("canvas");
const ctx = frame.getContext("2d");
let copied = false;
view.on("postRender", () => {
  if (!ctx) return;
  frame.width = view.canvas.width;
  frame.height = view.canvas.height;
  ctx.drawImage(view.canvas, 0, 0);
  copied = true;
});
setInterval(() => {
  if (!ctx || !copied) return;
  copied = false;
  const data = ctx.getImageData(0, 0, frame.width, frame.height).data;
  const counts = COLORS.map(() => 0);
  for (let p = 0; p < data.length; p += 4) {
    for (let c = 0; c < rgb.length; c++) {
      if (
        Math.abs(data[p] - rgb[c][0]) +
          Math.abs(data[p + 1] - rgb[c][1]) +
          Math.abs(data[p + 2] - rgb[c][2]) <
        48
      ) {
        counts[c]++;
        break;
      }
    }
  }
  readout.currentPixels = counts[colorIndex];
  readout.stalePixels = counts.reduce(
    (sum, n, c) => (c === colorIndex ? sum : sum + n),
    0,
  );
}, 500);

const pane = new Pane({ title: `Layer update while zooming (${kase})` });
pane.addButton({ title: "Zoom in and recolor" }).on("click", zoomInAndRecolor);
pane.addButton({ title: "Zoom out" }).on("click", zoomOut);
pane.addBinding(readout, "color", { readonly: true, interval: 200 });
pane.addBinding(readout, "currentPixels", { readonly: true, interval: 200 });
pane.addBinding(readout, "stalePixels", { readonly: true, interval: 200 });

// Read by capture scripts.
Object.assign(window, {
  layerUpdateWhileZoomingDebug: {
    view,
    readout,
    zoomInAndRecolor,
    zoomOut,
  },
});
