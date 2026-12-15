import SampledPositionPose from "@shaders/glsl/chunks/sampled_position_motion_pars_vertex.glsl";
import {
  BoxGeometry,
  BufferGeometry,
  DirectionalLight,
  Float32BufferAttribute,
  FloatType,
  InstancedMesh,
  type Material,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshLambertMaterial,
  MeshMatcapMaterial,
  MeshNormalMaterial,
  MeshPhongMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  MeshToonMaterial,
  NearestFilter,
  PerspectiveCamera,
  RGBAFormat,
  Scene,
  ShaderMaterial,
  ShadowMaterial,
  Vector3,
  WebGLRenderer,
  type WebGLRendererParameters,
  WebGLRenderTarget,
} from "three";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { VISIBILITY_GLSL, type MotionBinding } from "../core/MotionDesc";
import {
  computeGBufferDefines,
  resolveGBufferOptions,
  type GBufferOptions,
} from "../material/gbufferLayout";
import {
  overrideMaterialsForMRT,
  setupMaterialForMRT,
} from "../material/overrideMaterialsForMRT";
import {
  createWebGL2Context,
  supportsReversedDepthBuffer,
} from "../utils/depthBuffer";

import { applyInstanceMotion } from "./instanceMotion";

// On a WebGL2 driver, what applyInstanceMotion makes of a moved mesh:
// - every material a moved mesh can be drawn with, and the motion docs'
//   minimal ShaderMaterial, compiles and links with the sampledPositions
//   GLSL, evaluated by its pass or per vertex (NVR_MO_DIRECT), with and
//   without modelMatrixIsLocal, under each G-buffer layout and depth mode,
//   together with the depth material the motion draws its shadow with, and
//   both programs hold the motion's vertex code (a refused shader would be
//   compiled unmoved, without errors);
// - the modelViewMatrix a moved vertex shader reads keeps the centimeter
//   precision the motion docs claim for objects on the Earth's surface, read
//   back from a float target against the offset computed in f64, around a
//   camera whose RTE high halves the objects share and around one whose
//   high halves they cross. As a control, the same objects projected through
//   the f32 modelMatrix are off by more than 10 cm, so the readback can tell
//   the precision apart.
// The precision tests run first: on SwiftShader, a readback after the
// compile cases waits for the work they queued, past the test timeout.
//
// Faults planted by hand (2026-12-15), each with the same result on
// SwiftShader and on an Apple M2 Pro (ANGLE Metal):
// - an undeclared identifier under NVR_MOTION_MODEL_LOCAL in the motion's
//   GLSL: the 198 modelMatrixIsLocal cases fail, the others pass;
// - an undeclared identifier in moving_object_pars.glsl, included only
//   under NVR_MO_DIRECT: the 198 per-vertex cases fail;
// - an undeclared identifier under a define set on the motion's depth
//   material alone: all 396 cases fail, so each case compiles the shadow;
// - the renderer's shadow map turned off: all 396 cases fail on the
//   programs check, the depth material never drawn;
// - the motion refusing the depth shader (`vHighPrecisionZW`): all 396
//   cases fail on the programs check, the shadow compiled unmoved;
// - the offset from the camera taken as (high + low) - (camera high + low):
//   the Tokyo scene fails (178 mm off);
// - the offset taken from the low halves alone, or with the high halves'
//   difference negated: the scene next to the steps fails (113 km and
//   227 km off), the Tokyo scene passes;
// - `* nvr_motionRteOne` left out of that offset: not caught (1.69 / 1.65
//   mm): neither compiler reassociates the halves here, which the uniform
//   guards against on others.
// Not caught either: an undeclared identifier under DEPTH_PACKING, which
// three defines in the fragment shader only.

// The camera's RTE halves come from a WASM these tests do not load: split as
// EncodedFloat::encode does (crates/navara_core/src/encoding.rs), the high
// half a multiple of 65536 toward zero and the rest in the low half.
const rte = vi.hoisted(() => {
  const split = (value: number): [number, number] => {
    const high =
      value >= 0
        ? Math.floor(value / 65536) * 65536
        : -Math.floor(-value / 65536) * 65536;
    return [high, value - high];
  };
  return { split };
});

