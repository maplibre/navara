/**
 * Selective outline on extruded buildings, with `innerEdges` drawing the
 * edges inside the outlined region (between touching or overlapping
 * buildings, roof edges over walls, steps between roofs) on top of the
 * contour of all outlined objects together.
 *
 * ?src=mvt|geojson   OpenFreeMap buildings or two touching blocks; default mvt
 * ?inner=1           innerEdges on
 * ?depth=<mode>      reversed (default) | log | standard depth buffer
 */
import ThreeView, { Color } from "@navaramap/three";
import type { SelectiveOutlineEffectDesc } from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";

import { OPEN_FREE_MAP_TILEJSON } from "../../../helpers/constants";

const q = new URLSearchParams(location.search);
const SRC = q.get("src") ?? "mvt";
const num = (name: string, fallback: number) =>
  q.has(name) ? Number(q.get(name)) : fallback;

const DEPTH = q.get("depth") ?? "reversed";
const view = new ThreeView<DefaultDescriptions>({
  reversedDepthBuffer: DEPTH === "reversed",
  logarithmicDepthBuffer: DEPTH === "log",
});
view.addPlugin(new DefaultPlugin());
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);
await view.init();

view.atmosphere.date = new Date("2026-07-16T03:00:00Z");
view.addLight({ ambient: { intensity: 0.6 } });
view.addLight({ sun: { intensity: 1.8 } });

const LNG0 = 139.7622;
const LAT0 = 35.6745;

view.setCamera(
  SRC === "mvt"
    ? {
        lng: num("lng", 139.7622),
        lat: num("lat", 35.6745),
        height: num("h", 450),
        heading: num("hd", 30),
        pitch: num("p", -35),
        roll: 0,
      }
    : {
        lng: num("lng", LNG0 + 0.0002),
        lat: num("lat", LAT0 - 0.0011),
        height: num("h", 90),
        heading: num("hd", 20),
        pitch: num("p", -25),
        roll: 0,
      },
);

view.addLayer({ type: "terrain", ellipsoid: {} });
view.globe.color = new Color().setStyle("#c9ccd1");

const fade = q.get("fade")?.split(",").map(Number);
const outline = view.addEffect<SelectiveOutlineEffectDesc>({
  selectiveOutline: {
    color: new Color().setStyle(q.get("c") ?? "#f4f7ff"),
    thickness: num("t", 1),
    resolutionScale: num("rs", 1),
    innerEdges: q.get("inner") === "1",
    innerEdgeThreshold: q.has("threshold") ? num("threshold", 0) : undefined,
    innerEdgeFadeDistance: fade?.length === 2 ? [fade[0], fade[1]] : undefined,
  },
});

const tiles =
  SRC === "mvt"
    ? await tilejson.addSource({
        type: "vector-tile",
        url: OPEN_FREE_MAP_TILEJSON,
      })
    : view.addSource({ type: "geojson", data: blocks() });

const layer = view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: SRC === "mvt" ? ["building"] : undefined,
  polygon: {
    color: new Color().setStyle("#8a93a6"),
    clampToGround: false,
    extrudedHeight: 10,
    effectIds: q.get("outline") === "0" ? [] : [outline.id],
  },
});

layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(
    ({ properties }) => {
      const p = properties as Record<string, unknown> | undefined;
      const height = Number(p?.["render_height"] ?? p?.["h"] ?? 10);
      const base = Number(p?.["render_min_height"] ?? 0);
      return { extrudedHeight: height, height: base };
    },
    { filters: ["render_height", "render_min_height", "h"] },
  );
});

(window as unknown as { __view: unknown }).__view = view;

/** Two touching blocks, 40 m and 25 m tall. */
function blocks(): GeoJSON.FeatureCollection {
  const d = 0.0004;
  const square = (x: number, y: number, size: number) => [
    [LNG0 + x, LAT0 + y],
    [LNG0 + x + size, LAT0 + y],
    [LNG0 + x + size, LAT0 + y + size],
    [LNG0 + x, LAT0 + y + size],
    [LNG0 + x, LAT0 + y],
  ];
  const block = (h: number, x: number): GeoJSON.Feature => ({
    type: "Feature",
    properties: { h },
    geometry: { type: "Polygon", coordinates: [square(x, 0, d)] },
  });
  return {
    type: "FeatureCollection",
    features: [block(40, 0), block(25, d)],
  };
}
