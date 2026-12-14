import type { MotionBinding } from "../core/MotionDesc";

import { resolveIncludes, withoutComments } from "./threeShader";

/** A binding whose motion places every object at the origin. */
export const testBinding: MotionBinding = {
  motionId: "motion",
  shader: {
    vertex:
      "bool nvr_motion(int o, out vec3 h, out vec3 l, out mat3 a) { h = vec3(0.0); l = vec3(0.0); a = mat3(1.0); return true; }",
    uniforms: {},
    defines: {},
    cacheKey: "test",
  },
  objects: Int32Array.from([0, 1]),
  object: (i) => ({ id: i, properties: {} }),
};

const LAST_DEFINE = "#define normalMatrix nvr_motionNormalMatrix\n";

/** `vertex`, moved with {@link testBinding}, without anything the motion inserts. */
export function withoutMotion(vertex: string): string {
  const moved = vertex.replace(/\n[^\n]*nvr_motionSetup\(\)\)[^\n]*/, "");
  const start = moved.indexOf(`\n${testBinding.shader.vertex}`);
  const last = moved.indexOf(LAST_DEFINE);
  if (moved === vertex || start < 0 || last < start) {
    throw new Error("the shader holds no motion inserted by testBinding");
  }
  const end = last + LAST_DEFINE.length;
  return moved.slice(0, start) + moved.slice(end);
}

const MATRICES =
  /\b(?:instanceMatrix|modelViewMatrix|modelMatrix|normalMatrix)\b/g;

/**
 * What a vertex shader moved with {@link testBinding} reads of the four
 * matrices the motion replaces, once three has expanded its chunks: `before`
 * lists the reads ahead of the motion's GLSL, which get three's matrices
 * instead of the moved ones; `redefined` lists every `#define` or `#undef` of
 * those names, the motion's four included.
 */
export function matrixReads(vertex: string): {
  /** Where the motion's GLSL starts in the expanded source, or -1. */
  start: number;
  expanded: string;
  before: string[];
  redefined: string[];
} {
  const expanded = resolveIncludes(vertex);
  const start = expanded.indexOf(`\n${testBinding.shader.vertex}\n`);
  return {
    start,
    expanded,
    before:
      withoutComments(expanded.slice(0, Math.max(start, 0))).match(MATRICES) ??
      [],
    redefined:
      withoutComments(expanded).match(
        /#[ \t]*(?:define|undef)[ \t]+(?:instanceMatrix|modelViewMatrix|modelMatrix|normalMatrix)\b/g,
      ) ?? [],
  };
}