vi.mock("@navaramap/three-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@navaramap/three-api")>()),
  encodePositionRTE: (
    original: { x: number; y: number; z: number },
    high: { set(x: number, y: number, z: number): unknown },
    low: { set(x: number, y: number, z: number): unknown },
  ) => {
    const [hx, lx] = rte.split(original.x);
    const [hy, ly] = rte.split(original.y);
    const [hz, lz] = rte.split(original.z);
    high.set(hx, hy, hz);
    low.set(lx, ly, lz);
    return { high, low };
  },
}));

/** A renderer in `mode`, or null when the context cannot draw it. */
function createRenderer(
  mode: WebGLRendererParameters,
): { renderer: WebGLRenderer; errors: string[] } | null {
  const canvas = document.createElement("canvas");
  const context = createWebGL2Context(canvas, {
    antialias: false,
    stencil: true,
  });
  if (!context) return null;
  if (mode.reversedDepthBuffer && !supportsReversedDepthBuffer(context)) {
    return null;
  }
  const renderer = new WebGLRenderer({ ...mode, canvas, context });
  renderer.setSize(4, 4, false);
  const errors: string[] = [];
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl, program, vs, fs) => {
    errors.push(
      [
        gl.getProgramInfoLog(program),
        gl.getShaderInfoLog(vs),
        gl.getShaderInfoLog(fs),
      ]
        .filter(Boolean)
        .join("\n")
        .trim(),
    );
  };
  return { renderer, errors };
}

describe("the RTE split the camera is mocked with", () => {
  // The values EncodedFloat::encode's rule gives: the high half rounded
  // toward zero, so a negative value keeps a negative low half.
  it.each([
    [6371000.123456, 6356992, 14008.123456],
    [-3954843.5, -3932160, -22683.5],
    [65536, 65536, 0],
    [-70000.5, -65536, -4464.5],
  ])("splits %f into %f and %f", (value, high, low) => {
    const [h, l] = rte.split(value);
    expect(h).toBe(high);
    expect(l).toBeCloseTo(low, 9);
  });
});

/** The binding of a sampledPositions motion, its textures left empty. */
function sampledPositionsBinding(direct: boolean): MotionBinding {
  return {
    motionId: "motion",
    shader: {
      vertex: `${SampledPositionPose}\n${VISIBILITY_GLSL}`,
      uniforms: {
        nvr_moSamples: { value: null },
        nvr_moRecords: { value: null },
        nvr_moTimeHigh: { value: 0 },
        nvr_moTimeLow: { value: 0 },
        nvr_moOne: { value: 1 },
        nvr_moState0: { value: null },
        nvr_moState1: { value: null },
        nvr_moHeadingMode: { value: 1 },
        nvr_moFixedHeading: { value: 0 },
        nvr_motionVisible: { value: 1 },
      },
      // Binary search steps over the samples of the object with the most.
      defines: {
        NVR_MO_SEARCH_STEPS: 2,
        ...(direct ? { NVR_MO_DIRECT: 1 } : {}),
      },
      cacheKey: `sampledPositions|${direct ? "direct" : "pass"}`,
    },
    objects: Int32Array.from([0, 1]),
    object: (index) => ({ id: index, properties: {} }),
  };
}

/** The vertex shader the motion docs show for a ShaderMaterial. */
function minimal(): ShaderMaterial {
  const material = new ShaderMaterial({
    vertexShader: /* glsl */ `
      varying vec3 vNormal;
      void main() {
        vNormal = normalize(normalMatrix * mat3(instanceMatrix) * normal);
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vNormal;
      void main() {
        float light = 0.4 + 0.6 * max(dot(normalize(vNormal), vec3(0.0, 0.0, 1.0)), 0.0);
        gl_FragColor = vec4(vec3(0.2, 0.8, 1.0) * light, 1.0);
      }`,
  });
  setupMaterialForMRT(material, { normal: "vNormal" });
  return material;
}

