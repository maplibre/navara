/**
 * CZMLPlugin — Navara Plugin showing CZML documents whose shapes stay in place
 * while their style or their visibility changes over time.
 *
 * {@link CZMLPlugin.load} reads a document, adds its polygons, polylines,
 * labels, points and billboards as layers and returns a
 * {@link CZMLDocument}, which keeps the document's clock. While it plays, each value moves from one sample to the
 * next as a transition blended on the GPU, so the layers are evaluated again
 * only when the playback passes a sample time or an availability boundary,
 * and when it is paused, sought or changes speed. A packet with an
 * `availability` is shown only during its interval.
 *
 * ## Usage
 *
 * ```ts
 * import ThreeView from "@navaramap/three";
 * import { CZMLPlugin } from "@navaramap/three-plugins";
 *
 * const view = new ThreeView({ container });
 * const czml = new CZMLPlugin();
 * view.addPlugin(czml);
 * await view.init();
 *
 * const doc = await czml.load({ url: "https://example.com/traffic.czml" });
 * // One minute of the document per second.
 * doc.play({ speed: 60 });
 * ```
 *
 * ## Supported CZML
 *
 * - `polygon` with constant `positions` and `holes`, with an
 *   `extrudedHeight` (constant or sampled), `perPositionHeight`, or both
 * - `polyline` with constant `positions` and a constant `width`, at the
 *   heights of its positions or with `clampToGround`
 * - `label` with a constant `position`, `text` and style. Its `font` names a
 *   family registered with `view.addFontFamily()` before the document loads
 * - `point` with a constant `position`, `pixelSize` and `color`
 * - `billboard` with a constant `position`, `image` and style. A relative
 *   `image` is resolved against the document's URL
 * - a `solidColor` material whose color is constant or sampled
 * - `availability` of one interval
 * - the document packet's `clock`
 *
 * Every sampled value of a document must use the same sample times, and is
 * interpolated linearly between them. A packet shows each of its `polygon`,
 * `polyline`, `label`, `point` and `billboard`. Anything else is left out
 * with a console warning.
 */
import ThreeView, {
  Color,
  Plugin,
  type EvaluatedResult,
  type EvaluatedTransition,
  type Layer,
  type MeshHandle,
  type MotionHandle,
  type MotionTargetConfig,
  type Source,
  type Transition,
  type ViewContext,
} from "@navaramap/three";
import type {
  InstancedGltfModelMeshDesc,
  InstancedPointMeshDesc,
  SampledPositionMotionDesc,
  SampledPositionObject,
} from "@navaramap/three-default-descs";
import type { DefaultDescriptions } from "@navaramap/three-default-plugin";

import { hasTemporal, loadTemporal } from "../temporal";

import {
  parseCZML,
  type CZMLBounds,
  type CZMLClock,
  type CZMLGroup,
  type CZMLPacket,
  type BillboardGroup,
  type LabelGroup,
  type MovingGroup,
  type PointGroup,
  type PolygonGroup,
  type PolylineGroup,
} from "./parse";
import { sampleToTime, timeToSample } from "./sample";

export type { CZMLBounds, CZMLClock, CZMLPacket } from "./parse";

type View = ThreeView<DefaultDescriptions>;

/** Feature property holding the feature's row in its group's tables. */
const INDEX_PROPERTY = "index";

/** Where {@link CZMLPlugin.load} reads the document from. */
export type CZMLLoadOptions = (
  | {
      /** URL of the CZML document to fetch. */
      url: string;
    }
  | {
      /** The packets of an already parsed CZML document. */
      data: readonly CZMLPacket[];
    }
) & {
  /** How the `model` of packets with a sampled position is drawn. */
  model?: CZMLModelOptions;
};

