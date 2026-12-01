/**
 * Debug page for the `gradient` option of `PolylineMeshDesc`.
 *
 * One row per gradient setting and two columns: `clampToGround` on the left,
 * a line 5 m above the ellipsoid on the right. Each line bends twice and turns
 * one sharp corner, so the progress must run on across joints.
 *
 * The "oracle" row is a straight line whose gradient changes color and
 * opacity. Below it, short solid lines carry the color and opacity that a
 * linear interpolation of its stops gives at a few progress values, so a
 * pixel of the gradient line over a reference line must match it.
 * `window.__gradientProbe` returns the canvas pixel of a position for a
 * script that compares them.
 *
 * The "route" row is a route that fades in 40 m ahead of a vehicle and fades
 * out at its far end; the pane's "vehicle" slider moves the vehicle along it.
 * The fade's stop is the 40 m over the mesh's `lineLength`.
 *
 * The "hidden half" row (3D column only) holds a line 40 m up whose second
 * half fades out to opacity 0, drawn before a cyan line 5 m up under it.
 * Where the upper line is invisible, it must not hide the cyan line.
 *
 * `?case=layer` (or the "layers" camera button) shows the `gradient` of
 * `vector` layer `polyline` materials on lines about 20 km long of `geojson`
 * sources with `lineMetrics: true`, which cross several tile boundaries: a
 * draped line (top), a `tiled` line
 * 30 m up with a stepped gradient (middle) and an untiled line 30 m up
 * (third row). Their progress is MapLibre's `line-progress`, by Web Mercator
 * length over the whole line, so the straight east-west lines change color
 * evenly with longitude across tile boundaries. The draped line's colors
 * repeat on a thin `PolylineMeshDesc` just south of it, whose progress, in
 * meters along an east-west line, is the same. The bottom row draws the
 * stepped gradient on a draped line and on the outline of a polygon around
 * it (`geometryTypes: ["line", "polygon"]`): an outline has no progress, so
 * it is blue, the color at progress 0, in every tile. Below it, a draped line
 * with a gradient on a source without `lineMetrics` has no progress either:
 * it draws its gray `color`, and the console warns once.
 *
 * `?case=long` looks down at the start of a `PolylineMeshDesc` about 50 km
 * long whose gradient fades it in over its first 40 m (a stop at
 * 40 / `lineLength`), next to 10 m ticks: the fade must end near the 40 m
 * tick, within a ramp texel of about 12 m.
 */
import ThreeView, {
  Color,
  fetchFontFamilyFromCss,
  geodeticToVector3,
  type LatLngHeight,
  type LineGradientStop,
  type MeshHandle,
} from "@navaramap/three";
import type { PolylineMeshDesc } from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { Pane } from "tweakpane";

const params = {
  width: 10,
  gradient: true,
  /** Where the vehicle is on the route, from its start (0) to its end (1). */
  vehicle: 0.2,
  /** Meters over which the route fades in ahead of the vehicle. */
  fadeIn: 40,
};

const PINK = "#ff4f9a";

const stop = (
  progress: number,
  style: string,
  opacity = 1,
): LineGradientStop => ({
  progress,
  color: new Color().setStyle(style),
  opacity,
});

type Row = {
  label: string;
  gradient: LineGradientStop[];
  style?: {
    dashArray?: number[];
    cap?: "butt" | "round" | "square";
    blur?: number;
  };
};

// Transparent at both ends, opaque from 10 % to 90 %.
const FADE_IN_OUT = [
  stop(0, PINK, 0),
  stop(0.1, PINK),
  stop(0.9, PINK),
  stop(1, PINK, 0),
];

