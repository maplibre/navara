import { describe, expect, it } from "vitest";

import edgeCases from "../../../../crates/navara_scatter_tiles/src/level_edge_cases.json";
import type { Quality } from "../quality";

import {
  cameraMove,
  EDGE_GAP,
  fadedOut,
  HANDOVER,
  instanceView,
  LAYERS,
  LEVEL_DETAIL,
  levelEdges,
  mayShow,
  MIN_SINE,
  pixelRange,
  radiusPerHeight,
  type Representation,
  representations,
  RESORT_MOVE,
  RESORT_SCALE,
  RESORT_TURN,
  SHADOW_REACH,
  sineDrift,
  SMALLEST,
  sortInstance,
  type SortView,
  surelyBehind,
  surelyOutside,
  THIN_FULL,
  THIN_SPACING,
  thinnedOut,
  WIND_REACH,
} from "./scatterSort";

// The scatter shader's forest thinning (scatter.ts, the `project_vertex`
// patch), the factor an instance's fade is multiplied by:
//   sine = max(|dot(normalize(foot - eye), normalize(up))|, MIN_SINE)
//   least = height / sqrt(LAYERS * sine)
//   small = 1 - ramp(THIN_FULL * thinBelow, thinBelow, pixels)
//   fade *= mix(1, ramp(THIN_SPACING * least, least, spacing), small)
// where `ramp` is `smoothstep` with dithering, else a `step` halfway
// (`nvrScatterRamp`). smoothstep and step as GLSL ES 3.00 §8.3 defines them.
const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
};
const step = (edge: number, x: number) => (x < edge ? 0 : 1);
/** `nvrScatterRamp`: smoothstep with dithering, else a step halfway. */
const rampOf =
  (dither: boolean) =>
  (a: number, b: number, x: number): number =>
    dither ? smoothstep(a, b, x) : step(0.5 * (a + b), x);

function shaderThinning(
  pixels: number,
  spacing: number,
  height: number,
  sine: number,
  thinBelow: number,
  dither: boolean,
): number {
  const ramp = (a: number, b: number, x: number) =>
    dither ? smoothstep(a, b, x) : step(0.5 * (a + b), x);
  const least = height / Math.sqrt(LAYERS * Math.max(sine, MIN_SINE));
  const small = 1 - ramp(THIN_FULL * thinBelow, thinBelow, pixels);
  const spaced = ramp(THIN_SPACING * least, least, spacing);
  return 1 + (spaced - 1) * small;
}

type V = [number, number, number];
const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V, b: V): V => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: V, k: number): V => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V, b: V): V => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const len = (a: V) => Math.hypot(...a);
const unit = (a: V) => scale(a, 1 / len(a));
const angle = (a: V, b: V) =>
  Math.acos(Math.min(1, Math.max(-1, dot(unit(a), unit(b)))));
/** Rodrigues: `v` turned by `theta` about the unit `axis`. */
const rotate = (v: V, axis: V, theta: number): V =>
  add(
    add(scale(v, Math.cos(theta)), scale(cross(axis, v), Math.sin(theta))),
    scale(axis, dot(axis, v) * (1 - Math.cos(theta))),
  );
/** The sine the shader and the sort take: of the view ray to `foot` with the ground. */
const sineAt = (eye: V, foot: V, up: V) =>
  Math.abs(dot(unit(sub(foot, eye)), unit(up)));

/** Seeded so a failure repeats (mulberry32). */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const direction = (rand: () => number): V => {
  const z = 2 * rand() - 1;
  const a = 2 * Math.PI * rand();
  const r = Math.sqrt(1 - z * z);
  return [r * Math.cos(a), r * Math.sin(a), z];
};

/** A camera: where it is, its frame, its meters per pixel per meter of
 * depth, and the tangents of its view's half angles. */
type Camera = {
  eye: V;
  forward: V;
  up: V;
  right: V;
  scale: number;
  tanX: number;
  tanY: number;
};
const center: V = [0, 0, 0];

/** The tile's re-sort rule (scatter.ts, `sortInstances`), written out
 * independently: the camera's distance to the bounding sphere, and whether
 * the change from `a` to `b` re-sorts. */
const nearOf = (eye: V, radius: number) =>
  Math.max(len(sub(eye, center)) - radius, 1);
const resorts = (a: Camera, b: Camera, radius: number) =>
  len(sub(b.eye, a.eye)) >= RESORT_MOVE * nearOf(b.eye, radius) ||
  angle(a.forward, b.forward) >= RESORT_TURN ||
  angle(a.up, b.up) >= RESORT_TURN ||
  Math.abs(b.scale / a.scale - 1) >= RESORT_SCALE ||
  Math.abs(b.tanX / a.tanX - 1) >= RESORT_SCALE ||
  Math.abs(b.tanY / a.tanY - 1) >= RESORT_SCALE;

/** A random camera outside a sphere `radius` wide around the origin. */
function camera(rand: () => number, radius: number): Camera {
  const eye = scale(direction(rand), radius + 10 ** (4 * rand()));
  const forward = direction(rand);
  const up = unit(cross(cross(forward, direction(rand)), forward));
  const fov = (10 + 150 * rand()) * (Math.PI / 180);
  const tanY = Math.tan(fov / 2);
  return {
    eye,
    forward,
    up,
    right: cross(forward, up),
    scale: 1e-3 * (0.2 + rand()),
    tanY,
    tanX: tanY * (0.5 + 2 * rand()),
  };
}

/** Changes of `a` the rule lets through, pushed to their limits: the
 * longest move along a direction, a turn just under the limit, the scale
 * and half angles changed by just under `RESORT_SCALE`. */