/** Overrides of the `model` of packets whose position is sampled. */
export type CZMLModelOptions = {
  /** URL of a glTF drawn instead of each packet's `gltf`. */
  url?: string;
  /** Tint instead of each packet's `color`. */
  color?: Color;
  /** Diameter in pixels of the point drawn where the glTF does not load. Default 8. */
  pixelSize?: number;
};

/** How {@link CZMLDocument.play} advances a document. */
export type CZMLPlayOptions =
  | {
      /**
       * Milliseconds of the document per millisecond. Defaults to the clock's
       * `multiplier`, or 1. At 0 or below no transition starts: the features
       * take the values of the time they are evaluated at.
       */
      speed?: number;
    }
  | {
      /**
       * Milliseconds the playback takes from one sample time to the next,
       * however far apart they are. For a document whose samples are spaced
       * unevenly.
       */
      sampleDuration: number;
    };

/** Where an evaluation finds the document. */
type Playhead = {
  /** Document time in ms. */
  time: number;
  /** Fractional index into the sample times, clamped to them. */
  sample: number;
  /**
   * The transition from the sample interval `sample` lies in to its end
   * sample, while playing forwards before the last sample.
   */
  step?: Step;
};

/** The interval between two samples a playing evaluation moves through. */
type Step = {
  /** The sample the interval starts at. */
  index: number;
  transition: Transition;
};

/** The layer of a group, and what its features are given when evaluated. */
type GroupLayer = {
  layer: Layer;
  /** Number of samples each feature holds. */
  samples: number;
  /**
   * Adds the values of the feature in row `index` to `result`: those at the
   * playhead, or with `step` the transition through that interval.
   */
  write: (
    index: number,
    result: EvaluatedResult,
    at: Playhead,
    step: Step | undefined,
  ) => void;
};

/** One layer of a document: the packets of one group. */
type DocumentLayer = {
  source: Source;
  layer: Layer;
  /** Number of samples each feature holds. */
  samples: number;
  /** The starts and the stops of the group's availabilities, each sorted. */
  boundaries?: { starts: Float64Array; stops: Float64Array };
  /** Number of boundaries the current time has passed. */
  passed: number;
};

/** A CZML document shown on the view, returned by {@link CZMLPlugin.load}. */
export class CZMLDocument {
  /** The `name` of the document packet. */
  readonly name?: string;
  /**
   * The `clock` of the document packet. When the packet gives no `interval`,
   * it spans the availabilities of the packets shown.
   */
  readonly clock: CZMLClock;
  /**
   * The times the document's values are sampled at, in increasing order and
   * not necessarily evenly spaced. Empty when nothing is sampled.
   */
  readonly times: readonly Date[];
  /** The extent of the document's shapes, when it has any. */
  readonly bounds?: CZMLBounds;
  /** The layers showing the document, for adjusting their materials. */
  readonly layers: readonly Layer[];
  /** The motions moving the packets whose position is sampled. */
  readonly motions: readonly MotionHandle<SampledPositionMotionDesc>[];
  /** The meshes drawing the packets whose position is sampled. */
  readonly meshes: readonly MeshHandle[];

  private readonly view: View;
  private readonly sampleTimes: Float64Array;
  private readonly parts: DocumentLayer[];
  private readonly onDelete: (doc: CZMLDocument) => void;
  /** Document time at `anchoredAt`. */
  private anchor: number;
  /** `performance.now()` when the playback was last started or moved. */
  private anchoredAt = 0;
  private rate?: CZMLPlayOptions;
  /** The sample interval the layers were last evaluated in. */
  private interval = 0;

