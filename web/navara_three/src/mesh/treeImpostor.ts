import {
  Box3,
  BufferGeometry,
  type BufferAttribute,
  Color,
  DoubleSide,
  GLSL3,
  LinearMipmapLinearFilter,
  Mesh,
  OrthographicCamera,
  PlaneGeometry,
  RawShaderMaterial,
  Scene,
  Sphere,
  SRGBColorSpace,
  Vector3,
  WebGLRenderTarget,
  type MeshStandardMaterial,
  type Texture,
  type WebGLRenderer,
} from "three";

import type { TreePart } from "./treeCanopyColor";

/**
 * A tree model drawn from the views of the upper hemisphere into two atlases,
 * for drawing a far tree as one quad. The views are the points of a
 * hemi-octahedral grid, `uv = (i, j) / (frames - 1)`, so its outer ring looks
 * along the horizon; `IMPOSTOR_GLSL` picks the point nearest a direction.
 */
export type TreeImpostor = {
  /** Base color, sRGB; alpha is the coverage. */
  albedo: Texture;
  /** Model-space normal as `n * 0.5 + 0.5`; alpha is the coverage. */
  normal: Texture;
  /** The model's bounding sphere, in model space: each view frames it. */
  sphere: Sphere;
  /** Views per side of the grid. */
  frames: number;
  /** Shared quad, `position.xy` its corner in [-1, 1]. */
  quad: BufferGeometry;
  dispose(): void;
};

const FRAMES = 8;
const FRAME_SIZE = 128;

/**
 * Hemi-octahedral mapping of the upper hemisphere (Y up) onto [0, 1]², and the
 * frame of a view: right and up of a camera looking along `-d`. Mirrors the
 * GLSL in `IMPOSTOR_GLSL`.
 */
export function hemiOctDecode(u: number, v: number, out = new Vector3()) {
  const [ax, ay] = [u * 2 - 1, v * 2 - 1];
  const [px, pz] = [(ax + ay) / 2, (ax - ay) / 2];
  return out.set(px, 1 - Math.abs(px) - Math.abs(pz), pz).normalize();
}

export function hemiOctEncode(d: Vector3): [number, number] {
  const sum = Math.abs(d.x) + Math.abs(d.y) + Math.abs(d.z);
  const [px, pz] = [d.x / sum, d.z / sum];
  return [(px + pz) * 0.5 + 0.5, (px - pz) * 0.5 + 0.5];
}

export function viewFrame(d: Vector3) {
  const right = new Vector3(d.z, 0, -d.x).normalize();
  const up = new Vector3().crossVectors(d, right);
  return { right, up };
}

export const IMPOSTOR_GLSL = /* glsl */ `
vec2 nvrHemiOctEncode(vec3 d) {
  vec2 p = d.xz / (abs(d.x) + abs(d.y) + abs(d.z));
  return vec2(p.x + p.y, p.x - p.y) * 0.5 + 0.5;
}
vec3 nvrHemiOctDecode(vec2 uv) {
  vec2 a = uv * 2.0 - 1.0;
  vec2 p = vec2(a.x + a.y, a.x - a.y) * 0.5;
  return normalize(vec3(p.x, 1.0 - abs(p.x) - abs(p.y), p.y));
}
`;

