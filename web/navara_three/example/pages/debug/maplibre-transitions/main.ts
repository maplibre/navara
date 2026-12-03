/**
 * Debug page for paint transitions of MapLibreStylePlugin.setPaintProperty.
 *
 * "Toggle" changes `fill-color` (from a zoom expression to a constant and
 * back), `fill-extrusion-color`, `fill-extrusion-height` and `line-width`.
 * Each blends over the root `transition` (`?duration=`, default 1500 ms);
 * `fill-extrusion-height` over its own `-transition`, twice as long.
 *
 * `?style=liberty` loads OpenFreeMap's Liberty style instead (five of its
 * fill and line layers, see DRAPED_LIBERTY_LAYERS), over Tokyo,
 * and "Toggle" changes its `water` color, `building-3d` color and height
 * (height reads `render_height`, so it applies at once), `park` color and
 * `road_motorway` width, each with a `-transition` of `?duration=`.
 *
 * The blocks and roads are synthetic data, so the page credits no dataset;
 * the Liberty style carries its own attribution.
 */
import {
  MapLibreStylePlugin,
  fetchFontStyleOverrides,
} from "@navaramap/maplibre-style";
import ThreeView from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { Pane } from "tweakpane";

const params = new URLSearchParams(location.search);
const duration = Number(params.get("duration") ?? 1500);
const liberty = params.get("style") === "liberty";

const CENTER = [139.765, 35.685] as const;
const SIZE = 0.0012;
const GAP = 0.0006;

const blocks = [];
const roads = [];
for (let i = 0; i < 5; i++) {
  for (let j = 0; j < 5; j++) {
    const lng = CENTER[0] + (i - 2.5) * (SIZE + GAP);
    const lat = CENTER[1] + (j - 2.5) * (SIZE + GAP);
    blocks.push({
      type: "Feature" as const,
      properties: { tower: (i + j) % 2 === 0 },
      geometry: {
        type: "Polygon" as const,
        coordinates: [
          [
            [lng, lat],
            [lng + SIZE, lat],
            [lng + SIZE, lat + SIZE],
            [lng, lat + SIZE],
            [lng, lat],
          ],
        ],
      },
    });
  }
  const lng = CENTER[0] + (i - 2.5) * (SIZE + GAP) - GAP / 2;
  roads.push({
    type: "Feature" as const,
    properties: {},
    geometry: {
      type: "LineString" as const,
      coordinates: [
        [lng, CENTER[1] - 0.005],
        [lng, CENTER[1] + 0.005],
      ],
    },
  });
}

const GROUND_BY_ZOOM = [
  "interpolate",
  ["linear"],
  ["zoom"],
  14,
  "#3d8c40",
  17,
  "#b8d86b",
];

const synthetic = {
  version: 8,
  center: [...CENTER],
  zoom: 15.5,
  pitch: 55,
  transition: { duration, delay: 0 },
  sources: {
    blocks: {
      type: "geojson",
      data: { type: "FeatureCollection", features: blocks },
    },
    roads: {
      type: "geojson",
      data: { type: "FeatureCollection", features: roads },
    },
  },
  layers: [
    {
      id: "ground",
      type: "fill",
      source: "blocks",
      paint: { "fill-color": GROUND_BY_ZOOM as never },
    },
    {
      id: "roads",
      type: "line",
      source: "roads",
      paint: { "line-color": "#404040", "line-width": 4 },
    },
    {
      id: "towers",
      type: "fill-extrusion",
      source: "blocks",
      filter: ["get", "tower"],
      paint: {
        "fill-extrusion-color": "#d08040",
        "fill-extrusion-height": 40,
        "fill-extrusion-height-transition": { duration: 2 * duration },
      },
    },
  ],
};