  /** @internal Created by {@link CZMLPlugin.load}. */
  constructor(
    view: View,
    packets: readonly CZMLPacket[],
    baseUrl: string,
    onDelete: (doc: CZMLDocument) => void,
    modelOptions: CZMLModelOptions = {},
  ) {
    const parsed = parseCZML(packets, baseUrl);
    for (const [reason, count] of parsed.skipped) {
      console.warn(`CZMLPlugin: not shown in ${count} packet(s): ${reason}.`);
    }

    this.view = view;
    this.name = parsed.name;
    this.clock = parsed.clock;
    this.sampleTimes = parsed.times;
    this.times = Array.from(parsed.times, (time) => new Date(time));
    this.bounds = parsed.bounds;
    this.onDelete = onDelete;
    this.anchor = parsed.clock.currentTime?.getTime() ?? this.start();
    this.interval = this.intervalAt(this.anchor);

    const parts: DocumentLayer[] = [];
    const motions: MotionHandle<SampledPositionMotionDesc>[] = [];
    const meshes: MeshHandle[] = [];
    this.parts = parts;
    this.motions = motions;
    this.meshes = meshes;
    try {
      for (const group of parsed.groups) parts.push(this.addGroup(view, group));
      for (const group of parsed.moving) {
        const moving = addMoving(view, group, this.anchor, modelOptions);
        motions.push(moving.motion);
        meshes.push(...moving.meshes);
      }
    } catch (error) {
      this.release();
      throw error;
    }
    this.layers = parts.map((part) => part.layer);
    view.on("preUpdate", this.tick);
  }

  /**
   * The time the document is shown at. `undefined` before the first
   * {@link setTime} on a document with neither a clock, samples nor an
   * availability.
   */
  get time(): Date | undefined {
    const time = this.timeAt(performance.now());
    return Number.isNaN(time) ? undefined : new Date(time);
  }

  /**
   * The fractional index into {@link times} the document is shown at, or
   * `undefined` on a document without samples.
   */
  get sample(): number | undefined {
    if (this.sampleTimes.length === 0) return undefined;
    return timeToSample(this.sampleTimes, this.timeAt(performance.now()));
  }

  /** Whether the document is playing. */
  get playing(): boolean {
    return this.rate !== undefined;
  }

  /**
   * Plays the document from the time it is shown at. At the end of the
   * clock's interval (or of the samples, with `sampleDuration`) the clock's
   * `range` decides: `LOOP_STOP` (the default) starts over, `CLAMPED` pauses,
   * and `UNBOUNDED` plays on.
   */
  play(options: CZMLPlayOptions = {}): void {
    this.moveTo(this.timeAt(performance.now()), options);
  }

  /** Pauses the document at the time it is shown at. */
  pause(): void {
    this.moveTo(this.timeAt(performance.now()), undefined);
  }

  /**
   * Shows the document as it is at `time`: a `Date`, or milliseconds since
   * the Unix epoch. A time before the first sample or after the last shows
   * that sample. A playing document plays on from there.
   */
  setTime(time: Date | number): void {
    this.moveTo(Number(time), this.rate);
  }

  /**
   * Shows the document as it is at `sample`, a fractional index into
   * {@link times}: `2.5` is halfway between the third and the fourth sample
   * time. An index outside the samples shows the first or last one. Does
   * nothing on a document without samples.
   */
  setSample(sample: number): void {
    if (this.sampleTimes.length === 0) return;
    this.setTime(sampleToTime(this.sampleTimes, sample));
  }

  /** Removes the document's layers and sources from the view. */
  delete(): void {
    this.view.off("preUpdate", this.tick);
    this.release();
    this.onDelete(this);
  }

  /** Deletes what the document added to the view. */
  private release(): void {
    for (const part of this.parts) {
      part.layer.delete();
      part.source.delete();
    }
    this.parts.length = 0;
    for (const motion of this.motions) motion.delete();
    for (const mesh of this.meshes) mesh.delete();
  }

  /** Document time at `now`, a `performance.now()` value. */
  private timeAt(now: number): number {
    const rate = this.rate;
    if (!rate) return this.anchor;
    const elapsed = now - this.anchoredAt;
    if ("sampleDuration" in rate) {
      const sample =
        timeToSample(this.sampleTimes, this.anchor) +
        elapsed / rate.sampleDuration;
      return sampleToTime(this.sampleTimes, sample);
    }
    return this.anchor + elapsed * this.speed(rate);
  }