const bakeVertex = /* glsl */ `
precision highp float;
uniform mat4 modelMatrix;
uniform mat4 modelViewMatrix;
uniform mat4 projectionMatrix;
in vec3 position;
in vec3 normal;
out vec3 vNormal;
#ifdef HAS_UV
in vec2 uv;
out vec2 vUv;
#endif
#ifdef HAS_COLOR
in vec4 color;
out vec4 vColor;
#endif
void main() {
  vNormal = mat3(modelMatrix) * normal;
#ifdef HAS_UV
  vUv = uv;
#endif
#ifdef HAS_COLOR
  vColor = color;
#endif
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const bakeFragment = /* glsl */ `
precision highp float;
uniform vec4 uColor;
uniform float uAlphaTest;
uniform bool uNormals;
uniform sampler2D uMap;
in vec3 vNormal;
#ifdef HAS_UV
in vec2 vUv;
#endif
#ifdef HAS_COLOR
in vec4 vColor;
#endif
out vec4 outColor;
void main() {
  vec4 c = uColor;
#if defined(HAS_UV) && defined(HAS_MAP)
  c *= texture(uMap, vUv);
#endif
#ifdef HAS_COLOR
  c *= vColor;
#endif
  if (c.a < uAlphaTest) discard;
  vec3 n = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);
  outColor = uNormals ? vec4(n * 0.5 + 0.5, 1.0) : vec4(c.rgb, 1.0);
}`;

/** The material that draws a part's base color (or normal) unlit. */
function bakeMaterial(part: TreePart): RawShaderMaterial {
  const source = part.material as Partial<MeshStandardMaterial>;
  const attributes = part.geometry.attributes;
  const defines: Record<string, string> = {};
  if (attributes.uv) defines.HAS_UV = "";
  if (source.map) defines.HAS_MAP = "";
  if (source.vertexColors && attributes.color) defines.HAS_COLOR = "";
  const color = source.color;
  return new RawShaderMaterial({
    glslVersion: GLSL3,
    vertexShader: bakeVertex,
    fragmentShader: bakeFragment,
    defines,
    side: source.side ?? DoubleSide,
    uniforms: {
      uColor: {
        value: [
          color?.r ?? 1,
          color?.g ?? 1,
          color?.b ?? 1,
          source.opacity ?? 1,
        ],
      },
      // Coverage, not blending: cut leaf cards where they are see-through.
      uAlphaTest: { value: Math.max(source.alphaTest ?? 0, 0.5) },
      uNormals: { value: false },
      uMap: { value: source.map ?? null },
    },
  });
}

function atlasTarget(srgb: boolean): WebGLRenderTarget {
  const size = FRAMES * FRAME_SIZE;
  const target = new WebGLRenderTarget(size, size, {
    generateMipmaps: true,
    minFilter: LinearMipmapLinearFilter,
    depthBuffer: true,
  });
  if (srgb) target.texture.colorSpace = SRGBColorSpace;
  return target;
}

/**
 * Draws `parts` from `FRAMES²` views into a base color and a normal atlas.
 * Leaves the renderer's target and clear color as they were.
 */
export function bakeTreeImpostor(
  renderer: WebGLRenderer,
  parts: TreePart[],
): TreeImpostor {
  const scene = new Scene();
  const materials = parts.map(bakeMaterial);
  parts.forEach((part, i) => {
    if (!part.geometry.attributes.normal) part.geometry.computeVertexNormals();
    const mesh = new Mesh(part.geometry, materials[i]);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(part.matrix);
    scene.add(mesh);
  });
  scene.updateMatrixWorld(true);
  const sphere = new Sphere();
  {
    const points: Vector3[] = [];
    for (const part of parts) {
      const box = new Box3().setFromBufferAttribute(
        part.geometry.attributes.position as BufferAttribute,
      );
      const corner = new Vector3();
      for (let k = 0; k < 8; k++) {
        corner.set(
          k & 1 ? box.max.x : box.min.x,
          k & 2 ? box.max.y : box.min.y,
          k & 4 ? box.max.z : box.min.z,
        );
        points.push(corner.clone().applyMatrix4(part.matrix));
      }
    }
    sphere.setFromPoints(points);
  }
  const { center, radius } = sphere;
  const camera = new OrthographicCamera(
    -radius,
    radius,
    radius,
    -radius,
    0,
    radius * 4,
  );
  const albedo = atlasTarget(true);
  const normal = atlasTarget(false);

  const previousTarget = renderer.getRenderTarget();
  const previousClear = renderer.getClearColor(new Color());
  const previousAlpha = renderer.getClearAlpha();
  const previousAutoClear = renderer.autoClear;
  renderer.autoClear = false;
  renderer.setClearColor(0x000000, 0);
  const d = new Vector3();
  for (const [target, normals] of [
    [albedo, false],
    [normal, true],
  ] as const) {
    for (const m of materials) m.uniforms.uNormals.value = normals;
    renderer.setRenderTarget(target);
    renderer.clear();
    for (let j = 0; j < FRAMES; j++) {
      for (let i = 0; i < FRAMES; i++) {
        hemiOctDecode(i / (FRAMES - 1), j / (FRAMES - 1), d);
        const { up } = viewFrame(d);
        camera.position.copy(center).addScaledVector(d, radius * 2);
        camera.up.copy(up);
        camera.lookAt(center);
        camera.updateMatrixWorld();
        target.viewport.set(
          i * FRAME_SIZE,
          j * FRAME_SIZE,
          FRAME_SIZE,
          FRAME_SIZE,
        );
        renderer.setRenderTarget(target);
        renderer.render(scene, camera);
      }
    }
    target.viewport.set(0, 0, target.width, target.height);
  }
  renderer.setRenderTarget(previousTarget);
  renderer.setClearColor(previousClear, previousAlpha);
  renderer.autoClear = previousAutoClear;
  for (const m of materials) m.dispose();

  const quad = new PlaneGeometry(2, 2);
  quad.boundingSphere = sphere.clone();
  quad.boundingBox = sphere.getBoundingBox(new Box3());
  return {
    albedo: albedo.texture,
    normal: normal.texture,
    sphere,
    frames: FRAMES,
    quad,
    dispose() {
      albedo.dispose();
      normal.dispose();
      quad.dispose();
    },
  };
}
