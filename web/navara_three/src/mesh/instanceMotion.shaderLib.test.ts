/**
 * Every vertex shader of three's `ShaderLib`, as three ships it and as
 * Navara draws it after `overrideMaterialsForMRT`, moved by a motion. The
 * motion's own check reads the source before three expands its chunks, so
 * these tests expand them and pin what three's chunks read of the matrices
 * the motion replaces.
 *
 * The snapshot holds the lines of the shaders that read the matrices or set
 * `gl_Position`. When a three update or a change to Navara's patch changes
 * it, read the diff before updating it: the motion moves an instance only
 * through `instanceMatrix`, `modelViewMatrix` and `normalMatrix`, and
 * `modelMatrix` holds the moved position in f32 alone, so a shader that
 * projects through `modelMatrix` draws the instance off by up to about half
 * a metre.
 *
 * Faults planted by hand, each seen failing here:
 * - a chunk that reads `modelViewMatrix`, included before `<common>` in
 *   `basic`: "reads the matrices only after the motion's GLSL", while the
 *   motion's own check accepts it;
 * - `project_vertex` projecting with `viewMatrix * modelMatrix`: the
 *   snapshot of every shader that includes it;
 * - the motion's GLSL inserted before `<common>` in `motionVertex`: "has
 *   the motion's GLSL after <common>" of every shader with `<common>`.
 */
import { BoxGeometry, InstancedMesh, ShaderLib, ShaderMaterial } from "three";
import { describe, expect, it, vi } from "vitest";

import type { ViewContext } from "../core/ViewContext";
import { overrideMaterialsForMRT } from "../material/overrideMaterialsForMRT";
import { compileMaterial } from "../test-utils/compileShaders";
import {
  matrixReads,
  testBinding,
  withoutMotion,
} from "../test-utils/motionShader";
import { resolveIncludes, withoutComments } from "../test-utils/threeShader";

import { applyInstanceMotion, checkInstanceMotion } from "./instanceMotion";

// Cameras are encoded for the GPU in a WASM these tests do not load.
vi.mock("@navaramap/three-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@navaramap/three-api")>()),
  encodePositionRTE: vi.fn(),
}));

type Name = keyof typeof ShaderLib;
const NAMES = Object.keys(ShaderLib) as Name[];

const sources = () =>
  Object.fromEntries(
    NAMES.map((name) => [name, ShaderLib[name].vertexShader]),
  ) as Record<Name, string>;
const THREE = sources();
// This file's own copy of three: the patch reaches no other test file.
overrideMaterialsForMRT();
const NAVARA = sources();

const COMMON = /^[ \t]*#include +<common>/m;

const ctx = {
  getRenderer: () => ({ properties: { get: () => ({}) } }),
} as unknown as ViewContext;

function meshOf(vertexShader: string) {
  const material = new ShaderMaterial({
    vertexShader,
    fragmentShader: "void main() {}",
  });
  return { material, mesh: new InstancedMesh(new BoxGeometry(), material, 2) };
}

describe.each([
  ["three", THREE],
  ["Navara", NAVARA],
])("%s's ShaderLib vertex shader", (_, source) => {
  it.each(NAMES)("%s is accepted, casting a shadow or not", (name) => {
    const { mesh } = meshOf(source[name]);
    for (const castShadow of [false, true]) {
      mesh.castShadow = castShadow;
      expect(() => checkInstanceMotion(ctx, [mesh], testBinding)).not.toThrow();
    }
  });

  it.each(NAMES)(
    "%s is its own source with the motion's GLSL and one line at the start of main()",
    (name) => {
      const { material, mesh } = meshOf(source[name]);
      applyInstanceMotion([mesh], testBinding, { radius: 1 });
      const vertex = compileMaterial(material);
      expect(withoutMotion(vertex)).toBe(source[name]);
      expect(vertex.match(/nvr_motionSetup\(\)\)/g)).toHaveLength(1);
      expect(vertex).toMatch(/void main\(\) \{\n[^\n]*nvr_motionSetup\(\)\)/);
    },
  );

  it.each(NAMES)(
    "%s, expanded, reads the matrices only after the motion's GLSL",
    (name) => {
      const { material, mesh } = meshOf(source[name]);
      applyInstanceMotion([mesh], testBinding, { radius: 1 });
      const reads = matrixReads(compileMaterial(material));
      expect(reads.start).toBeGreaterThanOrEqual(0);
      expect(reads.before).toEqual([]);
      expect(reads.redefined).toHaveLength(4);
    },
  );

  it.each(NAMES.filter((name) => COMMON.test(source[name])))(
    "%s, expanded, has the motion's GLSL after <common>, whose definitions it may use",
    (name) => {
      const { material, mesh } = meshOf(source[name]);
      applyInstanceMotion([mesh], testBinding, { radius: 1 });
      const reads = matrixReads(compileMaterial(material));
      const common = resolveIncludes("#include <common>");
      const at = reads.expanded.indexOf(common);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at + common.length).toBeLessThanOrEqual(reads.start);
    },
  );
});

const READS =
  /\b(?:instanceMatrix|modelViewMatrix|modelMatrix|normalMatrix|viewMatrix|projectionMatrix)\b|\bgl_Position\s*=/;

describe.each([
  ["three", THREE],
  ["Navara", NAVARA],
])("%s's ShaderLib vertex shader, expanded", (_, source) => {
  it.each(NAMES)(
    "%s reads the matrices and sets gl_Position as the snapshot",
    (name) => {
      const lines = withoutComments(resolveIncludes(source[name]))
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => READS.test(line));
      expect(lines).toMatchSnapshot();
    },
  );
});