function changes(rand: () => number, a: Camera, radius: number, n: number) {
  const out: Camera[] = [];
  while (out.length < n) {
    const dir = direction(rand);
    let m = RESORT_MOVE * nearOf(a.eye, radius);
    for (let i = 0; i < 60; i++) {
      m = RESORT_MOVE * nearOf(add(a.eye, scale(dir, m)), radius);
    }
    const axis = direction(rand);
    const theta = 2 * RESORT_TURN * rand();
    const near = 1 - 1e-9;
    const s = () => 1 + (2 * rand() - 1) * RESORT_SCALE * near;
    const b: Camera = {
      eye: add(a.eye, scale(dir, m * (rand() < 0.5 ? near : rand()))),
      forward: rotate(a.forward, axis, theta),
      up: rotate(a.up, axis, theta),
      right: rotate(a.right, axis, theta),
      scale: a.scale * s(),
      tanX: a.tanX * s(),
      tanY: a.tanY * s(),
    };
    if (!resorts(a, b, radius)) out.push(b);
  }
  return out;
}

/** An instance's height on screen, `height` meters tall at `foot`. */
const pixelsOf = (c: Camera, foot: V, height: number) =>
  height / (dot(sub(foot, c.eye), c.forward) * c.scale);
/** The height on screen the shader takes: -1 once the foot is at or behind
 * the camera's plane (`pixels = depth > 0.0 ? instanceHeight / mpp : -1.0`). */
const shaderPixels = (c: Camera, foot: V, height: number) =>
  dot(sub(foot, c.eye), c.forward) > 0 ? pixelsOf(c, foot, height) : -1;
/** Whether `value` lies in `[least, most]`, up to rounding. */
const within = (value: number, least: number, most: number) =>
  (least === -1 ? value >= -1 : value >= least * (1 - 1e-12)) &&
  (most === -1 ? value === -1 : value <= most * (1 + 1e-12));

/** Random scenes: a tile's bounds, a camera, an instance inside the bounds,
 * and changes the re-sort rule lets through. */
function* scenes(seed: number, count: number, perScene: number) {
  const rand = random(seed);
  for (let n = 0; n < count; n++) {
    const radius = 10 ** (1 + 4 * rand());
    const before = camera(rand, radius);
    const foot = scale(direction(rand), radius * Math.cbrt(rand()));
    const near = nearOf(before.eye, radius);
    const after = changes(rand, before, radius, perScene);
    yield { rand, radius, before, foot, near, after };
  }
}