  private speed(rate: { speed?: number }): number {
    return rate.speed ?? this.clock.multiplier ?? 1;
  }

  /** Where the playback ends: the last sample, or the end of the clock's interval. */
  private end(): number {
    const last = this.sampleTimes[this.sampleTimes.length - 1];
    if (this.rate && "sampleDuration" in this.rate) return last;
    return this.clock.interval?.stop.getTime() ?? last;
  }

  /**
   * The document is first shown here unless its clock gives a `currentTime`,
   * and the playback starts over from here. NaN without an interval or samples.
   */
  private start(): number {
    return (
      this.clock.interval?.start.getTime() ?? this.sampleTimes[0] ?? Number.NaN
    );
  }

  /** The sample interval `time` lies in. */
  private intervalAt(time: number): number {
    if (this.sampleTimes.length === 0) return 0;
    return Math.floor(timeToSample(this.sampleTimes, time));
  }

  /** Shows the document at `time`, playing at `rate` or paused without it. */
  private moveTo(time: number, rate: CZMLPlayOptions | undefined): void {
    this.anchor = time;
    this.anchoredAt = performance.now();
    this.rate = rate;
    this.interval = this.intervalAt(time);
    this.moveMeshes(time);
    for (const part of this.parts) {
      if (part.samples > 1) part.layer.forceUpdate();
      if (part.boundaries) this.updateVisibility(part, time);
    }
  }

  private moveMeshes(time: number): void {
    // A document without sample times has no time to show under
    // `sampleDuration`: the motions keep theirs.
    if (!Number.isFinite(time)) return;
    for (const motion of this.motions) {
      motion.update({ sampledPositions: { time } });
    }
  }

  private updateVisibility(part: DocumentLayer, time: number): void {
    const boundaries = part.boundaries;
    if (!boundaries) return;
    const passed = countPassed(boundaries, time);
    if (passed === part.passed) return;
    part.passed = passed;
    part.layer.forceUpdate();
  }

  /** Called before every view frame. */
  private readonly tick = (): void => {
    if (!this.rate) return;
    const time = this.timeAt(performance.now());
    const end = this.end();
    const range = this.clock.range ?? "LOOP_STOP";
    if (time >= end && range !== "UNBOUNDED") {
      this.moveTo(
        range === "LOOP_STOP" ? this.start() : end,
        range === "LOOP_STOP" ? this.rate : undefined,
      );
      return;
    }
    this.moveMeshes(time);
    const interval = this.intervalAt(time);
    if (interval !== this.interval) {
      this.interval = interval;
      for (const part of this.parts) {
        if (part.samples > 1) part.layer.forceUpdate();
      }
    }
    for (const part of this.parts) this.updateVisibility(part, time);
  };

  /** The playhead an evaluation starting now sees. */
  private playhead(): Playhead {
    const time = this.timeAt(performance.now());
    const times = this.sampleTimes;
    const last = times.length - 1;
    const sample = last < 0 ? 0 : timeToSample(times, time);
    const rate = this.rate;
    if (!rate || sample >= last) return { time, sample };

    const index = Math.floor(sample);
    let duration: number;
    let delay: number;
    if ("sampleDuration" in rate) {
      duration = rate.sampleDuration;
      delay = -(sample - index) * duration;
    } else {
      const speed = this.speed(rate);
      duration = (times[index + 1] - times[index]) / speed;
      // Positive before the first sample, which the playback has yet to reach.
      delay = (times[index] - time) / speed;
    }
    // A rate of 0 or below, or one that is not finite, does not play forwards.
    if (!(duration > 0 && Number.isFinite(duration))) return { time, sample };
    return { time, sample, step: { index, transition: { duration, delay } } };
  }