const ROWS: Row[] = [
  { label: "fade in and out", gradient: FADE_IN_OUT },
  {
    label: "green, yellow, red",
    gradient: [stop(0, "#00c853"), stop(0.5, "#ffd600"), stop(1, "#d50000")],
  },
  {
    label: "hard step at 0.5",
    gradient: [
      stop(0, "#2979ff"),
      stop(0.5, "#2979ff"),
      stop(0.5, "#ff9100"),
      stop(1, "#ff9100"),
    ],
  },
  {
    label: "clamped: stops at 0.3 and 0.7",
    gradient: [stop(0.3, "#2979ff"), stop(0.7, "#d50000")],
  },
  {
    label: "fade + dashArray [2, 2] round",
    gradient: FADE_IN_OUT,
    style: { dashArray: [2, 2], cap: "round" },
  },
  {
    label: "fade + blur 4 + round cap",
    gradient: FADE_IN_OUT,
    style: { blur: 4, cap: "round" },
  },
  {
    label: "fade + square cap",
    gradient: [stop(0, "#2979ff", 0.2), stop(1, "#d50000")],
    style: { cap: "square" },
  },
];

/** The oracle line's stops: color and opacity both change. */
const ORACLE = [
  stop(0, "#0000ff"),
  stop(0.25, "#00ff00", 0.4),
  stop(1, "#ff0000"),
];
/** Progress values the reference lines sample the oracle at. */
const ORACLE_SAMPLES = [0.05, 0.125, 0.25, 0.4, 0.625, 0.9];

/**
 * The oracle: at `progress`, the straight sRGB interpolation of the
 * bracketing stops, clamped below the first and above the last.
 */
const interpolate = (
  stops: LineGradientStop[],
  progress: number,
): { color: Color; opacity: number } => {
  const srgb = (s: LineGradientStop) => [...s.color.srgb().toArray()];
  let upper = stops.findIndex((s) => s.progress > progress);
  if (upper === -1) upper = stops.length - 1;
  const lower = Math.max(upper - 1, 0);
  const a = stops[lower];
  const b = stops[upper];
  const t =
    b.progress > a.progress
      ? Math.min(
          Math.max((progress - a.progress) / (b.progress - a.progress), 0),
          1,
        )
      : 1;
  const [r, g, bl] = srgb(a).map((c, i) => c + (srgb(b)[i] - c) * t);
  return {
    color: new Color(r, g, bl),
    opacity: (a.opacity ?? 1) + ((b.opacity ?? 1) - (a.opacity ?? 1)) * t,
  };
};

// ── Layout (degrees) ────────────────────────────────────────────────────────

const ORIGIN = { lng: 140.1, lat: 35.7 };
const COLUMN_WIDTH = 0.012;
const COLUMN_GAP = 0.004;
const ROW_STEP = 0.0022;
const COLUMNS = ["clampToGround", "3D"];
const UNCLAMPED_HEIGHT = 5;
const ORACLE_ROW = ROWS.length;
const ROUTE_ROW = ORACLE_ROW + 1;
const HIDDEN_ROW = ROUTE_ROW + 1;
const ROW_COUNT = HIDDEN_ROW + 1;

const columnLng = (column: number): number =>
  ORIGIN.lng + column * (COLUMN_WIDTH + COLUMN_GAP);
const rowLat = (row: number): number => ORIGIN.lat - row * ROW_STEP;

/** A cell's line: two shallow bends, then a sharp corner. */
const cellPositions = (column: number, row: number): LatLngHeight[] => {
  const lng = columnLng(column);
  const lat = rowLat(row);
  const at = (x: number, y: number): LatLngHeight => ({
    lng: lng + x * COLUMN_WIDTH,
    lat: lat + y * ROW_STEP,
    height: 0,
  });
  return [
    at(0, 0),
    at(0.3, 0),
    at(0.45, 0.3),
    at(0.6, 0),
    at(0.8, 0),
    at(0.88, 0.35),
    at(0.96, 0),
    at(1, 0),
  ];
};

const oraclePositions = (column: number): LatLngHeight[] => [
  { lng: columnLng(column), lat: rowLat(ORACLE_ROW), height: 0 },
  {
    lng: columnLng(column) + COLUMN_WIDTH,
    lat: rowLat(ORACLE_ROW),
    height: 0,
  },
];