describe("the re-sort rule", () => {
  it("bounds how far the view angle's sine grows before the tile re-sorts", () => {
    let tightest = 0;
    for (const { rand, before, foot, near, after } of scenes(7, 4000, 5)) {
      const up = direction(rand);
      const drift = sineDrift(near, len(sub(foot, before.eye)));
      for (const b of after) {
        const grown = sineAt(b.eye, foot, up) - sineAt(before.eye, foot, up);
        expect(grown).toBeLessThanOrEqual(drift + 1e-12);
        tightest = Math.max(tightest, grown / drift);
      }
    }
    // Not loose by much: some moves turn the ray almost as far as the bound.
    expect(tightest).toBeGreaterThan(0.8);
  });

  it("allows for the camera's distance to the bounds growing as it moves away", () => {
    // A camera 1 km from a sphere 1000 km wide, an instance inside it 85°
    // off the way to the center, and a move straight away from the center:
    // the distance to the bounds grows with the move, so the move reaches
    // RESORT_MOVE / (1 - RESORT_MOVE) of the first distance, almost square
    // to the ray, which turns in the plane of the instance's up axis.
    const radius = 1e6;
    const eye: V = [radius + 1000, 0, 0];
    const phi = (85 * Math.PI) / 180;
    const ray: V = [-Math.cos(phi), Math.sin(phi), 0];
    const b = dot(eye, ray);
    const entry = -b - Math.sqrt(b * b - (dot(eye, eye) - radius * radius));
    const foot = add(eye, scale(ray, entry + 1));
    expect(len(foot)).toBeLessThan(radius);
    const up: V = [Math.sin(phi), Math.cos(phi), 0];
    let m = RESORT_MOVE * 1000;
    for (let i = 0; i < 60; i++)
      m = RESORT_MOVE * nearOf([radius + 1000 + m, 0, 0], radius);
    const moved = add(eye, [m * (1 - 1e-9), 0, 0]);
    const grown = sineAt(moved, foot, up) - sineAt(eye, foot, up);
    const distance = len(sub(foot, eye));
    expect(m).toBeLessThanOrEqual(cameraMove(1000) * (1 + 1e-12));
    expect(grown).toBeGreaterThan(Math.asin((RESORT_MOVE * 1000) / distance));
    expect(grown).toBeLessThanOrEqual(sineDrift(1000, distance));
  });

  it("bounds the heights on screen the shader gives an instance before the tile re-sorts, -1 at the camera's plane included", () => {
    const range: [number, number] = [0, 0];
    let [tightMost, tightLeast, behind, crossed] = [0, 0, 0, 0];
    const outside: string[] = [];
    for (const { before, foot, near, after } of scenes(3, 4000, 6)) {
      const v = sub(foot, before.eye);
      const depth = dot(v, before.forward);
      pixelRange(1, depth, len(v), before.scale, near, range);
      const [least, most] = range;
      for (const b of after) {
        const later = shaderPixels(b, foot, 1);
        if (!within(later, least, most))
          outside.push(
            `depth ${depth}: ${later} px outside [${least}, ${most}]`,
          );
        if (later === -1) behind++;
        if ((later === -1) !== depth <= 0) crossed++;
        if (later > 0 && most > 0 && most < Infinity)
          tightMost = Math.max(tightMost, later / most);
        if (later > 0 && least > 0)
          tightLeast = Math.max(tightLeast, least / later);
      }
    }
    expect(outside.slice(0, 3)).toEqual([]);
    // Not vacuous: feet behind the camera, and feet crossing its plane.
    expect(behind).toBeGreaterThan(1000);
    expect(crossed).toBeGreaterThan(0);
    expect(tightMost).toBeGreaterThan(0.9);
    expect(tightLeast).toBeGreaterThan(0.9);
  });

  it("lets an instance far off the view's axis grow more than 15 % on screen, which the sort allows for", () => {
    // 60° off the view direction (a corner of a wide view), as far as the
    // tile's bounds: the camera turns away and moves toward it.
    const near = 1000;
    const a = (60 * Math.PI) / 180;
    const foot: V = [near * Math.sin(a), 0, near * Math.cos(a)];
    const before: Camera = {
      eye: [0, 0, 0],
      forward: [0, 0, 1],
      up: [0, 1, 0],
      right: [1, 0, 0],
      scale: 1e-3,
      tanX: 2,
      tanY: 1,
    };
    const turn = RESORT_TURN * (1 - 1e-9);
    const forward = rotate(before.forward, [0, 1, 0], -turn);
    const after: Camera = {
      ...before,
      eye: scale(forward, RESORT_MOVE * near * 0.999),
      forward,
      scale: before.scale * (1 - RESORT_SCALE * 0.999),
    };
    const ratio = pixelsOf(after, foot, 1) / pixelsOf(before, foot, 1);
    expect(ratio).toBeGreaterThan(1.15);
    const range: [number, number] = [0, 0];
    pixelRange(1, dot(foot, before.forward), near, before.scale, near, range);
    expect(range[1]).toBeGreaterThanOrEqual(pixelsOf(after, foot, 1));
  });

  it("keeps out of view only instances that stay out of view until the tile re-sorts", () => {
    let kept = 0;
    const cameBack: string[] = [];
    for (const { rand, before, foot, near, after } of scenes(5, 6000, 6)) {
      const r = 50 * rand();
      const v = sub(foot, before.eye);
      const distance = len(v);
      const depth = dot(v, before.forward);
      if (surelyBehind(depth, r, distance, near)) {
        kept++;
        for (const b of after) {
          const later = dot(sub(foot, b.eye), b.forward);
          if (later >= -r)
            cameBack.push(`depth ${depth} → ${later}, radius ${r}`);
        }
      }
      for (const [axis, tan, key] of [
        [before.right, before.tanX, "right"],
        [before.up, before.tanY, "up"],
      ] as const) {
        if (
          !surelyOutside(Math.abs(dot(v, axis)), depth, tan, r, distance, near)
        )
          continue;
        kept++;
        for (const b of after) {
          const w = sub(foot, b.eye);
          const [axisB, tanB] =
            key === "right" ? [b.right, b.tanX] : [b.up, b.tanY];
          const toPlane =
            (Math.abs(dot(w, axisB)) - dot(w, b.forward) * tanB) /
            Math.hypot(1, tanB);
          expect(toPlane).toBeGreaterThan(r);
        }
      }
    }
    expect(cameBack.slice(0, 3)).toEqual([]);
    expect(kept).toBeGreaterThan(1000);
  });

  it("keeps out of view a sphere just past the margin under the worst change the rule lets through", () => {
    const rand = random(19);
    for (let n = 0; n < 200; n++) {
      // A camera `near` meters from the bounds of a tile far larger than that.
      const radius = 1e7;
      const near = 10 ** (1 + 3 * rand());
      const eye: V = [radius + near, 0, 0];
      const forward = unit(sub(direction(rand), [0, 0, 0]));
      const up = unit(cross(cross(forward, direction(rand)), forward));
      const right = cross(forward, up);
      const tan = Math.tan(((20 + 140 * rand()) * Math.PI) / 360);
      const half = Math.atan(tan);
      // The right side's plane: outward normal, and its direction in the
      // plane away from the camera.
      const normal = add(
        scale(right, Math.cos(half)),
        scale(forward, -Math.sin(half)),
      );
      const along = add(
        scale(right, Math.sin(half)),
        scale(forward, Math.cos(half)),
      );
      // A rotation that turns the plane's normal most while the view
      // direction and up axis each turn just under RESORT_TURN.
      const axis = unit(add(up, along));
      const turns = (v: V) => Math.sqrt(Math.max(0, 1 - dot(axis, v) ** 2));
      const theta =
        2 *
        Math.asin(
          Math.min(
            1,
            Math.sin(RESORT_TURN / 2) / Math.max(turns(forward), turns(up)),
          ),
        ) *
        (1 - 1e-9);
      // A sphere 1 to 3 `near` away toward the side's corner, whose
      // distance to the plane is the margin plus its radius plus a hair.
      const distance = near * (1 + 2 * rand());
      const r = 5 * rand();
      const corner = unit(sub(along, up));
      let toPlane = r;
      while (
        !surelyOutside(
          dot(
            sub(
              add(eye, add(scale(corner, distance), scale(normal, toPlane))),
              eye,
            ),
            right,
          ),
          dot(add(scale(corner, distance), scale(normal, toPlane)), forward),
          tan,
          r,
          distance,
          near,
        )
      )
        toPlane *= 1.0001;
      const foot = add(
        eye,
        add(scale(corner, distance), scale(normal, toPlane)),
      );
      // The longest move out through the plane (it moves with the camera,
      // toward the sphere), either turn, the view widened
      // by just under RESORT_SCALE: the sphere stays outside.
      let m = RESORT_MOVE * near;
      for (let i = 0; i < 60; i++)
        m = RESORT_MOVE * nearOf(add(eye, scale(normal, m)), radius);
      for (const sign of [1, -1]) {
        const b: Camera = {
          eye: add(eye, scale(normal, m * (1 - 1e-9))),
          forward: rotate(forward, axis, sign * theta),
          up: rotate(up, axis, sign * theta),
          right: rotate(right, axis, sign * theta),
          scale: 1,
          tanX: tan * (1 + RESORT_SCALE * (1 - 1e-9)),
          tanY: 1,
        };
        expect(
          resorts(
            { eye, forward, up, right, scale: 1, tanX: tan, tanY: 1 },
            b,
            radius,
          ),
        ).toBe(false);
        const w = sub(foot, b.eye);
        const after =
          (Math.abs(dot(w, b.right)) - dot(w, b.forward) * b.tanX) /
          Math.hypot(1, b.tanX);
        expect(
          after,
          `near ${near}, fov ${(2 * half * 180) / Math.PI}°`,
        ).toBeGreaterThan(r);
      }
    }
  });
});

