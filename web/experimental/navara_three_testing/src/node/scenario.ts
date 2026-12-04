// reference: none, generates camera paths, the input of a run, not expected values.
import type { Pose } from "./harness.js";

/** A camera path: the first keyframe is the start, each next one is reached after `frames`. */
export type Scenario = {
  keyframes: { pose: Pose; frames?: number }[];
  warmupTimeoutMs?: number;
  settleTimeoutMs?: number;
};

const SCENARIO_KEYS = ["keyframes", "warmupTimeoutMs", "settleTimeoutMs"];
const KEYFRAME_KEYS = ["pose", "frames"];
const POSE_KEYS = ["lng", "lat", "height", "heading", "pitch", "roll"];

/**
 * Reads a scenario from parsed JSON. Throws (a usage error) naming the first
 * key that is unknown, missing or out of range, so a mistyped key cannot
 * fall back to its default, and on a path that measures nothing: fewer than
 * two keyframes, or no frame between them.
 */
export function parseScenario(json: unknown, source = "scenario"): Scenario {
  const fail = (what: string): never => {
    throw new Error(`${source}: ${what}`);
  };
  const object = (v: unknown, at: string, keys: string[]) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) {
      return fail(`${at} must be an object`);
    }
    for (const k of Object.keys(v)) {
      if (!keys.includes(k)) {
        fail(`unknown key "${k}" in ${at} (known: ${keys.join(", ")})`);
      }
    }
    return v as Record<string, unknown>;
  };
  const number = (v: unknown, at: string, min?: number) => {
    const integer = min !== undefined;
    if (
      typeof v !== "number" ||
      !Number.isFinite(v) ||
      (integer && (!Number.isInteger(v) || v < min))
    ) {
      fail(
        `${at} must be ${integer ? `an integer >= ${min}` : "a number"}, not ${JSON.stringify(v)}`,
      );
    }
    return v as number;
  };
  const top = object(json, "the scenario", SCENARIO_KEYS);
  const frames = top.keyframes;
  if (!Array.isArray(frames) || frames.length < 2) {
    fail(
      `"keyframes" needs at least two keyframes, not ${Array.isArray(frames) ? frames.length : JSON.stringify(frames)}`,
    );
  }
  const keyframes = (frames as unknown[]).map((k, i) => {
    const kf = object(k, `keyframes[${i}]`, KEYFRAME_KEYS);
    const p = object(kf.pose, `keyframes[${i}].pose`, POSE_KEYS);
    const pose: Pose = {
      lng: number(p.lng, `keyframes[${i}].pose.lng`),
      lat: number(p.lat, `keyframes[${i}].pose.lat`),
      height: number(p.height, `keyframes[${i}].pose.height`),
      heading: number(p.heading, `keyframes[${i}].pose.heading`),
      pitch: number(p.pitch, `keyframes[${i}].pose.pitch`),
    };
    if (p.roll !== undefined) {
      pose.roll = number(p.roll, `keyframes[${i}].pose.roll`);
    }
    return kf.frames === undefined
      ? { pose }
      : { pose, frames: number(kf.frames, `keyframes[${i}].frames`, 0) };
  });
  const scenario: Scenario = { keyframes };
  for (const k of ["warmupTimeoutMs", "settleTimeoutMs"] as const) {
    if (top[k] !== undefined) scenario[k] = number(top[k], k, 1);
  }
  if (totalFrames(scenario) === 0) {
    fail('the path has no frames: give a keyframe after the first "frames"');
  }
  return scenario;
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const lerpAngle = (a: number, b: number, t: number) =>
  a + (((((b - a) % 360) + 540) % 360) - 180) * t;

export const totalFrames = (s: Scenario) =>
  s.keyframes.slice(1).reduce((n, k) => n + (k.frames ?? 0), 0);

/**
 * The pose at frame `i`: linear in position and pitch, shortest-way in
 * heading, geometric in height. Keyed by frame index, so every run sees the
 * same pose sequence regardless of FPS.
 */
export function poseAt(s: Scenario, i: number): Pose {
  const kf = s.keyframes;
  let acc = 0;
  for (let k = 0; k < kf.length - 1; k++) {
    const n = kf[k + 1].frames ?? 0;
    if (i <= acc + n) {
      const t = n ? (i - acc) / n : 1;
      const a = kf[k].pose;
      const b = kf[k + 1].pose;
      return {
        lng: lerp(a.lng, b.lng, t),
        lat: lerp(a.lat, b.lat, t),
        height: Math.exp(lerp(Math.log(a.height), Math.log(b.height), t)),
        heading: lerpAngle(a.heading, b.heading, t),
        pitch: lerp(a.pitch, b.pitch, t),
        roll: 0,
      };
    }
    acc += n;
  }
  return { ...kf[kf.length - 1].pose, roll: 0 };
}
