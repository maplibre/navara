/**
 * A probe page for `TimeSeriesFloodMeshDesc`: the synthetic series of
 * `probeFixture.ts`, loaded from its url, seen straight down over a black
 * globe, colored by its properties with unblended, unlit colors. A script
 * drives it through `window.__navaraProbe` (see `probeCheck.mjs`).
 */
import ThreeView, {
  Color,
  geodeticToVector3,
  vector3ToGeodetic,
} from "@navaramap/three";
import { exposeDebugProbe, waitIdle } from "@navaramap/three-testing";

import {
  sampleTimeSeriesFlood,
  TimeSeriesFloodMeshDesc,
  type TimeSeriesFloodColorBy,
  type TimeSeriesFloodExtent,
  type TimeSeriesFloodMeshConfig,
  type TimeSeriesFloodSeries,
} from "../src";

import { PROBE_GRID, PROBE_HEIGHT, PROBE_WIDTH } from "./probeFixture";

type Descriptions = { mesh: TimeSeriesFloodMeshConfig };

const view = new ThreeView<Descriptions>();
await view.init();
view.registerMesh("timeSeriesFlood", TimeSeriesFloodMeshDesc);
view.globe.color = new Color().setStyle("#000000");

const center = {
  lng: PROBE_GRID.lngOffset + (PROBE_WIDTH / 2) * PROBE_GRID.lngStep,
  lat: PROBE_GRID.latOffset + (PROBE_HEIGHT / 2) * PROBE_GRID.latStep,
};
view.setCamera({ ...center, height: 900, heading: 0, pitch: -90, roll: 0 });

const color = (style: string) => new Color().setStyle(style);
/** The colors a script tells apart: one per class, and the missing color. */
export const PALETTE = {
  red: "#ff0000",
  green: "#00ff00",
  blue: "#0000ff",
  yellow: "#ffff00",
  magenta: "#ff00ff",
  cyan: "#00ffff",
};
const COLOR_BYS: Record<
  string,
  (interpolate?: boolean, hideMissing?: boolean) => TimeSeriesFloodColorBy
> = {
  // Each kind its color, the missing one cyan, or none when hidden.
  kind: (interpolate, hideMissing) => ({
    property: "kind",
    scale: {
      type: "category",
      values: [1, 2, 3, 4],
      colors: [PALETTE.red, PALETTE.green, PALETTE.blue, PALETTE.yellow].map(
        color,
      ),
      other: color(PALETTE.magenta),
    },
    interpolate,
    opacity: 1,
    missing: hideMissing ? null : color(PALETTE.cyan),
    transition: 0,
  }),
  // Below 10, from 10, from 20.
  value: (interpolate, hideMissing) => ({
    property: "value",
    scale: {
      type: "threshold",
      breaks: [10, 20],
      colors: [PALETTE.red, PALETTE.green, PALETTE.blue].map(color),
    },
    interpolate,
    opacity: 1,
    missing: hideMissing ? null : color(PALETTE.cyan),
    transition: 0,
  }),
};

type Style = {
  frame: number;
  extent: TimeSeriesFloodExtent;
  colorBy: string | null;
  interpolate?: boolean;
  hideMissing?: boolean;
};
let style: Style = { frame: 0, extent: "frame", colorBy: "kind" };
const state = {
  loaded: false,
  loads: 0,
  errors: [] as string[],
  /** `load` events after a delete, which must never come. */
  loadsAfterDelete: 0,
  added: 0,
  deleted: 0,
};
let series: TimeSeriesFloodSeries | undefined;
let loading: Promise<void> = Promise.resolve();

const timeSeriesFlood = () => ({
  frame: style.frame,
  extent: style.extent,
  colorBy: style.colorBy
    ? COLOR_BYS[style.colorBy](style.interpolate, style.hideMissing)
    : null,
});

const add = () => {
  const handle = view.addMesh<TimeSeriesFloodMeshDesc>({
    timeSeriesFlood: { url: "/probe.zarr", ...timeSeriesFlood() },
  });
  state.added++;
  state.loaded = false;
  let deleted = false;
  handle.on("deleted", () => (deleted = true));
  loading = new Promise((resolve) => {
    handle.ref.on("load", (loaded) => {
      if (deleted) state.loadsAfterDelete++;
      state.loads++;
      state.loaded = true;
      series = loaded;
      resolve();
    });
    handle.ref.on("error", (error) => {
      state.errors.push(String(error));
      resolve();
    });
  });
  return handle;
};
let water: ReturnType<typeof add> | undefined = add();

const update = (patch: Partial<Style>) => {
  style = { ...style, ...patch };
  water?.update({ timeSeriesFlood: timeSeriesFlood() });
};

/** The screen position of the center of cell `x`, `y`, in CSS pixels. */
const screenOf = (x: number, y: number) => {
  const point = geodeticToVector3({
    lng: PROBE_GRID.lngOffset + (x + 0.5) * PROBE_GRID.lngStep,
    lat: PROBE_GRID.latOffset + (y + 0.5) * PROBE_GRID.latStep,
    height: 10,
  }).project(view.camera.raw);
  const canvas = view.canvas.getBoundingClientRect();
  return [
    canvas.left + ((point.x + 1) / 2) * canvas.width,
    canvas.top + ((1 - point.y) / 2) * canvas.height,
  ];
};

exposeDebugProbe(view, () => ({ ...state, style }), {
  setFrame: (frame: number) => update({ frame }),
  setExtent: (extent: TimeSeriesFloodExtent) => update({ extent }),
  /**
   * Colors by `kind` (category) or `value` (threshold), or as water; with
   * `hideMissing`, draws nothing where the value is missing.
   */
  setColorBy: (
    colorBy: string | null,
    interpolate?: boolean,
    hideMissing?: boolean,
  ) => update({ colorBy, interpolate, hideMissing }),
  /** Deletes the mesh. */
  remove: () => {
    water?.delete();
    water = undefined;
    state.deleted++;
  },
  /** Adds the mesh again, loading its url anew. */
  add: () => {
    water ??= add();
    return loading;
  },
  /** Every cell's center: its column, row, position and screen position. */
  cells: () =>
    Array.from({ length: PROBE_WIDTH * PROBE_HEIGHT }, (_, i) => {
      const x = i % PROBE_WIDTH;
      const y = Math.floor(i / PROBE_WIDTH);
      return {
        x,
        y,
        lng: PROBE_GRID.lngOffset + (x + 0.5) * PROBE_GRID.lngStep,
        lat: PROBE_GRID.latOffset + (y + 0.5) * PROBE_GRID.latStep,
        screen: screenOf(x, y),
      };
    }),
  /** The height in meters of what the depth buffer holds at a screen position. */
  heightAt: ([x, y]: number[]) => {
    const picked = view.pickDepthPosition(x, y);
    return picked ? vector3ToGeodetic(picked).height : null;
  },
  /** `sampleTimeSeriesFlood` at a cell center. */
  sample: (
    position: { lng: number; lat: number },
    frame: number | "max",
    interpolate: boolean,
  ) =>
    series && sampleTimeSeriesFlood(series, position, frame, { interpolate }),
  palette: () => PALETTE,
  settle: async (timeoutMs: number) => {
    await loading;
    return waitIdle(view, timeoutMs);
  },
});