describe("representations left out until the re-sort", () => {
  it("leaves an instance out of a representation only when its shader cannot draw it there", () => {
    const range: [number, number] = [0, 0];
    let left = 0;
    const drawn: string[] = [];
    for (const { rand, before, foot, near, after } of scenes(13, 3000, 4)) {
      const v = sub(foot, before.eye);
      pixelRange(10, dot(v, before.forward), len(v), before.scale, near, range);
      // Edges around the instance's height on screen, measured by distance.
      const size = 10 / (len(v) * before.scale);
      const rise = rand() < 0.2 ? 0 : size * (0.5 + rand());
      const fall = rand() < 0.3 ? 0 : size * (0.3 + rand());
      if (mayShow(range[0], range[1], rise, fall, HANDOVER)) continue;
      left++;
      for (const b of after) {
        const later = shaderPixels(b, foot, 10);
        for (const dither of [true, false]) {
          const ramp = rampOf(dither);
          const r = rise > 0 ? ramp(rise, HANDOVER * rise, later) : 1;
          const f = fall > 0 ? ramp(fall, HANDOVER * fall, later) : 0;
          if (r > f) drawn.push(`${later} px, edges ${rise}, ${fall}`);
        }
      }
    }
    expect(drawn.slice(0, 3)).toEqual([]);
    expect(left).toBeGreaterThan(100);
  });

  it("drops an instance as faded out only when the shader's fade stays 0", () => {
    const range: [number, number] = [0, 0];
    let dropped = 0;
    const shown: string[] = [];
    for (const { rand, before, foot, near, after } of scenes(17, 3000, 4)) {
      const v = sub(foot, before.eye);
      const depth = dot(v, before.forward);
      pixelRange(1, depth, len(v), before.scale, near, range);
      const fadeOutMpp = len(v) * before.scale * (0.6 + 0.6 * rand());
      if (!fadedOut(1, range[1], fadeOutMpp)) continue;
      dropped++;
      for (const b of after) {
        const later = dot(sub(foot, b.eye), b.forward) * b.scale;
        // fade = 1 - ramp(0.5 F, F, mpp): 0 from F on, dithered or not;
        // 1 at or behind the camera's plane, where mpp is not positive.
        if (1 - smoothstep(0.5 * fadeOutMpp, fadeOutMpp, later) > 0)
          shown.push(`depth ${depth}: mpp ${later}, fades at ${fadeOutMpp}`);
      }
    }
    expect(shown.slice(0, 3)).toEqual([]);
    expect(dropped).toBeGreaterThan(100);
  });
});