  private addGroup(view: View, group: CZMLGroup): DocumentLayer {
    const source = view.addSource({ type: "geojson", data: group.geojson });
    const { layer, samples, write } = addGroupLayer(view, source, group);

    const { availability } = group;
    const boundaries = availability && {
      starts: distinctSorted(availability, 0),
      stops: distinctSorted(availability, 1),
    };
    const part: DocumentLayer = {
      source,
      layer,
      samples,
      boundaries,
      passed: boundaries ? countPassed(boundaries, this.anchor) : 0,
    };

    // The constant values of an unsampled group stay with a feature set after
    // its first evaluation: later ones give its features their visibility only.
    const evaluated = new WeakSet<object>();
    layer.on("featureUpdated", ({ evaluator }) => {
      const sampled = samples > 1;
      const first = !evaluated.has(evaluator);
      if (!first && !sampled && !availability) return;
      evaluated.add(evaluator);
      const at = this.playhead();
      const step = sampled ? at.step : undefined;
      evaluator.evaluate(
        ({ properties }) => {
          const index = properties?.[INDEX_PROPERTY] as number;
          const show = isShown(availability, index, at.time);
          if (!first && !sampled) return { show };
          const result: EvaluatedResult = { show };
          write(index, result, at, step);
          return result;
        },
        { filters: [INDEX_PROPERTY] },
      );
    });
    return part;
  }
}

/**
 * Adds a property sampled in `values` (`samples` per feature) to `result`:
 * its value at the playhead, or with `step` the transition to the end of
 * that interval.
 */
function writeSampled(
  key: "extrudedHeight" | "height" | "opacity",
  values: Float32Array,
  samples: number,
  index: number,
  result: EvaluatedResult,
  at: Playhead,
  step: Step | undefined,
): void {
  const base = index * samples;
  if (samples === 1) {
    result[key] = values[base];
  } else if (step) {
    result[key] = values[base + step.index + 1];
    transitionOf(result)[key] = {
      ...step.transition,
      from: values[base + step.index],
    };
  } else {
    const from = Math.floor(at.sample);
    const to = Math.min(from + 1, samples - 1);
    const a = values[base + from];
    result[key] = a + (values[base + to] - a) * (at.sample - from);
  }
}

/** The transitions of `result`. */
function transitionOf(result: EvaluatedResult): EvaluatedTransition {
  return (result.transition ??= {});
}

function addGroupLayer(
  view: View,
  source: Source,
  group: CZMLGroup,
): GroupLayer {
  switch (group.kind) {
    case "polygon":
      return addPolygons(view, source, group);
    case "polyline":
      return addPolylines(view, source, group);
    case "label":
      return addLabels(view, source, group);
    case "point":
      return addPoints(view, source, group);
    case "billboard":
      return addBillboards(view, source, group);
  }
}

function addPolygons(
  view: View,
  source: Source,
  group: PolygonGroup,
): GroupLayer {
  const { samples, extrudedHeight, perPositionHeight } = group;
  const layer = view.addLayer({
    type: "vector",
    source,
    polygon: {
      // The heights come per feature or per position and are absolute:
      // nothing is draped, and the material adds nothing to them.
      clampToGround: false,
      height: 0,
      extrudedHeight: 0,
      perPositionHeight,
      // Below positions with their own heights, CZML's `extrudedHeight` is a
      // flat bottom above the ellipsoid.
      ...(perPositionHeight && extrudedHeight
        ? { extrusionBase: "ellipsoid" as const }
        : {}),
      ...(group.translucent ? { transparent: true, depthPrePass: true } : {}),
    },
  });
  // The bottom of a polygon at its positions' heights is the feature's
  // `height`, the top of one on the ellipsoid its `extrudedHeight`.
  const key = perPositionHeight ? "height" : "extrudedHeight";
  const colors = new ColorScratch();
  return {
    layer,
    samples,
    write: (index, result, at, step) => {
      writeColor(group, index, colors, result, at, step);
      if (!extrudedHeight) return;
      writeSampled(key, extrudedHeight, samples, index, result, at, step);
    },
  };
}

