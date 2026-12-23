import ThreeView, { Color } from "@navaramap/three";
import type { DefaultDescriptions } from "@navaramap/three-default-plugin";
import type { Feature, FeatureCollection, LineString, Point } from "geojson";
import type { FolderApi } from "tweakpane";

import type { LocalFrame, LocalPoint, WalkArea } from "./walkArea";
import { bounds, edges, EPSILON, offset, type WalkField } from "./walkField";

const BOUNDARY = "#ffd400";
const GRID = "#19e6a8";
/** Metres between the probes along a polygon edge. */
const SAMPLE = 0.25;
const MAX_CELLS = 50_000;

/**
 * Draws what the field is, once ticked in the folder: the runs of polygon
 * edges with standable ground on one side only (the boundary the walkers
 * slide along), and a grid of the standable points. Both are read back from
 * the field's `distance`, so they show what the walkers see, not the
 * polygons.
 */
export const addFieldView = (
  view: ThreeView<DefaultDescriptions>,
  folder: FolderApi,
  frame: LocalFrame,
  initial: { area: WalkArea; field: WalkField | undefined },
) => {
  const options = { boundary: false, grid: false, spacing: 1 };
  const readout = { text: "" };
  let current = initial;
  let summary = { runs: 0, edges: 0, standable: 0, cells: 0, ms: 0 };

  const line = (a: LocalPoint, b: LocalPoint): Feature<LineString> => ({
    type: "Feature",
    properties: {},
    geometry: {
      type: "LineString",
      coordinates: [frame.toPosition(a), frame.toPosition(b)],
    },
  });
  const point = (p: LocalPoint): Feature<Point> => ({
    type: "Feature",
    properties: {},
    geometry: { type: "Point", coordinates: frame.toPosition(p) },
  });

  const build = (): FeatureCollection => {
    const started = performance.now();
    const { area, field } = current;
    const features: Feature[] = [];
    summary = { runs: 0, edges: 0, standable: 0, cells: 0, ms: 0 };
    if (field) {
      const standable = (p: LocalPoint) => field.distance(p).d < 0;
      const rings = area.features.flatMap((f) =>
        f.kind === "polygon" ? f.rings : [],
      );
      const outline = edges(rings);
      summary.edges = outline.length;
      if (options.boundary) {
        for (const { a, b, normal } of outline) {
          const length = Math.hypot(b.east - a.east, b.north - a.north);
          const n = Math.max(2, Math.ceil(length / SAMPLE));
          const at = (t: number): LocalPoint => ({
            east: a.east + t * (b.east - a.east),
            north: a.north + t * (b.north - a.north),
          });
          let run: number | undefined;
          for (let i = 0; i <= n; i++) {
            const probe = at((i + 0.5) / n);
            const boundary =
              i < n &&
              standable(offset(probe, normal, EPSILON)) !==
                standable(offset(probe, normal, -EPSILON));
            if (boundary && run === undefined) run = i;
            if (!boundary && run !== undefined) {
              features.push(line(at(run / n), at(i / n)));
              summary.runs++;
              run = undefined;
            }
          }
        }
      }
      if (options.grid) {
        const box = bounds(rings);
        const s = options.spacing;
        const columns = Math.ceil((box.east - box.west) / s);
        const rows = Math.ceil((box.north - box.south) / s);
        summary.cells = columns * rows;
        if (summary.cells <= MAX_CELLS) {
          for (let i = 0; i < columns; i++) {
            for (let j = 0; j < rows; j++) {
              const p = {
                east: box.west + (i + 0.5) * s,
                north: box.south + (j + 0.5) * s,
              };
              if (!standable(p)) continue;
              features.push(point(p));
              summary.standable++;
            }
          }
        }
      }
    }
    summary.ms = performance.now() - started;
    return { type: "FeatureCollection", features };
  };

  const source = view.addSource({ type: "geojson", data: build() });
  view.addLayer({
    type: "vector",
    source,
    polyline: {
      color: new Color().setStyle(BOUNDARY),
      width: 3,
      clampToGround: true,
    },
    point: {
      color: new Color().setStyle(GRID),
      size: 4,
      sizeInMeters: false,
      clampToGround: true,
    },
  });

  const describe = () =>
    [
      !current.field
        ? "no field"
        : `boundary ${summary.runs} runs of ${summary.edges} edges`,
      summary.cells > MAX_CELLS
        ? `grid skipped: ${summary.cells} cells over ${MAX_CELLS}`
        : `grid ${summary.standable} standable of ${summary.cells} cells`,
      `built in ${summary.ms.toFixed(0)} ms`,
    ].join("\n");
  const refresh = () => {
    source.update({ type: "geojson", data: build() });
    readout.text = describe();
  };
  readout.text = describe();

  const own = folder.addFolder({ title: "Field view" });
  own.addBinding(options, "boundary").on("change", refresh);
  own.addBinding(options, "grid").on("change", refresh);
  own
    .addBinding(options, "spacing", { min: 0.25, max: 5, step: 0.25 })
    .on("change", (ev) => {
      if (ev.last) refresh();
    });
  own.addBinding(readout, "text", {
    label: "field",
    readonly: true,
    multiline: true,
    rows: 3,
  });

  return {
    set(next: { area: WalkArea; field: WalkField | undefined }) {
      current = next;
      refresh();
    },
    // Refreshing the folder fires `change` on the boxes whose value moved.
    show(next: { boundary: boolean; grid: boolean }) {
      Object.assign(options, next);
      own.refresh();
    },
    state: () => ({ ...summary, ...options }),
  };
};