/** Where the reference lines run, south of the oracle line. */
const REFERENCE_OFFSET = 0.0006;
const REFERENCE_HALF_LENGTH = 0.00012;

// ── View ────────────────────────────────────────────────────────────────────

const LABEL_FONT = "PolylineGradientLabels";

const view = new ThreeView<DefaultDescriptions>({ debug: true });
view.addPlugin(new DefaultPlugin());
await view.init();

view.addFontFamily(
  await fetchFontFamilyFromCss(
    LABEL_FONT,
    "https://fonts.googleapis.com/css2?family=Noto+Sans:wght@600",
  ),
);

view.addLayer({ type: "terrain", ellipsoid: {} });
view.globe.color = new Color().setStyle("#12233a");

const lineStyle = (column: number) => ({
  width: params.width,
  maxWidth: 1_000_000,
  clampToGround: column === 0,
  height: column === 0 ? 0 : UNCLAMPED_HEIGHT,
  // Shown when the gradient is off.
  color: new Color().setStyle("#ffffff"),
});

const rowMeshes: MeshHandle<PolylineMeshDesc>[][] = COLUMNS.map((_, column) =>
  ROWS.map((row, index) =>
    view.addMesh<PolylineMeshDesc>({
      polyline: {
        positions: cellPositions(column, index),
        ...lineStyle(column),
        ...row.style,
        gradient: row.gradient,
      },
      lit: false,
    }),
  ),
);

const oracleMeshes = COLUMNS.map((_, column) =>
  view.addMesh<PolylineMeshDesc>({
    polyline: {
      positions: oraclePositions(column),
      ...lineStyle(column),
      gradient: ORACLE,
    },
    lit: false,
  }),
);

// The reference lines: solid, in the oracle's color and opacity.
for (let column = 0; column < COLUMNS.length; column++) {
  for (const progress of ORACLE_SAMPLES) {
    const { color, opacity } = interpolate(ORACLE, progress);
    const lng = columnLng(column) + progress * COLUMN_WIDTH;
    const lat = rowLat(ORACLE_ROW) - REFERENCE_OFFSET;
    view.addMesh<PolylineMeshDesc>({
      polyline: {
        positions: [
          { lng: lng - REFERENCE_HALF_LENGTH, lat, height: 0 },
          { lng: lng + REFERENCE_HALF_LENGTH, lat, height: 0 },
        ],
        ...lineStyle(column),
        color,
        opacity,
        transparent: true,
      },
      lit: false,
    });
  }
}

// ── Route: fades in ahead of a vehicle ─────────────────────────────────────

const routeOf = (column: number): LatLngHeight[] =>
  cellPositions(column, ROUTE_ROW);

/** Meters between two positions, along the chord. */
const distance = (a: LatLngHeight, b: LatLngHeight): number =>
  geodeticToVector3({ ...a, height: 0 }).distanceTo(
    geodeticToVector3({ ...b, height: 0 }),
  );

/** The route from the vehicle at `fraction` of its length. */
const routeAhead = (
  route: LatLngHeight[],
  fraction: number,
): LatLngHeight[] => {
  const lengths = route.slice(1).map((p, i) => distance(route[i], p));
  const total = lengths.reduce((sum, l) => sum + l, 0);
  let along = fraction * total;
  let segment = 0;
  while (segment < lengths.length - 1 && along > lengths[segment]) {
    along -= lengths[segment];
    segment++;
  }
  const t = Math.min(along / lengths[segment], 1);
  const a = route[segment];
  const b = route[segment + 1];
  const vehicle = {
    lng: a.lng + (b.lng - a.lng) * t,
    lat: a.lat + (b.lat - a.lat) * t,
    height: 0,
  };
  return [vehicle, ...route.slice(segment + 1)];
};

/**
 * Stops that fade a line of `lineLength` meters in over its first `fadeIn`
 * meters and out over its last 5 %.
 */
