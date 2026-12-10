import type ThreeView from "@navaramap/three";
import {
  MotionDesc,
  packMovingObjects,
  type Color,
  type MotionConfig,
  type MotionObject,
  type MotionSource,
  type MotionUpdate,
  type MovingObjectPosition,
  type MovingObjectSampleSet,
  type ViewContext,
} from "@navaramap/three";
import PoseVertex from "@shaders/glsl/chunks/sampled_position_motion_pars_vertex.glsl";

import {
  MovingObjectEvaluation,
  movingObjectCacheKey,
  movingObjectDefines,
} from "./evaluation";

/** An object whose position is sampled over time. */
export type SampledPositionObject = {
  /** Identifies the object in picks and {@link SampledPositionMotionDesc.getPosition}. */
  id: string | number;
  /** Sample times, Unix ms. */
  times: ArrayLike<number>;
  /** `lng, lat, height` per sample (degrees, degrees, meters above the ellipsoid). */
  positions: ArrayLike<number>;
  /** `[start, end]` in Unix ms; the object is shown only within it. */
  availability?: readonly [number, number];
  /** Available to target filters and returned by picks. */
  properties?: Record<string, unknown>;
  /** Color of the instance that draws it, over the target's own color. */
  color?: Color;
};

export type SampledPositionsDescription = {
  objects?: SampledPositionObject[];
  /**
   * The time shown, as a `Date` or Unix ms. Default: the time `objects` were
   * last set; it does not advance by itself.
   */
  time?: number | Date;
  /**
   * Degrees clockwise from north the objects face, or `"direction"` to face
   * the way they move. Default `"direction"`.
   */
  heading?: number | "direction";
};

type Description = { sampledPositions?: SampledPositionsDescription };
export type SampledPositionMotionConfig = MotionConfig & Description;
export type SampledPositionMotionUpdate = MotionUpdate & Description;

type Built = {
  set: MovingObjectSampleSet;
  evaluation: MovingObjectEvaluation;
};

function timeMs(time: number | Date | undefined): number {
  return time instanceof Date ? time.getTime() : (time ?? Date.now());
}

/**
 * Moves objects along positions sampled over time. Every object's samples
 * are uploaded once; changing `time` moves them all on the GPU, with no work
 * per object on the CPU. Between two samples an object's position is
 * interpolated linearly in ECEF; outside its samples and its `availability`
 * it is hidden.
 */
export class SampledPositionMotionDesc extends MotionDesc<
  SampledPositionMotionConfig,
  SampledPositionMotionUpdate
> {
  private config: SampledPositionsDescription;
  private builds = new Map<MotionSource, Built>();
  private current?: Built;
  private ids = new Map<string | number, number>();
  /** Unix ms of the time shown. */
  private shownTime = 0;
  private heading = {
    nvr_moHeadingMode: { value: 1 },
    nvr_moFixedHeading: { value: 0 },
  };

  constructor(
    view: ThreeView,
    ctx: ViewContext,
    config: SampledPositionMotionConfig,
  ) {
    super(view, ctx, config);
    this.config = config.sampledPositions ?? {};
    this.setHeading(this.config.heading);
  }

  override onUpdateConfig(updates: SampledPositionMotionUpdate): void {
    const next = updates.sampledPositions;
    if (next?.objects !== undefined) {
      this.updateMotionConfig(updates, () => {
        this.config = { ...this.config, ...next };
        if (next.heading !== undefined) this.setHeading(next.heading);
      });
      return;
    }
    super.onUpdateConfig(updates);
    if (!next) return;
    this.config = { ...this.config, ...next };
    if (next.heading !== undefined) this.setHeading(next.heading);
    if (next.time !== undefined) {
      this.shownTime = timeMs(this.config.time);
      this.current?.evaluation.setTime(this.shownTime);
    }
    this.requestUpdate();
  }

  update(): void {
    this.current?.evaluation.render(this.ctx.getRenderer());
  }

  /**
   * Position and heading of the object `id` at `time` (default: the time
   * shown), or `undefined` while it is not shown. The heading is the one it
   * is drawn with: its segment's, or `heading` when that is a number.
   */
  getPosition(
    id: string | number,
    time?: number | Date,
  ): MovingObjectPosition | undefined {
    const index = this.ids.get(id);
    if (index === undefined || !this.current) return undefined;
    const position = this.current.set.positionAt(
      index,
      time === undefined ? this.shownTime : timeMs(time),
    );
    const heading = this.config.heading;
    return position && typeof heading === "number"
      ? { ...position, heading }
      : position;
  }

  protected createSource(): MotionSource | undefined {
    const objects = this.config.objects ?? [];
    this.ids = new Map();
    objects.forEach((o, i) => {
      if (!this.ids.has(o.id)) this.ids.set(o.id, i);
    });
    this.current = undefined;

    let set: MovingObjectSampleSet;
    try {
      set = packMovingObjects(objects);
    } catch (e) {
      console.error(e);
      return undefined;
    }
    let evaluation: MovingObjectEvaluation;
    try {
      evaluation = new MovingObjectEvaluation(set, this.ctx.getRenderer());
    } catch (e) {
      set.dispose();
      console.error(e);
      return undefined;
    }
    this.shownTime = timeMs(this.config.time);
    evaluation.setTime(this.shownTime);

    const defines = movingObjectDefines(set, evaluation.direct);
    const source: MotionSource = {
      shader: {
        vertex: PoseVertex,
        uniforms: { ...evaluation.uniforms, ...this.heading },
        defines,
        cacheKey: `sampledPositions|${movingObjectCacheKey(defines)}`,
      },
      objects: Int32Array.from(objects, (_, index) => index),
      object: (index): MotionObject => {
        const o = objects[index];
        return { id: o.id, properties: o.properties ?? {}, color: o.color };
      },
    };
    const built = { set, evaluation };
    this.builds.set(source, built);
    this.current = built;
    return source;
  }

  protected disposeSource(source: MotionSource): void {
    const built = this.builds.get(source);
    if (!built) return;
    this.builds.delete(source);
    if (this.current === built) this.current = undefined;
    built.evaluation.dispose();
    built.set.dispose();
  }

  private setHeading(heading: number | "direction" | undefined): void {
    const fixed = typeof heading === "number";
    this.heading.nvr_moHeadingMode.value = fixed ? 0 : 1;
    this.heading.nvr_moFixedHeading.value = fixed
      ? (heading * Math.PI) / 180
      : 0;
  }
}