/** Liberty's paint values and the ones "Toggle" changes them to. */
const LIBERTY_CHANGES: [
  layer: string,
  property: string,
  from: unknown,
  to: unknown,
][] = [
  ["water", "fill-color", "rgb(158,189,255)", "#1f4fa8"],
  ["park", "fill-color", "#d8e8c8", "#ff7aa8"],
  ["building-3d", "fill-extrusion-color", "hsl(35,8%,85%)", "#e07040"],
  [
    "building-3d",
    "fill-extrusion-height",
    ["get", "render_height"],
    ["*", 3, ["get", "render_height"]],
  ],
  [
    "road_motorway",
    "line-width",
    ["interpolate", ["exponential", 1.2], ["zoom"], 5, 0, 7, 1, 20, 18],
    ["interpolate", ["exponential", 1.2], ["zoom"], 5, 0, 7, 3, 20, 54],
  ],
];

/**
 * Liberty with five of its fill and line layers: Navara drapes at most five
 * vector layers per terrain tile, and Liberty has dozens, so `water` and
 * `park` would not be drawn otherwise.
 */
const DRAPED_LIBERTY_LAYERS = new Set([
  "water",
  "park",
  "building",
  "road_trunk_primary",
  "road_motorway",
]);
const libertyStyle = async () => {
  const style = (await (
    await fetch("https://tiles.openfreemap.org/styles/liberty")
  ).json()) as { layers: { id: string; type: string }[] };
  style.layers = style.layers.filter(
    (l) =>
      (l.type !== "fill" && l.type !== "line") ||
      DRAPED_LIBERTY_LAYERS.has(l.id),
  );
  return style;
};

const plugin = liberty
  ? new MapLibreStylePlugin((await libertyStyle()) as never, {
      overrides: await fetchFontStyleOverrides(
        "Noto Sans",
        "https://fonts.googleapis.com/css2?family=Noto+Sans:wght@400&display=swap",
      ),
    })
  : new MapLibreStylePlugin(synthetic as never);

const view = new ThreeView<DefaultDescriptions>({});
view.addPlugin(new DefaultPlugin());
view.addPlugin(plugin);
await view.init();
view.addLayer({ type: "terrain", ellipsoid: {} });
view.addLight({ ambient: { intensity: 1 } });
view.addLight({ sun: { intensity: 2 } });
if (liberty) {
  view.setCamera({
    lng: 139.7655,
    lat: 35.6765,
    height: 900,
    heading: 0,
    pitch: -40,
    roll: 0,
  });
  for (const [layer, property] of LIBERTY_CHANGES) {
    plugin.setPaintProperty(layer, `${property}-transition`, { duration });
  }
}

let toggled = false;
const toggle = () => {
  toggled = !toggled;
  if (liberty) {
    for (const [layer, property, from, to] of LIBERTY_CHANGES) {
      plugin.setPaintProperty(layer, property, toggled ? to : from);
    }
    return;
  }
  plugin.setPaintProperty(
    "ground",
    "fill-color",
    toggled ? "#2060c0" : GROUND_BY_ZOOM,
  );
  plugin.setPaintProperty(
    "towers",
    "fill-extrusion-color",
    toggled ? "#c03060" : "#d08040",
  );
  plugin.setPaintProperty(
    "towers",
    "fill-extrusion-height",
    toggled ? 160 : 40,
  );
  plugin.setPaintProperty("roads", "line-width", toggled ? 14 : 4);
};

const zoomBy = (factor: number) => {
  const camera = view.getCamera();
  if (camera) view.setCamera({ ...camera, height: camera.height * factor });
};

const pane = new Pane({ title: "MapLibre paint transitions" });
pane.addButton({ title: "Toggle" }).on("click", toggle);
pane.addButton({ title: "Zoom in" }).on("click", () => zoomBy(0.5));
pane.addButton({ title: "Zoom out" }).on("click", () => zoomBy(2));

// Read by capture scripts.
Object.assign(window, {
  maplibreTransitionsDebug: { view, plugin, toggle, zoomBy },
});