const fadeAhead = (lineLength: number): LineGradientStop[] => [
  stop(0, PINK, 0),
  stop(Math.min(params.fadeIn / lineLength, 0.5), PINK),
  stop(0.95, PINK),
  stop(1, PINK, 0),
];

const routeMeshes = COLUMNS.map((_, column) =>
  view.addMesh<PolylineMeshDesc>({
    polyline: {
      ...lineStyle(column),
      positions: routeAhead(routeOf(column), params.vehicle),
      cap: "round",
    },
    lit: false,
  }),
);

// The fade's stop comes from the length the mesh measures progress on, so it
// can only follow the update that rebuilds the line.
const moveVehicle = () => {
  routeMeshes.forEach((mesh, column) => {
    mesh.update({
      polyline: { positions: routeAhead(routeOf(column), params.vehicle) },
    });
    mesh.update({
      polyline: {
        gradient: params.gradient ? fadeAhead(mesh.ref.lineLength) : [],
      },
    });
  });
};
moveVehicle();

// ── Labels ──────────────────────────────────────────────────────────────────

// ── Hidden half: an invisible stretch hides nothing behind it ──────────────

const hiddenPositions = (height: number): LatLngHeight[] => [
  { lng: columnLng(1), lat: rowLat(HIDDEN_ROW), height },
  { lng: columnLng(1) + COLUMN_WIDTH, lat: rowLat(HIDDEN_ROW), height },
];
/** Drawn first, so an invisible stretch that wrote depth would hide the line under it. */
const HIDDEN_HALF = [
  stop(0, PINK),
  stop(0.4, PINK),
  stop(0.5, PINK, 0),
  stop(1, PINK, 0),
];
const hiddenMesh = view.addMesh<PolylineMeshDesc>({
  polyline: {
    ...lineStyle(1),
    positions: hiddenPositions(0),
    height: 40,
    gradient: HIDDEN_HALF,
  },
  lit: false,
});
view.addMesh<PolylineMeshDesc>({
  polyline: {
    ...lineStyle(1),
    positions: hiddenPositions(0),
    color: new Color().setStyle("#00e5ff"),
    // Blended, so it draws after the line above it.
    transparent: true,
    opacity: 0.99,
  },
  lit: false,
});

const labelOf = (row: number): string =>
  row === ORACLE_ROW
    ? "oracle (references below)"
    : row === HIDDEN_ROW
      ? "hidden half over a cyan line"
      : row === ROUTE_ROW
        ? "route ahead of a vehicle"
        : ROWS[row].label;

const labelFeatures = () => {
  const features = [];
  for (let row = 0; row < ROW_COUNT; row++) {
    features.push({
      type: "Feature" as const,
      properties: { label: labelOf(row) },
      geometry: {
        type: "Point" as const,
        coordinates: [ORIGIN.lng - 0.008, rowLat(row)],
      },
    });
  }
  COLUMNS.forEach((label, column) => {
    features.push({
      type: "Feature" as const,
      properties: { label },
      geometry: {
        type: "Point" as const,
        coordinates: [columnLng(column) + COLUMN_WIDTH / 2, rowLat(-0.8)],
      },
    });
  });
  return { type: "FeatureCollection" as const, features };
};

const labelLayer = view.addLayer({
  type: "vector",
  source: view.addSource({ type: "geojson", data: labelFeatures() }),
  text: {
    font: LABEL_FONT,
    size: 13,
    sizeInMeters: false,
    clampToGround: true,
    color: new Color().setStyle("#ffffff"),
    outlineColor: new Color().setStyle("#12233a"),
    outlineWidth: 3,
    declutter: false,
  },
});
labelLayer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(
    ({ properties }) => ({ text: String(properties?.["label"] ?? "") }),
    { filters: ["label"] },
  );
});

// ── Pane ────────────────────────────────────────────────────────────────────