function addPolylines(
  view: View,
  source: Source,
  group: PolylineGroup,
): GroupLayer {
  const layer = view.addLayer({
    type: "vector",
    source,
    polyline: group.clampToGround
      ? { clampToGround: true }
      : {
          clampToGround: false,
          height: 0,
          // CZML's solid color is drawn as given, whatever the lighting.
          lit: false,
          ...(group.translucent ? { transparent: true } : {}),
        },
  });
  const colors = new ColorScratch();
  return {
    layer,
    samples: group.samples,
    write: (index, result, at, step) => {
      writeColor(group, index, colors, result, at, step);
      result.width = group.width[index];
    },
  };
}

function addLabels(view: View, source: Source, group: LabelGroup): GroupLayer {
  const layer = view.addLayer({
    type: "vector",
    source,
    text: {
      font: group.font,
      sizeInMeters: false,
      // A label stands at the height of its position.
      clampToGround: false,
      height: 0,
      declutter: false,
      // The lines of a label are justified towards the side of its origin.
      textAlign: "auto",
      borderWidth: 0,
      ...(group.background
        ? { backgroundColor: new Color().setRGB(...group.background) }
        : {}),
    },
  });
  const colors = new ColorScratch();
  return {
    layer,
    samples: 1,
    write: (index, result) => {
      result.text = group.text[index];
      result.size = group.size[index];
      result.anchor = group.anchor[index];
      result.offset = {
        x: group.offset[index * 2],
        y: group.offset[index * 2 + 1],
      };
      result.color = colors.set(colors.to, group.color, index);
      result.opacity = group.opacity[index];
    },
  };
}

function addPoints(view: View, source: Source, group: PointGroup): GroupLayer {
  const layer = view.addLayer({
    type: "vector",
    source,
    point: {
      sizeInMeters: false,
      // A point stands at the height of its position.
      clampToGround: false,
      height: 0,
      declutter: false,
      ...(group.translucent ? { transparent: true } : {}),
    },
  });
  const colors = new ColorScratch();
  return {
    layer,
    samples: 1,
    write: (index, result) => {
      result.size = group.size[index];
      result.color = colors.set(colors.to, group.color, index);
      result.opacity = group.opacity[index];
    },
  };
}

function addBillboards(
  view: View,
  source: Source,
  group: BillboardGroup,
): GroupLayer {
  const layer = view.addLayer({
    type: "vector",
    source,
    billboard: {
      sizeInMeters: group.sizeInMeters,
      // `size` scales the image's own size, as CZML's `scale` does.
      sizeRelativeToImage: true,
      // A billboard stands at the height of its position, facing the screen.
      clampToGround: false,
      height: 0,
      billboardFacing: "upright",
      rotateWithCamera: true,
      declutter: false,
      transparent: true,
    },
  });
  const colors = new ColorScratch();
  return {
    layer,
    samples: 1,
    write: (index, result) => {
      result.image = group.image[index];
      result.size = group.scale[index];
      result.anchor = group.anchor[index];
      result.offset = {
        x: group.offset[index * 2],
        y: group.offset[index * 2 + 1],
      };
      result.rotation = group.rotation[index];
      result.color = colors.set(colors.to, group.color, index);
      result.opacity = group.opacity[index];
    },
  };
}

/**
 * Colors reused from one feature to the next: the evaluator reads a result
 * before the callback returns the next.
 */
class ColorScratch {
  readonly to = new Color();
  readonly from = new Color();
  private readonly a = new Color();
  private readonly b = new Color();

  /** Sets `target` to the sRGB color at `at` in `table`, three values each. */
  set(target: Color, table: Float32Array, at: number): Color {
    return target.setRGB(table[at * 3], table[at * 3 + 1], table[at * 3 + 2]);
  }

