/**
 * Debug page for the vector-layer `geometryTypes` option.
 *
 * Exercises every derivation combination on both source kinds:
 * - GeoJSON (inline, mixed Point/MultiPoint/LineString/MultiLineString/
 *   Polygon-with-hole/MultiPolygon), on the direct path and, via
 *   `clampToGround`, on the tiled path.
 * - MVT (PLATEAU fire-prevention districts, polygon geometry).
 *
 * Every pane change rebuilds the layer from scratch (delete + addLayer), so
 * the parse-time derivation is re-evaluated for the new config.
 *
 * The `evaluate` check colors features per feature via `FeatureEvaluator`
 * (GeoJSON by `name`, MVT by `urf_function`). Derived representations carry
 * the source feature's properties, so a feature's boundary polylines and
 * derived points take the same evaluated color as its fill.
 *
 * Clicking any representation picks its source feature: the pane's `picking`
 * folder shows the picked properties key and batch id, and every
 * representation of that feature (fill, boundary polylines, derived points)
 * highlights, which verifies that picking a derived instance resolves to the
 * right feature.
 *
 * The `stack` check adds a second vector layer on the *same* source, drawn
 * before the main one with a wider point/line so it reads as an outline. Both
 * layers match every sublayer of the source, which is the case a single-layer
 * parse would collapse: the source must be decoded once and still emit
 * features for each layer, with its own batch ids and evaluator.
 *
 * The `text` and `billboard` folders cover placement on top of the same
 * derivation: `placement: "line"` resamples line-strings and polygon rings into
 * anchors spaced `spacing` screen pixels apart (turned to the tangent, and for
 * text bent along it), while `"point"` labels each polygon once, inside it.
 * Opting all three source kinds in at once mixes along-line anchors and plain
 * points in one batch, which is the case worth watching here.
 */
import ThreeView, {
  Color,
  type Facing,
  type FeatureInfo,
  fetchFontFamilyFromCss,
  type Layer,
  type LayerDescription,
} from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { Pane } from "tweakpane";

import { MVT_DATASETS } from "../../../helpers/constants";

type SourceGeometryType = "point" | "line" | "polygon";
type Placement = "point" | "line" | "line-center";

const PLACEMENT_OPTIONS = {
  "along the line": "line",
  "line midpoint": "line-center",
  "line start / once per polygon (markers: per vertex)": "point",
};