// The materials of debug/motion-shaders a motion moves: the ShaderLib
// entries a mesh is drawn with, but points, lines and sprites, which it
// refuses, and distance, which three draws only in a point light's shadow
// pass (a mesh drawn with it throws); and the docs' ShaderMaterial.
const MATERIALS: Record<string, () => Material> = {
  basic: () => new MeshBasicMaterial(),
  lambert: () => new MeshLambertMaterial(),
  phong: () => new MeshPhongMaterial(),
  standard: () => new MeshStandardMaterial(),
  physical: () => new MeshPhysicalMaterial(),
  toon: () => new MeshToonMaterial(),
  matcap: () => new MeshMatcapMaterial(),
  normal: () => new MeshNormalMaterial(),
  depth: () => new MeshDepthMaterial(),
  shadow: () => new ShadowMaterial(),
  minimal,
};

const GBUFFER_LAYOUTS: Record<string, GBufferOptions> = {
  "no G-buffer": {},
  normal: { normal: true },
  "every buffer": {
    normal: true,
    selectiveEffect: true,
    emissive: true,
    shadow: true,
  },
};

// The depth modes a view can draw with: reversed by default, logarithmic
// where EXT_clip_control is missing, standard when both are turned off.
const DEPTH_MODES = {
  reversed: { reversedDepthBuffer: true },
  logarithmic: { logarithmicDepthBuffer: true },
  standard: {},
} satisfies Record<string, WebGLRendererParameters>;

const PATHS = {
  "evaluation pass": false,
  "per vertex": true,
};

const MODEL = {
  "instance matrix alone": false,
  modelMatrixIsLocal: true,
};

/** Whether the program three last drew `material` with runs the motion. */
function moved(renderer: WebGLRenderer, material: Material): boolean {
  const program = (
    renderer.properties.get(material) as {
      currentProgram?: { program: WebGLProgram };
    }
  ).currentProgram?.program;
  if (!program) return false;
  const gl = renderer.getContext();
  return (gl.getAttachedShaders(program) ?? []).some(
    (shader) =>
      gl.getShaderParameter(shader, gl.SHADER_TYPE) === gl.VERTEX_SHADER &&
      (gl.getShaderSource(shader) ?? "").includes("nvr_motionSetup()"),
  );
}

/** ECEF meters of a geodetic position on WGS84. */
function ecef(lngDeg: number, latDeg: number, height: number): Vector3 {
  const a = 6378137;
  const e2 = 6.69437999014e-3;
  const lng = (lngDeg * Math.PI) / 180;
  const lat = (latDeg * Math.PI) / 180;
  const n = a / Math.sqrt(1 - e2 * Math.sin(lat) ** 2);
  return new Vector3(
    (n + height) * Math.cos(lat) * Math.cos(lng),
    (n + height) * Math.cos(lat) * Math.sin(lng),
    (n * (1 - e2) + height) * Math.sin(lat),
  );
}

/** Objects 0.5 m to 5 km around `camera`, each with a fraction of a millimeter on every axis. */
function around(camera: Vector3): Vector3[] {
  return [0.5, 3, 20, 150, 600, 1500, 3000, 5000].map((distance, i) => {
    const angle = i * 2.4;
    const direction = new Vector3(
      Math.cos(angle),
      Math.sin(angle),
      Math.sin(angle * 0.7) - 0.6,
    ).normalize();
    return camera
      .clone()
      .addScaledVector(direction, distance)
      .addScalar(0.000137 * (i + 1));
  });
}

const TOKYO = ecef(139.7671, 35.6812, 200);
// Moved to within 250 m of a multiple of 65536 on every axis, still at the
// Earth's radius: objects a few kilometers away cross into other high halves.
const NEAR_STEPS = new Vector3(
  Math.round(TOKYO.x / 65536) * 65536 + 140,
  Math.round(TOKYO.y / 65536) * 65536 - 230,
  Math.round(TOKYO.z / 65536) * 65536 + 90,
);
const SCENES = {
  "200 m above Tokyo Station, the objects in the camera's high halves": {
    camera: TOKYO,
    objects: around(TOKYO),
  },
  "next to the steps of the high halves, the objects across them": {
    camera: NEAR_STEPS,
    objects: around(NEAR_STEPS),
  },
};
const COUNT = 8;