  /**
   * Sets `to` between the colors at `from` and `next` in `table`, by `t`. The
   * blend is in linear RGB, as the GPU blends a transition.
   */
  mix(table: Float32Array, from: number, next: number, t: number): Color {
    const a = this.set(this.a, table, from).toArray();
    const b = this.set(this.b, table, next).toArray();
    return this.to.setRGBLinear(
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
      a[2] + (b[2] - a[2]) * t,
    );
  }
}

/** Adds a feature's color and opacity to `result`, as {@link writeSampled} does. */
function writeColor(
  group: PolygonGroup | PolylineGroup,
  index: number,
  colors: ColorScratch,
  result: EvaluatedResult,
  at: Playhead,
  step: Step | undefined,
): void {
  const { samples } = group;
  const base = index * samples;
  if (samples === 1) {
    result.color = colors.set(colors.to, group.color, base);
  } else if (step) {
    result.color = colors.set(colors.to, group.color, base + step.index + 1);
    transitionOf(result).color = {
      ...step.transition,
      from: colors.set(colors.from, group.color, base + step.index),
    };
  } else {
    const from = Math.floor(at.sample);
    const next = Math.min(from + 1, samples - 1);
    result.color = colors.mix(
      group.color,
      base + from,
      base + next,
      at.sample - from,
    );
  }
  // Every opacity of an opaque group is 1, the layer's.
  if (group.translucent) {
    writeSampled("opacity", group.opacity, samples, index, result, at, step);
  }
}

/** Whether the feature in row `index` is shown at `time`: from its start through its stop. */
function isShown(
  availability: Float64Array | undefined,
  index: number,
  time: number,
): boolean {
  if (!availability) return true;
  return !(
    time < availability[index * 2] || time > availability[index * 2 + 1]
  );
}

/** The distinct values at every second index of `pairs` from `offset`, sorted. */
function distinctSorted(pairs: Float64Array, offset: number): Float64Array {
  const values = new Set<number>();
  for (let i = offset; i < pairs.length; i += 2) values.add(pairs[i]);
  return Float64Array.from(values).sort();
}

/** Number of the sorted `values` before `time`, or up to it when `inclusive`. */
function countUpTo(
  values: Float64Array,
  time: number,
  inclusive: boolean,
): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const value = values[middle];
    if (value < time || (inclusive && value === time)) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Number of availability boundaries `time` has passed. A feature is shown
 * from its start through its stop, so a start is passed once reached and a
 * stop only once left behind.
 */
function countPassed(
  { starts, stops }: NonNullable<DocumentLayer["boundaries"]>,
  time: number,
): number {
  return countUpTo(starts, time, true) + countUpTo(stops, time, false);
}

/** The color of an RGBA (0 to 255) value, alpha left out. */
function rgb(rgba: number[]): Color {
  return new Color().setRGB(rgba[0] / 255, rgba[1] / 255, rgba[2] / 255);
}

/** Value of the `model` property of the packets drawn as points. */
const POINT = "point";

/**
 * A `sampledPositions` motion moving the packets of `group`, a `points` mesh
 * for the packets drawn as points and a `gltfModels` mesh per glTF. The
 * packets of a glTF that does not load are drawn as points.
 */