const allMeshes = () => [...rowMeshes.flat(), ...oracleMeshes, hiddenMesh];

const applyGradient = () => {
  allMeshes().forEach((mesh) => {
    const index = rowMeshes.flat().indexOf(mesh);
    const gradient =
      mesh === hiddenMesh
        ? HIDDEN_HALF
        : index === -1
          ? ORACLE
          : ROWS[index % ROWS.length].gradient;
    mesh.update({ polyline: { gradient: params.gradient ? gradient : [] } });
  });
  moveVehicle();
};

const pane = new Pane({ title: "Polyline gradient" });
pane.addBinding(params, "gradient").on("change", applyGradient);
pane
  .addBinding(params, "width", { min: 1, max: 30, step: 1 })
  .on("change", ({ value }) => {
    for (const mesh of [...allMeshes(), ...routeMeshes]) {
      mesh.update({ polyline: { width: value } });
    }
  });
pane
  .addBinding(params, "vehicle", { min: 0, max: 0.95, step: 0.005 })
  .on("change", moveVehicle);
pane
  .addBinding(params, "fadeIn", { label: "fade in (m)", min: 5, max: 200 })
  .on("change", moveVehicle);

const CAMERA_TARGET = {
  lng: columnLng(0) + COLUMN_WIDTH + COLUMN_GAP / 2 - 0.003,
  lat: rowLat(ROW_COUNT / 2 - 0.5),
};
const topDown = () =>
  view.setCamera({
    ...CAMERA_TARGET,
    height: 3_400,
    heading: 0,
    pitch: -90,
    roll: 0,
  });
// ── Layers: a gradient over tiles ──────────────────────────────────────────

const LAYER_LINE = { west: 140.14, east: 140.34, lat: 35.62 };
const LAYER_ROW_STEP = 0.012;
const RAINBOW = [
  stop(0, "#2979ff", 0),
  stop(0.1, "#2979ff"),
  stop(0.3, "#00e5ff"),
  stop(0.5, "#00c853"),
  stop(0.7, "#ffd600"),
  stop(1, "#d50000"),
];
const STEPS = [
  stop(0, "#2979ff"),
  stop(0.25, "#2979ff"),
  stop(0.25, "#ff9100"),
  stop(0.5, "#ff9100"),
  stop(0.5, "#d50000"),
  stop(0.75, "#d50000"),
  stop(0.75, "#00c853"),
];

/** A straight east-west line, row `row` of the layer section. */
const layerLine = (row: number): LatLngHeight[] => [
  {
    lng: LAYER_LINE.west,
    lat: LAYER_LINE.lat - row * LAYER_ROW_STEP,
    height: 0,
  },
  {
    lng: LAYER_LINE.east,
    lat: LAYER_LINE.lat - row * LAYER_ROW_STEP,
    height: 0,
  },
];
/** The middle row zigzags, so its stepped gradient bends with it. */
const zigzag = (row: number): number[][] =>
  Array.from({ length: 9 }, (_, i) => [
    LAYER_LINE.west + ((LAYER_LINE.east - LAYER_LINE.west) * i) / 8,
    LAYER_LINE.lat - row * LAYER_ROW_STEP + (i % 2 ? 0.003 : 0),
  ]);
const lineSource = (coordinates: number[][], lineMetrics = true) =>
  view.addSource({
    type: "geojson",
    data: {
      type: "Feature",
      properties: {},
      geometry: { type: "LineString", coordinates },
    },
    lineMetrics,
  });
const toLonLat = (line: LatLngHeight[]) => line.map((p) => [p.lng, p.lat]);