describe("thinnedOut", () => {
  const thinBelow = 48;
  const drawnLater = (
    pixels: number,
    spacing: number,
    height: number,
    sine: number,
  ) =>
    [true, false].map((dither) =>
      shaderThinning(pixels, spacing, height, sine, thinBelow, dither),
    );

  it("keeps a grazing forest's tree the camera rises to see more steeply before the re-sort", () => {
    // Camera 100 m above flat ground, a 20 m tree 4 km away in a tile whose
    // bounds are 3.9 km away; the camera rises 194 m (under 5 % of 3.9 km).
    const height = 20;
    const near = 3900;
    const sine = (eyeZ: number) => eyeZ / Math.hypot(4000, eyeZ);
    const least = height / Math.sqrt(LAYERS * sine(100));
    const spacing = 0.55 * least;
    const pixels = 27;
    const later = drawnLater(pixels, spacing, height, sine(294));
    expect(Math.max(...later)).toBeGreaterThan(0);
    expect(
      thinnedOut(
        pixels,
        spacing,
        height,
        sine(100),
        near,
        Math.hypot(4000, 100),
        thinBelow,
      ),
    ).toBe(false);
  });

  it("drops only instances the shader's thinning draws nothing of until the next re-sort", () => {
    const range: [number, number] = [0, 0];
    let dropped = 0;
    const drawn: string[] = [];
    for (const { rand, before, foot, near, after } of scenes(11, 1500, 4)) {
      const v = sub(foot, before.eye);
      const distance = len(v);
      const up = direction(rand);
      const sine = sineAt(before.eye, foot, up);
      const height = 5 + 30 * rand();
      pixelRange(
        height,
        dot(v, before.forward),
        distance,
        before.scale,
        near,
        range,
      );
      const least = height / Math.sqrt(LAYERS * Math.max(sine, MIN_SINE));
      // Sizes on screen from 0 to thinBelow: scale the camera's meters per
      // pixel, measured by distance (a foot behind the camera has no depth).
      for (let target = 1; target <= thinBelow; target += 3) {
        const k = height / (distance * before.scale) / target;
        const most = range[1] > 0 ? range[1] / k : range[1];
        for (let share = 0; share <= 1.2; share += 0.05) {
          const spacing = share * least;
          if (
            !thinnedOut(most, spacing, height, sine, near, distance, thinBelow)
          )
            continue;
          dropped++;
          for (const b of after) {
            const shader = shaderPixels(b, foot, height);
            const later = shader > 0 ? shader / k : -1;
            const fade = Math.max(
              ...drawnLater(later, spacing, height, sineAt(b.eye, foot, up)),
            );
            if (fade > 0)
              drawn.push(
                `${target} → ${later} px, spacing ${share.toFixed(2)} × least`,
              );
          }
        }
      }
    }
    expect(drawn.slice(0, 5)).toEqual([]);
    // Not vacuous: the far, dense, grazing case is dropped.
    expect(dropped).toBeGreaterThan(0);
    expect(thinnedOut(12, 1, 20, 0.02, 1000, 5000, thinBelow)).toBe(true);
  });

  it("judges a lifted layer by the foot the shader draws at, not the ground under it", () => {
    // A layer 10 m above flat ground, the camera 1.7 m above it inside the
    // tile (its distance to the tile's bounds clamps to 1 m), a 7 m tree
    // 300 m away. Its matrix: up axis Z, translation the lifted foot.
    const up: V = [0, 0, 1];
    const ground: V = [300, 0, 0];
    const foot = add(ground, scale(up, 10));
    const eye: V = [0, 0, 1.7];
    const matrices = new Float32Array(32);
    matrices.set([1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, ...foot, 1], 16);
    const view: [number, number] = [0, 0];
    instanceView(matrices, 1, { x: eye[0], y: eye[1], z: eye[2] }, view);
    expect(view[0]).toBeCloseTo(sineAt(eye, foot, up), 6);
    expect(view[1]).toBeCloseTo(len(sub(foot, eye)), 3);
    // Judged at the ground, the CPU would drop a tree the shader still
    // draws at about a third of its pixels.
    const height = 7;
    const pixels = 25;
    const spacing = 0.69 * (height / Math.sqrt(LAYERS * MIN_SINE));
    const drawn = Math.max(...drawnLater(pixels, spacing, height, view[0]));
    expect(drawn).toBeGreaterThan(0.2);
    const atGround = sineAt(eye, ground, up);
    expect(
      thinnedOut(pixels, spacing, height, atGround, 1, 300, thinBelow),
    ).toBe(true);
    expect(
      thinnedOut(pixels, spacing, height, view[0], 1, view[1], thinBelow),
    ).toBe(false);
  });

  it("uses constants the shader's literals print exactly", () => {
    // scatter.ts prints them with these digits into the GLSL.
    expect(Number(THIN_FULL.toFixed(3))).toBe(THIN_FULL);
    expect(Number(THIN_SPACING.toFixed(1))).toBe(THIN_SPACING);
    expect(Number(LAYERS.toFixed(1))).toBe(LAYERS);
    expect(Number(MIN_SINE.toFixed(3))).toBe(MIN_SINE);
  });
});