/** An arrow pointing up, i.e. along the line once turned to its tangent. */
const ARROW =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">
       <polygon points="32,4 58,58 32,44 6,58" fill="#ffffff" stroke="#111318" stroke-width="5"/>
     </svg>`,
  );

/** Noto Sans JP covers both the Latin GeoJSON names and the Japanese MVT ones. */
const LABEL_FONT = "GeometryTypesLabels";

const view = new ThreeView<DefaultDescriptions>({ debug: true });
view.addPlugin(new DefaultPlugin());
await view.init();

view.addFontFamily(
  await fetchFontFamilyFromCss(
    LABEL_FONT,
    "https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@700",
  ),
);

// Non-clamped polylines render through a lit shader; without a light they
// draw black. An ambient light keeps every combination visible.
view.addLight({ ambient: { intensity: 1 } });

view.addLayer({ type: "terrain", ellipsoid: {} });
view.globe.color = new Color().setStyle("#12233a");

// ── Test data ───────────────────────────────────────────────────────────────

// A compact cluster of every GeoJSON geometry kind near Chiba, placed away
// from the PLATEAU Tokyo MVT districts so the two datasets never overlap.
const geojsonSource = view.addSource({
  type: "geojson",
  data: {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { name: "point" },
        geometry: { type: "Point", coordinates: [140.1, 35.7] },
      },
      {
        type: "Feature",
        properties: { name: "multipoint" },
        geometry: {
          type: "MultiPoint",
          coordinates: [
            [140.103, 35.702],
            [140.106, 35.7],
          ],
        },
      },
      {
        type: "Feature",
        properties: { name: "linestring" },
        geometry: {
          type: "LineString",
          coordinates: [
            [140.11, 35.695],
            [140.12, 35.7],
            [140.13, 35.694],
            [140.14, 35.7],
          ],
        },
      },
      {
        type: "Feature",
        properties: { name: "multilinestring" },
        geometry: {
          type: "MultiLineString",
          coordinates: [
            [
              [140.11, 35.688],
              [140.125, 35.69],
            ],
            [
              [140.13, 35.686],
              [140.14, 35.69],
            ],
          ],
        },
      },
      {
        type: "Feature",
        properties: { name: "polygon-with-hole" },
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [140.1, 35.675],
              [140.12, 35.675],
              [140.12, 35.683],
              [140.1, 35.683],
              [140.1, 35.675],
            ],
            [
              [140.107, 35.677],
              [140.113, 35.677],
              [140.113, 35.681],
              [140.107, 35.681],
              [140.107, 35.677],
            ],
          ],
        },
      },
      {
        type: "Feature",
        properties: { name: "multipolygon" },
        geometry: {
          type: "MultiPolygon",
          coordinates: [
            [
              [
                [140.125, 35.675],
                [140.132, 35.675],
                [140.132, 35.681],
                [140.125, 35.681],
                [140.125, 35.675],
              ],
            ],
            [
              [
                [140.136, 35.675],
                [140.143, 35.675],
                [140.143, 35.681],
                [140.136, 35.681],
                [140.136, 35.675],
              ],
            ],
          ],
        },
      },
    ],
  },
});

// Polygon-only MVT data to verify the worker parse path.
const mvtSource = view.addSource({
  type: "vector-tile",
  url: MVT_DATASETS.plateauTokyoFirePrevention.url,
  maxZoom: 16,
});

view.attribution?.add([
  {
    attribution: MVT_DATASETS.plateauTokyoFirePrevention.attribution,
    attributionUrl: MVT_DATASETS.plateauTokyoFirePrevention.attributionUrl,
  },
]);

// ── Pane state → layer descriptors ──────────────────────────────────────────

const query = new URLSearchParams(location.search);

const state = {
  point: {
    enabled: true,
    fromPoint: true,
    fromLine: false,
    fromPolygon: false,
    size: 12,
    color: "#ffcc00",
  },
  polyline: {
    enabled: true,
    fromLine: true,
    fromPolygon: true,
    clampToGround: true,
    width: 3,
    color: "#ffffff",
  },
  polygon: {
    enabled: true,
    clampToGround: true,
    color: "#2d6a4f",
  },
  // Placement on derived geometry. `placement` and `spacing` resolve when the
  // features are built, so like `geometryTypes` they need a rebuild.
  text: {
    enabled: query.get("text") === "1",
    fromPoint: true,
    fromLine: true,
    fromPolygon: true,
    placement: "line" as Placement,
    spacing: 250,
    maxAngle: 45,
    keepUpright: true,
    textFacing: "upright" as Facing,
    size: 16,
    color: "#ffffff",
    declutter: false,
  },
  billboard: {
    enabled: query.get("billboard") === "1",
    fromPoint: true,
    fromLine: true,
    fromPolygon: true,
    placement: "line" as Placement,
    spacing: 60,
    rotateToLine: true,
    // Flat and frozen in the anchor's east-north-up frame, the arrow's
    // rotation reads as a compass bearing the line tangent is added to.
    billboardFacing: "flat" as Facing,
    rotateWithCamera: false,
    rotation: 0,
    size: 20,
    color: "#ffd166",
    declutter: false,
  },
  // A second layer on the same source, drawn underneath with a wider
  // point/line so the main layer reads as an outlined symbol. The color is
  // deliberately unlike the main materials and the globe, so a missing
  // underlay is obvious rather than blending into the dark background.
  stack: {
    enabled: false,
    sizeDelta: 10,
    widthDelta: 4,
    color: "#00d2ff",
  },
  // Per-feature coloring via FeatureEvaluator; overrides the material colors.
  evaluate: false,
  /** Milliseconds the highlight blends over; 0 applies it at once. */
  transition: Number(query.get("transition") ?? 0),
  /** `opacity` fades the picked feature to 0.2 instead of coloring it. */
  highlight: query.get("highlight") === "opacity" ? "opacity" : "color",
  /** With the `opacity` highlight, fades each feature in from 0 as it enters. */
  fadeIn: query.get("fadeIn") === "1",
};

const geometryTypes = (m: {
  fromPoint?: boolean;
  fromLine: boolean;
  fromPolygon: boolean;
}): SourceGeometryType[] => [
  ...(m.fromPoint ? (["point"] as const) : []),
  ...(m.fromLine ? (["line"] as const) : []),
  ...(m.fromPolygon ? (["polygon"] as const) : []),
];

const buildMaterials = () => ({
  ...(state.point.enabled && {
    point: {
      color: new Color().setStyle(state.point.color),
      size: state.point.size,
      sizeInMeters: false,
      clampToGround: true,
      // Derived vertex points are dense by design, and a stacked layer puts a
      // second sprite at every position. Screen-space decluttering (on by
      // default) would hide exactly what this page exists to show.
      declutter: false,
      geometryTypes: geometryTypes(state.point),
      depthTest: false,
    },
  }),
  ...(state.polyline.enabled && {
    polyline: {
      color: new Color().setStyle(state.polyline.color),
      width: state.polyline.width,
      maxWidth: 100_000,
      clampToGround: state.polyline.clampToGround,
      geometryTypes: geometryTypes(state.polyline),
    },
  }),
  ...(state.polygon.enabled && {
    polygon: {
      color: new Color().setStyle(state.polygon.color),
      clampToGround: state.polygon.clampToGround,
    },
  }),
  // The label string comes from the evaluator, per feature.
  ...(state.text.enabled && {
    text: {
      font: LABEL_FONT,
      geometryTypes: geometryTypes(state.text),
      placement: state.text.placement,
      spacing: state.text.spacing,
      maxAngle: state.text.maxAngle,
      keepUpright: state.text.keepUpright,
      textFacing: state.text.textFacing,
      size: state.text.size,
      sizeInMeters: false,
      clampToGround: true,
      color: new Color().setStyle(state.text.color),
      outlineColor: new Color().setStyle("#111318"),
      outlineWidth: 3,
      declutter: state.text.declutter,
    },
  }),
  ...(state.billboard.enabled && {
    billboard: {
      url: ARROW,
      geometryTypes: geometryTypes(state.billboard),
      placement: state.billboard.placement,
      spacing: state.billboard.spacing,
      rotateToLine: state.billboard.rotateToLine,
      billboardFacing: state.billboard.billboardFacing,
      rotateWithCamera: state.billboard.rotateWithCamera,
      rotation: state.billboard.rotation,
      size: state.billboard.size,
      sizeInMeters: false,
      clampToGround: true,
      transparent: true,
      declutter: state.billboard.declutter,
    },
  }),
});

// The stacked layer mirrors the main layer's derivation config so both consume
// the identical source geometry, and only widens the symbols. It carries no
// polygon material: the fill would hide the layer above it.
const buildUnderlayMaterials = () => ({
  ...(state.point.enabled && {
    point: {
      color: new Color().setStyle(state.stack.color),
      size: state.point.size + state.stack.sizeDelta,
      sizeInMeters: false,
      clampToGround: true,
      declutter: false,
      geometryTypes: geometryTypes(state.point),
    },
  }),
  ...(state.polyline.enabled && {
    polyline: {
      color: new Color().setStyle(state.stack.color),
      width: state.polyline.width + state.stack.widthDelta,
      maxWidth: 100_000,
      clampToGround: state.polyline.clampToGround,
      geometryTypes: geometryTypes(state.polyline),
    },
  }),
});

const buildLayer = (source: typeof geojsonSource): LayerDescription => ({
  type: "vector",
  source,
  ...buildMaterials(),
});

const buildUnderlay = (source: typeof geojsonSource): LayerDescription => ({
  type: "vector",
  source,
  ...buildUnderlayMaterials(),
});

// ── Feature evaluation ──────────────────────────────────────────────────────

// One color per GeoJSON feature, keyed by its `name` property. With the
// `evaluate` check on, every representation of a feature (fill, boundary
// polyline, derived points) shares the feature's color, which makes it easy
// to see that derived geometry carries the source feature's properties.
const GEOJSON_FEATURE_COLORS: Record<string, string> = {
  point: "#ff6b6b",
  multipoint: "#feca57",
  linestring: "#48dbfb",
  multilinestring: "#1dd1a1",
  "polygon-with-hole": "#a55eea",
  multipolygon: "#ff9ff3",
};

// PLATEAU fire-prevention districts, keyed by `urf_function`.
const MVT_FEATURE_COLORS: Record<string, string> = {
  防火地域: "#e74c3c",
  準防火地域: "#f39c12",
};

// ── Picking ─────────────────────────────────────────────────────────────────

// The picked feature's identity. GeoJSON features are keyed by `name` and MVT
// districts by `gml_id`; a feature without either falls back to the pick's
// canonical batch id, which the evaluator reports as `info.batchId`.
const picked = { key: "", batchId: -1, label: "(none)" };

const featureKey = (
  properties: Record<string, unknown> | undefined,
): string | undefined =>
  (properties?.["name"] ?? properties?.["gml_id"]) as string | undefined;

const isPickedFeature = (info: FeatureInfo): boolean => {
  if (picked.key !== "") return featureKey(info.properties) === picked.key;
  return picked.batchId >= 0 && info.batchId === picked.batchId;
};

view.on("featureClick", (info) => {
  const key = info ? featureKey(info.properties) : undefined;
  picked.key = key ?? "";
  picked.batchId = info?.batchId ?? -1;
  picked.label = info
    ? `${key ?? "(no key)"} batchId=${info.batchId}`
    : "(none)";
  for (const layer of layers) layer.forceUpdate();
});

const PICK_HIGHLIGHT = "#ff00ff";

// One evaluator per layer, always attached: it paints the picked feature's
// every representation in the highlight color, and the rest either in the
// per-feature palette (`evaluate` on) or back in its material color.
const materialColorFor = (meshGeomType: string | undefined): string => {
  if (meshGeomType === "point") return state.point.color;
  if (meshGeomType === "polyline") return state.polyline.color;
  if (meshGeomType === "text") return state.text.color;
  if (meshGeomType === "billboard") return state.billboard.color;
  return state.polygon.color;
};

/** Label string: the GeoJSON `name`, or the MVT district's `urf_function`. */
const labelFor = (info: FeatureInfo): string =>
  (info.properties?.["name"] ??
    info.properties?.["urf_function"] ??
    "") as string;

const attachEvaluator = (
  layer: Layer,
  paletteColor: (info: FeatureInfo) => string,
  filters: string[],
) => {
  layer.on("featureUpdated", ({ evaluator }) => {
    evaluator.evaluate(
      (info) => {
        const timing =
          state.transition > 0 ? { duration: state.transition } : undefined;
        const text = info.meshGeomType === "text" && { text: labelFor(info) };
        if (state.highlight === "opacity") {
          return {
            color: new Color().setStyle(paletteColor(info)),
            opacity: isPickedFeature(info) ? 0.2 : 1,
            ...text,
            transition: timing && {
              opacity: state.fadeIn ? { ...timing, enter: 0 } : timing,
            },
          };
        }
        return {
          color: new Color().setStyle(
            isPickedFeature(info) ? PICK_HIGHLIGHT : paletteColor(info),
          ),
          ...text,
          transition: timing && { color: timing },
        };
      },
      { filters },
    );
  });
};

const geojsonColor = (info: FeatureInfo): string =>
  state.evaluate
    ? (GEOJSON_FEATURE_COLORS[(info.properties?.["name"] as string) ?? ""] ??
      "#ffffff")
    : materialColorFor(info.meshGeomType);

const mvtColor = (info: FeatureInfo): string =>
  state.evaluate
    ? (MVT_FEATURE_COLORS[
        (info.properties?.["urf_function"] as string) ?? ""
      ] ?? "#95a5a6")
    : materialColorFor(info.meshGeomType);

const SOURCES = [
  { source: geojsonSource, color: geojsonColor, filters: ["name"] },
  {
    source: mvtSource,
    color: mvtColor,
    filters: ["urf_function", "gml_id"],
  },
];

// Every live layer, in add order. Render order follows it, so each source's
// stacked underlay is added before its main layer.
let layers: Layer[] = [];

const addLayers = () => {
  for (const { source, color, filters } of SOURCES) {
    if (state.stack.enabled) {
      const underlay = view.addLayer(buildUnderlay(source));
      // The underlay keeps its own flat color so the outline stays readable
      // under the palette, but still highlights the picked feature — which is
      // what shows that picking resolves across layers sharing a source.
      attachEvaluator(underlay, () => state.stack.color, filters);
      layers.push(underlay);
    }
    const layer = view.addLayer(buildLayer(source));
    attachEvaluator(layer, color, filters);
    layers.push(layer);
  }
};

addLayers();

const rebuild = () => {
  for (const layer of layers) layer.delete();
  layers = [];
  addLayers();
};

// ── Pane ────────────────────────────────────────────────────────────────────

const pane = new Pane({ title: "geometryTypes" });

const pointFolder = pane.addFolder({ title: "point" });
pointFolder.addBinding(state.point, "enabled");
pointFolder.addBinding(state.point, "fromPoint");
pointFolder.addBinding(state.point, "fromLine");
pointFolder.addBinding(state.point, "fromPolygon");
pointFolder.addBinding(state.point, "size", { min: 2, max: 40, step: 1 });
pointFolder.addBinding(state.point, "color");

const polylineFolder = pane.addFolder({ title: "polyline" });
polylineFolder.addBinding(state.polyline, "enabled");
polylineFolder.addBinding(state.polyline, "fromLine");
polylineFolder.addBinding(state.polyline, "fromPolygon");
polylineFolder.addBinding(state.polyline, "clampToGround");
polylineFolder.addBinding(state.polyline, "width", {
  min: 1,
  max: 20,
  step: 1,
});
polylineFolder.addBinding(state.polyline, "color");

const polygonFolder = pane.addFolder({ title: "polygon" });
polygonFolder.addBinding(state.polygon, "enabled");
polygonFolder.addBinding(state.polygon, "clampToGround");
polygonFolder.addBinding(state.polygon, "color");

const textFolder = pane.addFolder({ title: "text (line placement)" });
textFolder.addBinding(state.text, "enabled");
textFolder.addBinding(state.text, "fromPoint");
textFolder.addBinding(state.text, "fromLine");
textFolder.addBinding(state.text, "fromPolygon");
textFolder.addBinding(state.text, "placement", { options: PLACEMENT_OPTIONS });
textFolder.addBinding(state.text, "spacing", {
  label: "spacing (px)",
  min: 20,
  max: 1000,
  step: 10,
});
textFolder.addBinding(state.text, "maxAngle", { min: 5, max: 180, step: 5 });
textFolder.addBinding(state.text, "keepUpright");
textFolder.addBinding(state.text, "textFacing", {
  options: { upright: "upright", flat: "flat" },
});
textFolder.addBinding(state.text, "size", { min: 6, max: 64, step: 1 });
textFolder.addBinding(state.text, "color");
textFolder.addBinding(state.text, "declutter");

const billboardFolder = pane.addFolder({ title: "billboard (line placement)" });
billboardFolder.addBinding(state.billboard, "enabled");
billboardFolder.addBinding(state.billboard, "fromPoint");
billboardFolder.addBinding(state.billboard, "fromLine");
billboardFolder.addBinding(state.billboard, "fromPolygon");
billboardFolder.addBinding(state.billboard, "placement", {
  options: PLACEMENT_OPTIONS,
});
billboardFolder.addBinding(state.billboard, "spacing", {
  label: "spacing (px)",
  min: 10,
  max: 500,
  step: 5,
});
billboardFolder.addBinding(state.billboard, "rotateToLine");
billboardFolder.addBinding(state.billboard, "billboardFacing", {
  options: { upright: "upright", flat: "flat" },
});
billboardFolder.addBinding(state.billboard, "rotateWithCamera");
billboardFolder.addBinding(state.billboard, "rotation", {
  min: -180,
  max: 180,
  step: 1,
});
billboardFolder.addBinding(state.billboard, "size", {
  min: 6,
  max: 64,
  step: 1,
});
billboardFolder.addBinding(state.billboard, "color");
billboardFolder.addBinding(state.billboard, "declutter");

const stackFolder = pane.addFolder({ title: "stack (2 layers, 1 source)" });
stackFolder.addBinding(state.stack, "enabled");
stackFolder.addBinding(state.stack, "sizeDelta", { min: 0, max: 30, step: 1 });
stackFolder.addBinding(state.stack, "widthDelta", { min: 0, max: 20, step: 1 });
stackFolder.addBinding(state.stack, "color");

const evaluationFolder = pane.addFolder({ title: "feature evaluation" });
evaluationFolder.addBinding(state, "evaluate");
evaluationFolder.addBinding(state, "transition", {
  min: 0,
  max: 3000,
  step: 50,
  label: "transition ms",
});

const pickingFolder = pane.addFolder({ title: "picking" });
const pickedBinding = pickingFolder.addBinding(picked, "label", {
  label: "picked",
  readonly: true,
  interval: 200,
});

// The readonly picked monitor must not rebuild the layers when it refreshes.
pane.on("change", (ev) => {
  if (ev.target !== pickedBinding) rebuild();
});

// Camera shortcuts for the two datasets.
const cameraFolder = pane.addFolder({ title: "camera" });
const GEOJSON_CAMERA = {
  lng: 140.12,
  lat: 35.66,
  height: 9_000,
  heading: 0,
  pitch: -60,
  roll: 0,
};
cameraFolder
  .addButton({ title: "GeoJSON cluster (Chiba)" })
  .on("click", () => view.setCamera(GEOJSON_CAMERA));
cameraFolder.addButton({ title: "MVT districts (Tokyo)" }).on("click", () =>
  view.setCamera({
    lng: 139.75,
    lat: 35.6,
    height: 30_000,
    heading: 0,
    pitch: -70,
    roll: 0,
  }),
);

view.setCamera(GEOJSON_CAMERA);