view.addLayer({
  type: "vector",
  source: lineSource(toLonLat(layerLine(0))),
  polyline: { width: 10, clampToGround: true, gradient: RAINBOW },
});
view.addLayer({
  type: "vector",
  source: lineSource(zigzag(1)),
  polyline: {
    width: 10,
    clampToGround: false,
    tiled: true,
    height: 30,
    gradient: STEPS,
    lit: false,
  },
});
view.addLayer({
  type: "vector",
  source: lineSource(toLonLat(layerLine(2))),
  polyline: {
    width: 10,
    clampToGround: false,
    height: 30,
    gradient: FADE_IN_OUT,
    lit: false,
  },
});
// A polygon outline has no progress: it takes the color at progress 0.
const outlineRow = LAYER_LINE.lat - 3 * LAYER_ROW_STEP;
view.addLayer({
  type: "vector",
  source: view.addSource({
    type: "geojson",
    data: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "LineString",
            coordinates: [
              [LAYER_LINE.west, outlineRow],
              [LAYER_LINE.east, outlineRow],
            ],
          },
        },
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [LAYER_LINE.west, outlineRow - 0.004],
                [LAYER_LINE.east, outlineRow - 0.004],
                [LAYER_LINE.east, outlineRow + 0.004],
                [LAYER_LINE.west, outlineRow + 0.004],
                [LAYER_LINE.west, outlineRow - 0.004],
              ],
            ],
          },
        },
      ],
    },
    lineMetrics: true,
  }),
  polyline: {
    width: 6,
    clampToGround: true,
    geometryTypes: ["line", "polygon"],
    gradient: STEPS,
  },
});
// Without `lineMetrics` the source keeps no progress: the line draws `color`.
view.addLayer({
  type: "vector",
  source: lineSource(toLonLat(layerLine(4)), false),
  polyline: {
    width: 10,
    clampToGround: true,
    color: new Color().setStyle("#9e9e9e"),
    gradient: RAINBOW,
  },
});

// The draped line's reference: the same gradient on a mesh, a little south.
view.addMesh<PolylineMeshDesc>({
  polyline: {
    positions: layerLine(0).map((p) => ({ ...p, lat: p.lat - 0.0012 })),
    width: 3,
    maxWidth: 1_000_000,
    clampToGround: true,
    gradient: RAINBOW,
  },
  lit: false,
});

const layersView = () =>
  view.setCamera({
    lng: (LAYER_LINE.west + LAYER_LINE.east) / 2,
    lat: LAYER_LINE.lat - 2 * LAYER_ROW_STEP,
    height: 34_000,
    heading: 0,
    pitch: -90,
    roll: 0,
  });

const cameraFolder = pane.addFolder({ title: "camera" });
cameraFolder.addButton({ title: "layers" }).on("click", layersView);
cameraFolder.addButton({ title: "top down" }).on("click", topDown);
cameraFolder.addButton({ title: "oblique" }).on("click", () =>
  view.setCamera({
    lng: CAMERA_TARGET.lng,
    lat: rowLat(ROW_COUNT) - 0.012,
    height: 900,
    heading: 0,
    pitch: -30,
    roll: 0,
  }),
);
// ── Long line: a 40 m fade at the start of a 50 km line ────────────────────

const LONG_LINE = { lng: 140.0, lat: 35.5, length: 0.55 };
const longLine = view.addMesh<PolylineMeshDesc>({
  polyline: {
    positions: [
      { lng: LONG_LINE.lng, lat: LONG_LINE.lat, height: 0 },
      { lng: LONG_LINE.lng + LONG_LINE.length, lat: LONG_LINE.lat, height: 0 },
    ],
    width: 12,
    clampToGround: true,
  },
  lit: false,
});
longLine.update({
  polyline: {
    gradient: [
      stop(0, PINK, 0),
      stop(Math.min(40 / longLine.ref.lineLength, 1), PINK),
    ],
  },
});
// Ticks every 10 m along the line's first 80 m, the 40 m one longer.
const metersPerDegree =
  (2 * Math.PI * 6_378_137 * Math.cos((LONG_LINE.lat * Math.PI) / 180)) / 360;