/** A motion that places each object at its position in `objects`. */
function fixedBinding(objects: readonly Vector3[]): MotionBinding {
  const half = (index: 0 | 1) =>
    objects.map(
      (p) =>
        new Vector3(
          rte.split(p.x)[index],
          rte.split(p.y)[index],
          rte.split(p.z)[index],
        ),
    );
  return {
    motionId: "motion",
    shader: {
      vertex: /* glsl */ `
uniform vec3 nvr_testHigh[${COUNT}];
uniform vec3 nvr_testLow[${COUNT}];
bool nvr_motion(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes) {
    positionHigh = nvr_testHigh[object];
    positionLow = nvr_testLow[object];
    axes = mat3(1.0);
    return true;
}`,
      uniforms: {
        nvr_testHigh: { value: half(0) },
        nvr_testLow: { value: half(1) },
      },
      defines: {},
      cacheKey: "fixed",
    },
    objects: Int32Array.from(objects, (_, i) => i),
    object: (index) => ({ id: index, properties: {} }),
  };
}

/**
 * A ShaderMaterial that writes the view-space position `transform` gives the
 * instance's origin, one pixel per instance.
 */
function viewPositionMaterial(transform: string): ShaderMaterial {
  return new ShaderMaterial({
    vertexShader: /* glsl */ `
      varying vec3 vView;
      void main() {
        vView = (${transform} * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        float x = (float(gl_InstanceID) + 0.5) / ${COUNT}.0 * 2.0 - 1.0;
        // Tall and narrow: it covers this pixel's center and no other.
        gl_Position = vec4(vec2(x, 0.0) + position.xy * vec2(1.0 / ${COUNT}.0, 8.0), 0.0, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vView;
      void main() {
        gl_FragColor = vec4(vView, 1.0);
      }`,
    depthTest: false,
    depthWrite: false,
  });
}

/** Meters each object is drawn from where the f64 offset puts it. */
function viewErrors(
  transform: string,
  { camera: at, objects }: { camera: Vector3; objects: Vector3[] },
): number[] {
  const target = createRenderer({});
  if (!target) throw new Error("WebGL2 is unavailable");
  const { renderer, errors } = target;
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    "position",
    new Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0], 3),
  );
  const material = viewPositionMaterial(transform);
  const mesh = new InstancedMesh(geometry, material, COUNT);
  const undo = applyInstanceMotion([mesh], fixedBinding(objects), {
    radius: 1,
  });
  const camera = new PerspectiveCamera();
  camera.position.copy(at);
  camera.up.copy(at).normalize();
  camera.lookAt(objects[4]);
  const output = new WebGLRenderTarget(COUNT, 1, {
    type: FloatType,
    format: RGBAFormat,
    minFilter: NearestFilter,
    magFilter: NearestFilter,
    depthBuffer: false,
  });
  renderer.setRenderTarget(output);
  // Alpha 0 where no instance drew.
  renderer.setClearColor(0x000000, 0);
  renderer.render(new Scene().add(mesh), camera);
  const pixels = new Float32Array(COUNT * 4);
  renderer.readRenderTargetPixels(output, 0, 0, COUNT, 1, pixels);
  renderer.setRenderTarget(null);
  undo();
  output.dispose();
  geometry.dispose();
  material.dispose();
  renderer.dispose();
  expect(errors.join("\n")).toBe("");

  const e = camera.matrixWorldInverse.elements;
  return objects.map((p, i) => {
    // Every instance drew its pixel.
    expect(pixels[i * 4 + 3]).toBe(1);
    const dx = p.x - at.x;
    const dy = p.y - at.y;
    const dz = p.z - at.z;
    return Math.hypot(
      pixels[i * 4] - (e[0] * dx + e[4] * dy + e[8] * dz),
      pixels[i * 4 + 1] - (e[1] * dx + e[5] * dy + e[9] * dz),
      pixels[i * 4 + 2] - (e[2] * dx + e[6] * dy + e[10] * dz),
    );
  });
}