function addMoving(
  view: View,
  group: MovingGroup,
  time: number,
  options: CZMLModelOptions,
): {
  motion: MotionHandle<SampledPositionMotionDesc>;
  meshes: MeshHandle[];
} {
  const objects: SampledPositionObject[] = group.ids.map((id, i) => {
    const model = group.model[i];
    const color = model >= 0 ? options.color : undefined;
    return {
      id,
      times: group.times[i],
      positions: group.positions[i],
      availability: group.availability[i],
      properties: { id, model: model >= 0 ? String(model) : POINT },
      color: color ?? rgb(group.color[i]),
    };
  });
  const meshes: MeshHandle[] = [];
  let motion: MotionHandle<SampledPositionMotionDesc>;
  let points: MeshHandle;
  const models: MeshHandle<InstancedGltfModelMeshDesc>[] = [];
  const pointModels = new Set<unknown>([POINT]);
  const modelTargets: MotionTargetConfig[] = [];
  const targets = (): MotionTargetConfig[] => {
    const selection = new Set(pointModels);
    return [
      {
        mesh: points,
        filter: ({ properties }) => selection.has(properties.model),
      },
      ...modelTargets,
    ];
  };
  try {
    points = view.addMesh<InstancedPointMeshDesc>({
      points: { pixelSize: group.pixelSize ?? options.pixelSize ?? 8 },
      pickable: true,
    });
    meshes.push(points);
    for (const model of group.models) {
      const mesh = view.addMesh<InstancedGltfModelMeshDesc>({
        scale: { x: model.scale, y: model.scale, z: model.scale },
        gltfModels: {
          url: options.url ?? model.url,
          minimumPixelSize: model.minimumPixelSize,
        },
        pickable: true,
      });
      const modelIndex = String(models.length);
      models.push(mesh);
      meshes.push(mesh);
      modelTargets.push({
        mesh,
        filter: ({ properties }) => properties.model === modelIndex,
      });
    }
    motion = view.addMotion<SampledPositionMotionDesc>({
      sampledPositions: {
        objects,
        time: Number.isNaN(time) ? undefined : time,
        heading: group.heading,
      },
      targets: targets(),
    });
  } catch (error) {
    for (const mesh of meshes) mesh.delete();
    throw error;
  }
  models.forEach((mesh, k) => {
    mesh.ref.on("error", (e: unknown) => {
      if (motion.ref.destroyed) return;
      console.warn(
        `CZMLPlugin: ${options.url ?? group.models[k].url} did not load; its packets are drawn as points`,
        e,
      );
      pointModels.add(String(k));
      motion.update({ targets: targets() });
    });
  });
  return { motion, meshes };
}

export class CZMLPlugin extends Plugin<View, ViewContext> {
  private view?: View;
  private readonly documents = new Set<CZMLDocument>();

  async init(view: View, _ctx: ViewContext): Promise<void> {
    this.view = view;
    // A failed download must not stop the view from starting: load() tries
    // again and rejects.
    await loadTemporal().catch(() => undefined);
  }

  /**
   * Read a CZML document and show its polygons, polylines, labels, points and
   * billboards. A relative billboard `image` is resolved against `url`, or
   * against the page for `data`.
   *
   * Must be called after `view.init()`. Rejects when the document cannot be
   * fetched, when its sampled values do not share their sample times, when the
   * plugin is disposed before the document arrives, or when a browser without
   * `Temporal` cannot download its polyfill.
   */
  async load(options: CZMLLoadOptions): Promise<CZMLDocument> {
    const view = this.view;
    if (!view) {
      throw new Error("CZMLPlugin: load() must be called after view.init().");
    }
    const packets =
      "url" in options ? await this.fetchPackets(options.url) : options.data;
    if (!hasTemporal()) await loadTemporal();
    if (this.view !== view) {
      throw new Error("CZMLPlugin: disposed while loading the document.");
    }
    const baseUrl =
      "url" in options
        ? new URL(options.url, document.baseURI).href
        : document.baseURI;
    const doc = new CZMLDocument(
      view,
      packets,
      baseUrl,
      (deleted) => this.documents.delete(deleted),
      options.model,
    );
    this.documents.add(doc);
    return doc;
  }

  dispose(): void {
    for (const doc of [...this.documents]) doc.delete();
    this.view = undefined;
  }

  private async fetchPackets(url: string): Promise<CZMLPacket[]> {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(
        `CZMLPlugin: failed to fetch CZML from ${url} (${res.status} ${res.statusText})`,
      );
    }
    return (await res.json()) as CZMLPacket[];
  }
}