describe("sortInstance", () => {
  const thinBelow = 48;

  /**
   * Whether a representation whose shader draws from `rise` to `fall`
   * pixels (its `nvrScatterEdges`) draws an instance seen from `c`, as the
   * scatter shader decides it (scatter.ts, the `project_vertex` patch):
   *   fade = (1 - ramp(0.5 F, F, mpp)) × thinning
   *   rise = edges.x > 0 ? ramp(x, HANDOVER x, pixels) : 1
   *   fall = edges.y > 0 ? ramp(y, HANDOVER y, pixels) : 0
   * and it is drawn where `fade × rise > fade × fall`. The shadow pass
   * measures the same from the main camera.
   */
  function draws(
    c: Camera,
    foot: V,
    up: V,
    height: number,
    fadeOutMpp: number,
    spacing: number,
    rise: number,
    fall: number,
    dither: boolean,
  ): boolean {
    const ramp = rampOf(dither);
    const mpp = dot(sub(foot, c.eye), c.forward) * c.scale;
    const pixels = shaderPixels(c, foot, height);
    const fade =
      (1 - ramp(0.5 * fadeOutMpp, fadeOutMpp, mpp)) *
      shaderThinning(
        pixels,
        spacing,
        height,
        sineAt(c.eye, foot, up),
        thinBelow,
        dither,
      );
    const r = rise > 0 ? ramp(rise, HANDOVER * rise, pixels) : 1;
    const f = fall > 0 ? ramp(fall, HANDOVER * fall, pixels) : 0;
    return fade * r > fade * f;
  }

  /** Whether a sphere `r` meters wide around `foot` may be seen from `c`:
   * no plane of the view (its sides, and the camera's plane) has it all on
   * the far side. */
  function maySee(c: Camera, foot: V, r: number): boolean {
    const w = sub(foot, c.eye);
    const depth = dot(w, c.forward);
    if (depth < -r) return false;
    return (
      [
        [c.right, c.tanX],
        [c.up, c.tanY],
      ] as const
    ).every(
      ([axis, tan]) =>
        (Math.abs(dot(w, axis)) - depth * tan) / Math.hypot(1, tan) <= r,
    );
  }

  type Placed = {
    foot: V;
    up: V;
    height: number;
    radius: number;
    fadeOutMpp: number;
    spacing: number;
  };

  /** The sort's choice for an instance seen from `c`. */
  function sortFrom(
    c: Camera,
    near: number,
    p: Placed,
    reps: Representation[],
    castsShadow: boolean,
  ) {
    const v = sub(p.foot, c.eye);
    const view: SortView = {
      scale: c.scale,
      tanX: c.tanX,
      tanY: c.tanY,
      near,
      thinBelow,
      castsShadow,
    };
    const main: boolean[] = [];
    const shadow: boolean[] = [];
    sortInstance(
      {
        depth: dot(v, c.forward),
        across: Math.abs(dot(v, c.right)),
        up: Math.abs(dot(v, c.up)),
        distance: len(v),
        height: p.height,
        radius: p.radius,
        fadeOutMpp: p.fadeOutMpp,
        spacing: p.spacing,
        sine: () => sineAt(c.eye, p.foot, p.up),
      },
      view,
      reps,
      main,
      shadow,
    );
    return { main, shadow };
  }

  /** Where the shaders draw `p` from `b` that the sort left out: in the main
   * pass where it may be seen, in the shadow pass where its shadow may fall
   * in view. A representation's shadow pass draws its main instances too. */
  function missed(
    b: Camera,
    p: Placed,
    reps: Representation[],
    castsShadow: boolean,
    sorted: { main: boolean[]; shadow: boolean[] },
  ): string[] {
    const out: string[] = [];
    for (const dither of [true, false]) {
      reps.forEach((rep, k) => {
        const drawn = (rise: number, fall: number) =>
          draws(
            b,
            p.foot,
            p.up,
            p.height,
            p.fadeOutMpp,
            p.spacing,
            rise,
            fall,
            dither,
          );
        if (
          !sorted.main[k] &&
          maySee(b, p.foot, p.radius) &&
          drawn(rep.rise, rep.fall)
        )
          out.push(`main ${k} (${rep.rise}, ${rep.fall}), dither ${dither}`);
        if (
          castsShadow &&
          rep.shadow &&
          !sorted.main[k] &&
          !sorted.shadow[k] &&
          maySee(b, p.foot, p.radius + SHADOW_REACH * p.height) &&
          drawn(rep.shadow.rise, rep.shadow.fall)
        )
          out.push(
            `shadow ${k} (${rep.shadow.rise}, ${rep.shadow.fall}), dither ${dither}`,
          );
      });
    }
    return out;
  }

  it("keeps an instance in every representation whose shader may draw it where it may be seen, until the tile re-sorts", () => {
    const rand = random(23);
    const failures: string[] = [];
    let [leftOut, crossedDrawn, shadowOnly] = [0, 0, 0];
    for (let n = 0; n < 4000; n++) {
      const bounds = 10 ** (1 + 4 * rand());
      const before = camera(rand, bounds);
      const foot = scale(direction(rand), bounds * Math.cbrt(rand()));
      // Half the cameras stand inside the tile, near the instance: their
      // distance to the bounds clamps to 1 m.
      if (rand() < 0.5)
        before.eye = add(foot, scale(direction(rand), 10 ** (3 * rand())));
      const near = nearOf(before.eye, bounds);
      const height = 1 + 39 * rand();
      const up = direction(rand);
      const distance = Math.max(len(sub(foot, before.eye)), 1);
      const least =
        height /
        Math.sqrt(LAYERS * Math.max(sineAt(before.eye, foot, up), MIN_SINE));
      const p: Placed = {
        foot,
        up,
        height,
        radius: height * (1 + 0.6 * rand()),
        fadeOutMpp: distance * before.scale * (0.3 + 3 * rand()),
        spacing: least * (0.3 + 1.2 * rand()),
      };
      // 1 to 3 levels, the coarsest taking over at 64 to 128 px (from the
      // impostor, when there is one: the impostor edges of the `quality`
      // levels), each finer 1.6 to 4 times further.
      const levels = 1 + Math.floor(3 * rand());
      const edges: number[] = [];
      for (
        let e = 64 + 64 * rand(), l = 0;
        l < levels;
        l++, e *= 1.6 + 2.4 * rand()
      )
        edges.unshift(e);
      const reps = representations(edges, rand() < 0.6);
      const castsShadow = rand() < 0.7;
      const sorted = sortFrom(before, near, p, reps, castsShadow);
      leftOut += sorted.main.filter((m) => !m).length;
      shadowOnly += sorted.shadow.filter((s, k) => s && !sorted.main[k]).length;
      const depth = dot(sub(foot, before.eye), before.forward);
      for (const b of changes(rand, before, bounds, 6)) {
        const lost = missed(b, p, reps, castsShadow, sorted);
        if (lost.length > 0)
          failures.push(`scene ${n}: ${lost[0]} (${lost.length})`);
        const later = dot(sub(foot, b.eye), b.forward);
        if (later > 0 !== depth > 0 && maySee(b, foot, p.radius))
          crossedDrawn++;
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
    // Not vacuous: the sort leaves instances out, sends some to a shadow
    // pass only, and sees feet cross the camera's plane.
    expect(leftOut).toBeGreaterThan(2000);
    expect(shadowOnly).toBeGreaterThan(100);
    expect(crossedDrawn).toBeGreaterThan(10);
  });

  // The camera of the cases below: 1000 CSS pixels tall with a 60° view
  // (the view 1.6 times as wide), inside the tile (its distance to the
  // bounds clamps to 1 m).
  const tanY = Math.tan(Math.PI / 6);
  const at = (eye: V, forward: V, up: V, tanX = 1.6 * tanY): Camera => ({
    eye,
    forward,
    up,
    right: cross(forward, up),
    scale: (2 * tanY) / 1000,
    tanX,
    tanY,
  });
  const pitched = (eye: V, pitch: number) =>
    at(
      eye,
      [0, Math.cos(pitch), Math.sin(pitch)],
      [0, -Math.sin(pitch), Math.cos(pitch)],
    );
  /** A tree whose fade and thinning keep it: only its size picks levels. */
  const tree = (foot: V, height: number): Placed => ({
    foot,
    up: [0, 0, 1],
    height,
    radius: 1.1 * height,
    fadeOutMpp: 10,
    spacing: 10 * height,
  });

  it("keeps a tall tree whose foot is just behind the camera for the level that draws it once the camera tips down", () => {
    // Camera 1.7 m above the ground, looking 60° up; a 15 m tree 2.9 m
    // ahead, its foot just behind the camera's plane, its crown in view.
    const before = pitched([0, 0, 1.7], Math.PI / 3);
    const p = tree([0, 2.9, 0], 15);
    expect(dot(sub(p.foot, before.eye), before.forward)).toBeLessThan(0);
    const reps = representations([600, 64], true);
    const sorted = sortFrom(before, 1, p, reps, false);
    // Tipping down by less than RESORT_TURN brings the foot in front, where
    // the finest level draws the tree a million pixels tall.
    const after = pitched([0, 0, 1.7], Math.PI / 3 - 0.0105);
    expect(resorts(before, after, 0)).toBe(false);
    expect(shaderPixels(after, p.foot, 15)).toBeGreaterThan(1e5);
    expect(missed(after, p, reps, false, sorted)).toEqual([]);
    expect(sorted.main[0]).toBe(true);
  });

  it("keeps a near tree for the impostor, which draws it once its foot slips behind the camera", () => {
    // A 15 m tree 3 m away almost square to the view, 5 cm ahead: a turn of
    // 0.02 rad puts its foot behind the camera, where the impostor (which
    // draws from any height, -1 included) draws it.
    const before = at([0, 0, 1.7], [0, 1, 0], [0, 0, 1], 1);
    const p = tree([Math.sqrt(9 - 0.0025), 0.05, 1.7], 15);
    const reps = representations([600, 64], true);
    const sorted = sortFrom(before, 1, p, reps, false);
    const turn = 0.02;
    const after = at(
      [0, 0, 1.7],
      rotate([0, 1, 0], [0, 0, 1], turn),
      [0, 0, 1],
      1,
    );
    expect(resorts(before, after, 0)).toBe(false);
    expect(shaderPixels(after, p.foot, 15)).toBe(-1);
    expect(missed(after, p, reps, false, sorted)).toEqual([]);
    expect(sorted.main[2]).toBe(true);
  });

  it("sends a near tree just out of view to the level whose shadow pass draws its size", () => {
    // A 15 m tree 40 m to the side and 5 m ahead of a 90° wide view: out of
    // view, but its shadow (up to SHADOW_REACH heights long) may fall in it.
    // 2600 px tall, past the impostor's shadow range: the coarsest level
    // casts it.
    const before = at([0, 0, 1.7], [0, 1, 0], [0, 0, 1], 1);
    const p = tree([40, 5, 1.7], 15);
    const reps = representations([600, 64], true);
    const sorted = sortFrom(before, 1, p, reps, true);
    expect(sorted.main).toEqual([false, false, false]);
    expect(missed(before, p, reps, true, sorted)).toEqual([]);
    expect(sorted.shadow[1]).toBe(true);
  });

  it("keeps a far tree's shadow from just out of view that its shader draws at under 3 pixels", () => {
    // No impostor: the single level draws from SMALLEST pixels. A 15 m tree
    // 7 km away 49° off the axis of a 90° wide view: 2.83 px tall by its
    // depth (1.89 by its distance), out of view even once the view widens
    // by RESORT_SCALE, its shadow maybe in view.
    const before = at([0, 0, 0], [0, 1, 0], [0, 0, 1], 1);
    const a = (49 * Math.PI) / 180;
    const p = tree([7000 * Math.sin(a), 7000 * Math.cos(a), 0], 15);
    const reps = representations([64], false);
    expect(reps[0].shadow).toEqual({ rise: SMALLEST, fall: 0 });
    const sorted = sortFrom(before, 1, p, reps, true);
    expect(sorted.main[0]).toBe(false);
    expect(shaderPixels(before, p.foot, 15)).toBeCloseTo(2.83, 2);
    expect(missed(before, p, reps, true, sorted)).toEqual([]);
    expect(sorted.shadow[0]).toBe(true);
  });

  it("gives the coarsest level the finer levels' shadows and the impostor its own", () => {
    expect(representations([600, 150, 64], true)).toEqual([
      { rise: 600, fall: 0 },
      { rise: 150, fall: 600 },
      { rise: 64, fall: 150, shadow: { rise: 64, fall: 0 } },
      { rise: 0, fall: 64, shadow: { rise: 0, fall: 64 } },
    ]);
    expect(representations([64], false)).toEqual([
      { rise: SMALLEST, fall: 0, shadow: { rise: SMALLEST, fall: 0 } },
    ]);
  });
});

describe("radiusPerHeight", () => {
  it("covers every vertex a model level or the impostor's quad draws, swayed by the wind", () => {
    const rand = random(29);
    const far: string[] = [];
    for (let n = 0; n < 2000; n++) {
      // A model 1 to 3 units tall reaching up to twice that from its origin
      // (a wide prop), an impostor sphere around it, an instance 2 to 30 m.
      const height = 1 + 2 * rand();
      const reach = height * (0.5 + 1.5 * rand());
      const center: V = [0, height * rand(), 0];
      const sphere = { center: len(center), radius: reach };
      const wind = 0.3 * rand();
      const meters = 2 + 28 * rand();
      const s = meters / height;
      const k = radiusPerHeight(reach, height, sphere, wind) * meters;
      // A vertex of a level, moved as the shader moves it in the wind:
      // `wind × height × along² × sway`, along clamped to 1.5, sway at most 1.
      const vertex = scale(direction(rand), reach * Math.sqrt(rand()));
      const along = Math.min(Math.max(vertex[1] / height, 0), 1.5);
      const sway =
        0.65 + 0.3 * Math.sin(10 * rand()) + 0.05 * Math.sin(10 * rand());
      const moved = add(scale(vertex, s), [
        wind * meters * along * along * sway,
        0,
        0,
      ]);
      if (len(moved) > k * (1 + 1e-12)) far.push(`vertex ${len(moved)} > ${k}`);
      // A corner of the impostor's quad, square to any view.
      const z = direction(rand);
      const x = unit(cross(z, direction(rand)));
      const y = cross(z, x);
      const corner = add(center, scale(add(x, y), sphere.radius));
      if (len(scale(corner, s)) > k * (1 + 1e-12))
        far.push(`corner ${len(corner)}`);
    }
    expect(far.slice(0, 3)).toEqual([]);
    expect(WIND_REACH).toBe(2.25);
    // A prop 1.5 units tall reaching 2.25 from its origin is no sphere as
    // wide as it is tall.
    expect(radiusPerHeight(2.25, 1.5, undefined, 0)).toBe(1.5);
  });
});

describe("levelEdges", () => {
  it("is the rule navara-scatter-tiles switches levels by", () => {
    for (const { triangles, edges } of edgeCases) {
      const found = levelEdges(triangles, "ultra");
      expect(found).toHaveLength(edges.length);
      found.forEach((edge, k) => expect(edge).toBeCloseTo(edges[k], 2));
    }
  });

  const QUALITIES: Quality[] = ["low", "medium", "high", "ultra"];
  /** 1 to 4 levels, finest first, of 12 to 200 000 triangles each, in any
   * order (a file's coarser level may have more). */
  const levelTriangles = (rand: () => number) =>
    Array.from({ length: 1 + Math.floor(4 * rand()) }, () =>
      Math.round(12 * Math.exp(Math.log(200_000 / 12) * rand())),
    );

  it("keeps each level within its triangle budget, apart from the next, and the impostor's edge on the coarsest", () => {
    const rand = random(41);
    const failures: string[] = [];
    for (let n = 0; n < 2000; n++) {
      const triangles = levelTriangles(rand);
      for (const quality of QUALITIES) {
        const { trianglesPerPixel, impostorEdge } = LEVEL_DETAIL[quality];
        const edges = levelEdges(triangles, quality);
        const last = triangles.length - 1;
        if (edges.length !== triangles.length || edges[last] !== impostorEdge)
          failures.push(`${quality} ${triangles}: coarsest ${edges[last]}`);
        for (let k = 0; k < last; k++) {
          // A level drawn for instances `edges[k]` pixels tall draws no more
          // than `trianglesPerPixel` triangles per square pixel.
          if (triangles[k] > trianglesPerPixel * edges[k] ** 2 * (1 + 1e-9))
            failures.push(`${quality} ${triangles}: level ${k} over budget`);
          if (edges[k] < EDGE_GAP * edges[k + 1] * (1 - 1e-9))
            failures.push(
              `${quality} ${triangles}: levels ${k} and ${k + 1} meet`,
            );
        }
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });

  it("switches to coarser representations no later as the quality goes down", () => {
    const rand = random(43);
    const failures: string[] = [];
    for (let n = 0; n < 2000; n++) {
      const triangles = levelTriangles(rand);
      const edges = QUALITIES.map((q) => levelEdges(triangles, q));
      for (let q = 0; q + 1 < QUALITIES.length; q++) {
        edges[q].forEach((edge, k) => {
          if (edge < edges[q + 1][k])
            failures.push(`${QUALITIES[q]} ${triangles}: level ${k} ${edge}`);
        });
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
    // Not vacuous: each step down raises some edge.
    const triangles = [12_000, 3_000, 800];
    const raised = QUALITIES.slice(1).map((q, i) =>
      levelEdges(triangles, QUALITIES[i]).some(
        (e, k) => e > levelEdges(triangles, q)[k],
      ),
    );
    expect(raised).toEqual([true, true, true]);
  });

  it("keeps ultra's edges: √(T / 0.25) pixels, 1.6 apart, the impostor below 64", () => {
    // sqrt(3000 / 0.25) = 109.54 > 1.6 * 64; sqrt(12000 / 0.25) = 219.09 >
    // 1.6 * 109.54. A light finer level is held 1.6 times above the next.
    expect(levelEdges([12_000, 3_000, 800], "ultra")).toEqual([
      expect.closeTo(219.089, 3),
      expect.closeTo(109.545, 3),
      64,
    ]);
    expect(levelEdges([1_000, 800], "ultra")).toEqual([
      expect.closeTo(102.4, 9),
      64,
    ]);
    expect(levelEdges([500], "ultra")).toEqual([64]);
  });
});