describe.each(Object.entries(SCENES))(
  "a moved vertex shader's modelViewMatrix, %s",
  (name, scene) => {
    it("draws each object within a centimeter of its f64 offset from the camera", () => {
      const errors = viewErrors("modelViewMatrix * instanceMatrix", scene);
      console.info(
        `${name}: modelViewMatrix largest error ${(Math.max(...errors) * 1000).toFixed(2)} mm`,
      );
      for (const error of errors) expect(error).toBeLessThan(0.01);
    });

    it("is told apart from the f32 modelMatrix, which draws some object more than 10 cm off", () => {
      const errors = viewErrors(
        "viewMatrix * modelMatrix * instanceMatrix",
        scene,
      );
      console.info(
        `${name}: viewMatrix * modelMatrix largest error ${Math.max(...errors).toFixed(3)} m`,
      );
      expect(Math.max(...errors)).toBeGreaterThan(0.1);
    });
  },
);

describe("the scenes", () => {
  const highs = (p: Vector3) => [p.x, p.y, p.z].map((v) => rte.split(v)[0]);
  it("keep every object in the camera's high halves around Tokyo", () => {
    const { camera, objects } =
      SCENES[Object.keys(SCENES)[0] as keyof typeof SCENES];
    for (const p of objects) expect(highs(p)).toEqual(highs(camera));
  });

  it("put objects in other high halves than the camera's on every axis next to the steps", () => {
    const { camera, objects } =
      SCENES[Object.keys(SCENES)[1] as keyof typeof SCENES];
    for (const axis of [0, 1, 2]) {
      expect(objects.some((p) => highs(p)[axis] !== highs(camera)[axis])).toBe(
        true,
      );
    }
  });
});

describe("a moved mesh compiles", () => {
  beforeAll(() => overrideMaterialsForMRT());

  describe.each(Object.entries(DEPTH_MODES))("%s depth", (_, mode) => {
    // Created while collecting, so a mode the context cannot draw skips.
    const target = createRenderer(mode);
    if (target) target.renderer.shadowMap.enabled = true;
    afterAll(() => target?.renderer.dispose());

    describe.each(Object.entries(GBUFFER_LAYOUTS))("%s", (_, layout) => {
      describe.each(Object.entries(PATHS))("%s", (_, direct) => {
        describe.each(Object.entries(MODEL))("%s", (_, modelMatrixIsLocal) => {
          it.skipIf(!target).each(Object.keys(MATERIALS))(
            "%s, with its shadow",
            (name) => {
              if (!target) return;
              const { renderer, errors } = target;
              errors.length = 0;
              const material = MATERIALS[name]();
              material.defines = {
                ...material.defines,
                ...computeGBufferDefines(resolveGBufferOptions(layout)),
              };
              const geometry = new BoxGeometry();
              const mesh = new InstancedMesh(geometry, material, 2);
              mesh.castShadow = true;
              const binding = sampledPositionsBinding(direct);
              const undo = applyInstanceMotion([mesh], binding, {
                radius: 1,
                modelMatrixIsLocal,
              });
              const depth = mesh.customDepthMaterial;
              const light = new DirectionalLight();
              light.castShadow = true;
              light.shadow.mapSize.set(16, 16);
              light.position.set(0, 10, 0);
              const camera = new PerspectiveCamera();
              camera.position.set(0, 0, 5);
              // A draw makes three link the programs (the shadow's in its
              // shadow pass) and check their logs.
              renderer.render(
                new Scene().add(mesh, light, light.target),
                camera,
              );
              const programs = [material, depth].map(
                (drawn) => !!drawn && moved(renderer, drawn),
              );
              undo();
              geometry.dispose();
              material.dispose();
              expect(errors.join("\n")).toBe("");
              // Both programs carry the motion: the material's and its shadow's.
              expect(programs).toEqual([true, true]);
            },
          );
        });
      });
    });
  });
});