for (let meters = 0; meters <= 80; meters += 10) {
  const lng = LONG_LINE.lng + meters / metersPerDegree;
  const half = meters === 40 ? 0.00012 : 0.00006;
  view.addMesh<PolylineMeshDesc>({
    polyline: {
      positions: [
        { lng, lat: LONG_LINE.lat + 0.00008, height: 0 },
        { lng, lat: LONG_LINE.lat + 0.00008 + half, height: 0 },
      ],
      width: 2,
      clampToGround: true,
      color: new Color().setStyle("#ffffff"),
    },
    lit: false,
  });
}

const caseParam = new URLSearchParams(location.search).get("case");
if (caseParam === "layer") {
  layersView();
} else if (caseParam === "long") {
  view.setCamera({
    lng: LONG_LINE.lng + 40 / metersPerDegree,
    lat: LONG_LINE.lat,
    height: 120,
    heading: 0,
    pitch: -90,
    roll: 0,
  });
} else {
  topDown();
}

// ── Probe ───────────────────────────────────────────────────────────────────

/** Canvas pixel (CSS px, origin top left) of a position on the ground. */
const screenOf = (lng: number, lat: number, height = 0) => {
  const ndc = geodeticToVector3({ lng, lat, height }).project(view.camera.raw);
  const rect = view.canvas.getBoundingClientRect();
  return {
    x: rect.left + ((ndc.x + 1) / 2) * rect.width,
    y: rect.top + ((1 - ndc.y) / 2) * rect.height,
  };
};

(window as unknown as Record<string, unknown>).__gradientProbe = {
  /**
   * The oracle samples of a column: where the gradient line and its
   * reference line lie on the screen at each sampled progress.
   */
  samples: (column: number) =>
    ORACLE_SAMPLES.map((progress) => {
      const lng = columnLng(column) + progress * COLUMN_WIDTH;
      const height = column === 0 ? 0 : UNCLAMPED_HEIGHT;
      return {
        progress,
        line: screenOf(lng, rowLat(ORACLE_ROW), height),
        reference: screenOf(lng, rowLat(ORACLE_ROW) - REFERENCE_OFFSET, height),
      };
    }),
  /**
   * Where the hidden-half row's lines lie on the screen: in the upper line's
   * opaque half and in its invisible half.
   */
  hiddenSamples: () =>
    [0.2, 0.75].map((progress) => ({
      progress,
      point: screenOf(
        columnLng(1) + progress * COLUMN_WIDTH,
        rowLat(HIDDEN_ROW),
        UNCLAMPED_HEIGHT,
      ),
    })),
  /** Each route mesh's `lineLength`, and the sum of its chords. */
  routeLengths: () =>
    routeMeshes.map((mesh, column) => {
      const route = routeAhead(routeOf(column), params.vehicle);
      return {
        lineLength: mesh.ref.lineLength,
        chords: route
          .slice(1)
          .reduce((sum, p, i) => sum + distance(route[i], p), 0),
      };
    }),
  /**
   * Where the layer section's draped line (row 0), its untiled line (row 2,
   * 30 m up) and its line without `lineMetrics` (row 4) lie on the screen at
   * a longitude, with the progress there.
   */
  layerSample: (lng: number) => ({
    progress: (lng - LAYER_LINE.west) / (LAYER_LINE.east - LAYER_LINE.west),
    draped: screenOf(lng, LAYER_LINE.lat),
    untiled: screenOf(lng, LAYER_LINE.lat - 2 * LAYER_ROW_STEP, 30),
    withoutLineMetrics: screenOf(lng, LAYER_LINE.lat - 4 * LAYER_ROW_STEP),
  }),
  /** Looks straight down at a place, from `height` meters. */
  lookAt: (lng: number, lat: number, height: number) =>
    view.setCamera({ lng, lat, height, heading: 0, pitch: -90, roll: 0 }),
  setGradient: (on: boolean) => {
    params.gradient = on;
    pane.refresh();
    applyGradient();
  },
  setVehicle: (fraction: number) => {
    params.vehicle = fraction;
    pane.refresh();
    moveVehicle();
  },
};
