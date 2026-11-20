import type {
  TreesMaterial as NavaraTreesMaterial,
  TreesMesh as NavaraTreesMesh,
} from "@navaramap/engine";
import {
  Box3,
  BufferGeometry,
  type Camera,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix3,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Quaternion,
  Vector2,
  Vector3,
  type Material,
  type WebGLRenderer,
} from "three";

import type { Color } from "../Color";
import type { EventContext } from "../event/context";
import { createGltfLoader } from "../loaders";
import { createReplacer } from "../utils";

import { ModelMesh, type ModelMeshMaterial } from "./model";
import { canopyColorOf, type TreePart } from "./treeCanopyColor";
import {
  bakeTreeImpostor,
  IMPOSTOR_GLSL,
  type TreeImpostor,
} from "./treeImpostor";

/** A tree model, loaded once per URL and shared by every tile. */
type TreeModel = { parts: TreePart[]; height: number };

const treeModels = new Map<string, Promise<TreeModel | undefined>>();

/** The tree model at `url`, loaded on first use. */
function loadTreeModel(url: string): Promise<TreeModel | undefined> {
  let model = treeModels.get(url);
  if (!model) {
    model = createGltfLoader()
      .loadAsync(url)
      .then(({ scene }) => {
        scene.updateMatrixWorld(true);
        const parts: TreePart[] = [];
        scene.traverse((object) => {
          if (!(object instanceof Mesh) || object instanceof InstancedMesh) {
            return;
          }
          const geometry = object.geometry as BufferGeometry;
          // Bounds before tiles share it: they release its CPU arrays.
          geometry.computeBoundingSphere();
          const materials = Array.isArray(object.material)
            ? object.material
            : [object.material];
          parts.push({
            geometry,
            material: materials[0],
            matrix: object.matrixWorld.clone(),
          });
        });
        const height = new Box3().setFromObject(scene).max.y;
        return parts.length > 0 && height > 0 ? { parts, height } : undefined;
      })
      .catch((e: unknown) => {
        console.warn(`Failed to load tree model: ${url}`, e);
        return undefined;
      });
    treeModels.set(url, model);
  }
  return model;
}

/**
 * A tile's geometry of one model part: the model's own vertex attributes,
 * shared by every tile, plus the tile's instance attributes. Disposing it
 * frees only what is the tile's own.
 */
class TileGeometry extends BufferGeometry {
  private readonly shared: BufferGeometry;

  constructor(shared: BufferGeometry) {
    super();
    this.shared = shared;
    for (const [name, attribute] of Object.entries(shared.attributes)) {
      this.setAttribute(name, attribute);
    }
    this.setIndex(shared.index);
    this.boundingSphere = shared.boundingSphere;
  }

  override dispose() {
    for (const name of Object.keys(this.shared.attributes)) {
      this.deleteAttribute(name);
    }
    this.setIndex(null);
    super.dispose();
  }
}

/** A stable number in [0, 1) from a tree's heading. */
const unitOf = (bearing: number) => {
  const x = Math.sin(bearing * 12.9898) * 43758.5453;
  return x - Math.floor(x);
};

/** The camera the fade is measured from, in the shadow pass: the main
 * camera's view of the mesh and its projection's `[1][1]`. */
type FadeCamera = {
  modelView: { value: Matrix4 };
  projection11: { value: number };
};

/** Uniforms of one tile's trees, shared by its parts. */
type TreeUniforms = {
  screenHeight: { value: number | null | undefined };
  /** Milliseconds, the view's clock. */
  time: { value: number | null | undefined };
  /** Sway of a tree top, as a fraction of the tree's height. */
  wind: { value: number };
  /** Where the wind blows to, a unit vector in the tile's frame. */
  windDirection: { value: Vector3 };
  /** Tree heights on screen, in CSS pixels, over which the model hands over
   * to its impostor; at or below `x` only the impostor is drawn. */
  band: { value: Vector2 };
};

/** Where a model part sits in its tree: the tree's foot and up axis in the
 * part's own coordinates, and the model's height. */
type PartFrame = {
  foot: { value: Vector3 };
  up: { value: Vector3 };
  modelHeight: { value: number };
};

/** Pixel heights of the hand-over from model to impostor. */
const IMPOSTOR_BAND = new Vector2(64, 96);
/** A band no tree is in: the model is always drawn. */
const NO_IMPOSTOR_BAND = new Vector2(-2, -1);

/**
 * Patches a tree material, of a model part or (with `impostor`) of the
 * impostor quad:
 *
 * - Fade: each tree fades out as the trees of its level close up on screen,
 *   drawn in full until the ground under it is half its `treeFadeMpp` meters
 *   per pixel, gone past it, and dithered (no blending, so it stays in the
 *   G-buffer) in between. A tree faded out is moved off screen.
 * - Impostor band: below `band.y` pixels tall a tree dithers over from its
 *   model to its impostor, gone from the model at `band.x`. The two keep
 *   complementary ranges of the same noise, so no pixel shows both or neither.
 * - Wind: a model's tree bends away from the wind, more with height, and
 *   sways around that lean, fully from `band.y` pixels tall and not at all
 *   below `band.x`. Impostors stand still.
 * - Impostor: the quad faces the view of the impostor grid nearest the
 *   camera's direction, textured with that view's base color and normal.
 *
 * With `shadowOf`, it patches a shadow depth material instead, which is drawn
 * from the light: the fade and band are then measured from the main camera,
 * so a tree casts a shadow exactly where and as it is drawn, and an impostor
 * faces the light.
 */
function applyTreeShader(
  material: Material,
  tree: TreeUniforms,
  part: PartFrame,
  shadowOf?: FadeCamera,
  impostor?: TreeImpostor,
) {
  const transform = material.onBeforeCompile.bind(material);
  const programCacheKey = material.customProgramCacheKey.bind(material);
  const [modelView, projection11] = shadowOf
    ? ["nvrTreeMainModelView", "nvrTreeMainProjection11"]
    : ["modelViewMatrix", "projectionMatrix[1][1]"];
  material.onBeforeCompile = (shader, renderer) => {
    transform(shader, renderer);
    Object.assign(shader.uniforms, {
      nvrTreeScreenHeight: tree.screenHeight,
      nvrTreeTime: tree.time,
      nvrTreeWind: tree.wind,
      nvrTreeWindDirection: tree.windDirection,
      nvrTreeBand: tree.band,
      nvrTreeFoot: part.foot,
      nvrTreeUp: part.up,
      nvrTreeModelHeight: part.modelHeight,
      ...(shadowOf && {
        nvrTreeMainModelView: shadowOf.modelView,
        nvrTreeMainProjection11: shadowOf.projection11,
      }),
      ...(impostor && {
        nvrImpostorAlbedo: { value: impostor.albedo },
        nvrImpostorNormal: { value: impostor.normal },
        nvrImpostorCenter: { value: impostor.sphere.center },
        nvrImpostorRadius: { value: impostor.sphere.radius },
        nvrImpostorFrames: { value: impostor.frames },
      }),
    });
    let vertex = createReplacer(shader.vertexShader).replace(
      "void main() {",
      `in float treeFadeMpp;
uniform float nvrTreeScreenHeight;
uniform float nvrTreeTime;
uniform float nvrTreeWind;
uniform vec3 nvrTreeWindDirection;
uniform vec2 nvrTreeBand;
uniform vec3 nvrTreeFoot;
uniform vec3 nvrTreeUp;
uniform float nvrTreeModelHeight;
${shadowOf ? "uniform mat4 nvrTreeMainModelView;\nuniform float nvrTreeMainProjection11;" : ""}
${
  impostor
    ? `uniform vec3 nvrImpostorCenter;
uniform float nvrImpostorRadius;
uniform float nvrImpostorFrames;
out vec2 nvrImpostorUv;
out vec3 nvrImpostorX;
out vec3 nvrImpostorY;
out vec3 nvrImpostorZ;
${IMPOSTOR_GLSL}`
    : ""
}
/** The range of the dither noise this fragment keeps. */
out vec2 nvrTreeKeep;
void main() {`,
    );
    if (impostor) {
      vertex = vertex
        .replace(
          "#include <beginnormal_vertex>",
          `#include <beginnormal_vertex>
// The camera's direction in the tree's space, from the current camera: the
// light's in the shadow pass, so the shadow is the view the light sees.
vec3 nvrViewDirection = projectionMatrix[3][3] == 1.0
  ? transpose(mat3(modelViewMatrix)) * vec3(0.0, 0.0, 1.0)
  : -transpose(mat3(modelViewMatrix)) * modelViewMatrix[3].xyz -
    (instanceMatrix * vec4(nvrImpostorCenter, 1.0)).xyz;
nvrViewDirection = normalize(inverse(mat3(instanceMatrix)) * nvrViewDirection);
nvrViewDirection = normalize(vec3(nvrViewDirection.x, max(nvrViewDirection.y, 1e-3), nvrViewDirection.z));
// The view nearest the direction: a point of the grid of views.
vec2 nvrCell = clamp(round(nvrHemiOctEncode(nvrViewDirection) * (nvrImpostorFrames - 1.0)), 0.0, nvrImpostorFrames - 1.0);
vec3 nvrFrameZ = nvrHemiOctDecode(nvrCell / (nvrImpostorFrames - 1.0));
vec3 nvrFrameX = normalize(vec3(nvrFrameZ.z, 0.0, -nvrFrameZ.x));
vec3 nvrFrameY = cross(nvrFrameZ, nvrFrameX);
objectNormal = nvrFrameZ;
{
  mat3 toView = normalMatrix * mat3(instanceMatrix);
  nvrImpostorX = normalize(toView * vec3(1.0, 0.0, 0.0));
  nvrImpostorY = normalize(toView * vec3(0.0, 1.0, 0.0));
  nvrImpostorZ = normalize(toView * vec3(0.0, 0.0, 1.0));
}`,
        )
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
transformed = nvrImpostorCenter + nvrImpostorRadius * (position.x * nvrFrameX + position.y * nvrFrameY);
nvrImpostorUv = (nvrCell + position.xy * 0.5 + 0.5) / nvrImpostorFrames;`,
        );
    }
    shader.vertexShader = vertex
      .replace(
        "#include <project_vertex>",
        `{
  vec3 foot = (instanceMatrix * vec4(nvrTreeFoot, 1.0)).xyz;
  // Ground meters per CSS pixel at the tree's foot.
  float depth = -(${modelView} * vec4(foot, 1.0)).z;
  float mpp = depth * 2.0 / (${projection11} * max(nvrTreeScreenHeight, 1.0));
  float fade = 1.0 - smoothstep(0.5 * treeFadeMpp, treeFadeMpp, mpp);
  // The tree's up axis in the tile's frame, its length the tree's scale.
  vec3 up = mat3(instanceMatrix) * nvrTreeUp;
  float scale2 = dot(up, up);
  float treeHeight = sqrt(scale2) * nvrTreeModelHeight;
  float pixels = treeHeight / max(mpp, 1e-6);
  // The model's share; the impostor draws the rest.
  float model = smoothstep(nvrTreeBand.x, nvrTreeBand.y, pixels);
  nvrTreeKeep = ${impostor ? "vec2(fade * model, fade)" : "vec2(0.0, fade * model)"};
${
  impostor
    ? ""
    : `  if (nvrTreeWind > 0.0) {
    vec3 fromFoot = (instanceMatrix * vec4(transformed, 1.0)).xyz - foot;
    float along = clamp(dot(fromFoot, up) / (scale2 * nvrTreeModelHeight), 0.0, 1.5);
    float phase = 6.2831853 * fract(sin(dot(foot.xy + foot.z, vec2(12.9898, 78.233))) * 43758.5453);
    float t = nvrTreeTime * 0.001;
    float sway = 0.65 + 0.3 * sin(1.7 * t + phase) + 0.05 * sin(4.3 * t + 2.0 * phase);
    vec3 offset = nvrTreeWindDirection * (nvrTreeWind * treeHeight * along * along * sway *
      smoothstep(${IMPOSTOR_BAND.x.toFixed(1)}, ${IMPOSTOR_BAND.y.toFixed(1)}, pixels));
    transformed += inverse(mat3(instanceMatrix)) * offset;
  }`
}
}
#include <project_vertex>`,
      )
      .replace(
        "#include <logdepthbuf_vertex>",
        `#include <logdepthbuf_vertex>
if (nvrTreeKeep.y <= nvrTreeKeep.x) gl_Position = vec4(2.0, 2.0, 0.0, 1.0);`,
      ).source;

    let fragment = createReplacer(shader.fragmentShader).replace(
      "void main() {",
      `in vec2 nvrTreeKeep;
${
  impostor
    ? `uniform sampler2D nvrImpostorAlbedo;
uniform sampler2D nvrImpostorNormal;
in vec2 nvrImpostorUv;
in vec3 nvrImpostorX;
in vec3 nvrImpostorY;
in vec3 nvrImpostorZ;`
    : ""
}
void main() {
  if (nvrTreeKeep.x > 0.0 || nvrTreeKeep.y < 1.0) {
    // Interleaved gradient noise: an even screen-door pattern.
    float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if (noise < nvrTreeKeep.x || noise >= nvrTreeKeep.y) discard;
  }
${
  impostor
    ? `  // Linear filtering mixes in the empty texels' zeros: divide by coverage.
  vec4 nvrImpostorBase = texture(nvrImpostorAlbedo, nvrImpostorUv);
  if (nvrImpostorBase.a < 0.5) discard;`
    : ""
}`,
    );
    if (impostor && !shadowOf) {
      fragment = fragment
        .replace(
          "#include <color_fragment>",
          `#include <color_fragment>
diffuseColor.rgb *= nvrImpostorBase.rgb / nvrImpostorBase.a;`,
        )
        .replace(
          "#include <normal_fragment_maps>",
          `#include <normal_fragment_maps>
{
  vec4 encoded = texture(nvrImpostorNormal, nvrImpostorUv);
  vec3 n = encoded.rgb / max(encoded.a, 1e-3) * 2.0 - 1.0;
  normal = normalize(n.x * nvrImpostorX + n.y * nvrImpostorY + n.z * nvrImpostorZ);
}`,
        );
    }
    shader.fragmentShader = fragment.source;
  };
  material.customProgramCacheKey = () =>
    `${programCacheKey()}|nvr-tree${impostor ? "-impostor" : ""}${shadowOf ? "-shadow" : ""}`;
}

const WGS84_A2 = 6378137 ** 2;
const WGS84_B2 = 6356752.314245 ** 2;
const Z_AXIS = new Vector3(0, 0, 1);

const _p = new Vector3();
const _up = new Vector3();
const _east = new Vector3();
const _north = new Vector3();
const _frame = new Matrix4();
const _yaw = new Quaternion();
const _tree = new Matrix4();
const _scale = new Vector3();
const _m = new Matrix4();
const _c = new Vector3();

/** `array` reordered by `order`, `stride` values per item. */
function permute<T extends Float32Array | Uint32Array>(
  array: T,
  order: Uint32Array,
  stride: number,
): T {
  const out = new (array.constructor as new (length: number) => T)(
    array.length,
  );
  order.forEach((from, to) => {
    for (let k = 0; k < stride; k++)
      out[to * stride + k] = array[from * stride + k];
  });
  return out;
}

function modelMaterial(m: NavaraTreesMaterial): ModelMeshMaterial {
  return {
    show: m.show,
    color: m.color,
    castShadow: m.castShadow,
    receiveShadow: m.receiveShadow,
    lit: m.lit,
  } as ModelMeshMaterial;
}

/** The impostor quad instanced `count` times, lit like the model's largest
 * part. */
function createImpostorMesh(
  impostor: TreeImpostor,
  model: TreeModel,
  count: number,
): InstancedMesh {
  const largest = model.parts.reduce((a, b) =>
    (b.geometry.boundingSphere?.radius ?? 0) >
    (a.geometry.boundingSphere?.radius ?? 0)
      ? b
      : a,
  ).material as Partial<MeshStandardMaterial>;
  const material = new MeshStandardMaterial({
    roughness: largest.roughness ?? 1,
    metalness: largest.metalness ?? 0,
  });
  return new InstancedMesh(new TileGeometry(impostor.quad), material, count);
}

/**
 * A tile's trees: the tree model's parts instanced once per tree, each tree
 * upright on the ellipsoid normal at its position, turned to its heading and
 * scaled to its height. The object sits at the tile's RTC center.
 */
export class TreesMesh extends ModelMesh {
  private readonly meshes: InstancedMesh[];
  private readonly model: TreeModel;
  private bearings: Float32Array;
  private positions: Float32Array;
  private material: NavaraTreesMaterial;
  private readonly treeUniforms: TreeUniforms;
  /** Tree `i` here is tree `order[i]` of the engine's buffers. */
  private readonly order: Uint32Array;
  /** Per tree, falling: ground meters per pixel past which it is gone. */
  private readonly fadeOutMpp: Float32Array;
  /** One quad per tree, drawn for the trees too small on screen for the
   * model; absent when the model has no impostor. */
  private readonly impostor: InstancedMesh | undefined;

  constructor(
    ctx: EventContext,
    model: TreeModel,
    t: NavaraTreesMesh,
    data: {
      /** The tile's RTC center, which `positions` are relative to. */
      center: Vector3;
      positions: Float32Array;
      bearings: Float32Array;
      /** Per tree: ground meters per pixel past which it is not drawn. */
      fadeOutMpp: Float32Array;
      featureIndices: Uint32Array;
      batchIds: Uint32Array;
    },
    impostor: TreeImpostor | undefined,
  ) {
    const count = data.featureIndices.length;
    // Trees that fade out last first, so a tile whose nearest point is far
    // draws only a prefix of them.
    const order = Uint32Array.from({ length: count }, (_, i) => i).sort(
      (a, b) => data.fadeOutMpp[b] - data.fadeOutMpp[a],
    );
    const fadeOutMpp = permute(data.fadeOutMpp, order, 1);
    const featureIndices = permute(data.featureIndices, order, 1);
    const group = new Group();
    const meshes = model.parts.map((part) => {
      const geometry = new TileGeometry(part.geometry);
      geometry.setAttribute(
        "_batchid",
        new InstancedBufferAttribute(Float32Array.from(featureIndices), 1),
      );
      geometry.setAttribute(
        "treeFadeMpp",
        new InstancedBufferAttribute(fadeOutMpp, 1),
      );
      const mesh = new InstancedMesh(geometry, part.material.clone(), count);
      group.add(mesh);
      return mesh;
    });
    const impostorMesh = impostor && createImpostorMesh(impostor, model, count);
    if (impostorMesh) {
      const geometry = impostorMesh.geometry;
      geometry.setAttribute(
        "_batchid",
        new InstancedBufferAttribute(Float32Array.from(featureIndices), 1),
      );
      geometry.setAttribute(
        "treeFadeMpp",
        new InstancedBufferAttribute(fadeOutMpp.slice(), 1),
      );
      group.add(impostorMesh);
    }
    const perFeature = new Uint32Array(
      data.featureIndices.reduce((max, i) => Math.max(max, i + 1), 0),
    );
    data.featureIndices.forEach((feature, i) => {
      perFeature[feature] = data.batchIds[i];
    });
    super(
      ctx,
      { scene: group },
      {
        material: modelMaterial(t.material),
        batchLength: perFeature.length,
        batchIds: perFeature,
      },
    );
    this.meshes = meshes;
    this.impostor = impostorMesh;
    this.model = model;
    this.order = order;
    this.fadeOutMpp = fadeOutMpp;
    this.bearings = permute(data.bearings, order, 1);
    this.positions = permute(data.positions, order, 3);
    this.material = t.material;
    this.position.copy(data.center);
    const shadowOf: FadeCamera = {
      modelView: { value: new Matrix4() },
      projection11: { value: 1 },
    };
    this.treeUniforms = {
      screenHeight: ctx.uniforms.screenHeightPx,
      time: ctx.uniforms.time,
      wind: { value: t.material.wind ?? 0 },
      // Toward the east of the tile's center.
      windDirection: {
        value: new Vector3().crossVectors(Z_AXIS, data.center).normalize(),
      },
      band: { value: impostorMesh ? IMPOSTOR_BAND : NO_IMPOSTOR_BAND },
    };
    meshes.forEach((mesh, k) => {
      const toPart = model.parts[k].matrix.clone().invert();
      const part: PartFrame = {
        foot: { value: new Vector3().applyMatrix4(toPart) },
        up: {
          value: new Vector3(0, 1, 0).applyMatrix3(
            new Matrix3().setFromMatrix4(toPart),
          ),
        },
        modelHeight: { value: model.height },
      };
      this.patch(mesh, part, shadowOf);
    });
    if (impostorMesh && impostor) {
      const tree: PartFrame = {
        foot: { value: new Vector3() },
        up: { value: new Vector3(0, 1, 0) },
        modelHeight: { value: model.height },
      };
      this.patch(impostorMesh, tree, shadowOf, impostor);
    }
    this.placeTrees();
  }

  /** Patches `mesh`'s materials and counts the trees it draws per pass. */
  private patch(
    mesh: InstancedMesh,
    part: PartFrame,
    shadowOf: FadeCamera,
    impostor?: TreeImpostor,
  ) {
    const role = impostor ? "impostor" : "model";
    applyTreeShader(
      mesh.material as Material,
      this.treeUniforms,
      part,
      undefined,
      impostor,
    );
    if (mesh.customDepthMaterial) {
      applyTreeShader(
        mesh.customDepthMaterial,
        this.treeUniforms,
        part,
        shadowOf,
        impostor,
      );
    }
    mesh.onBeforeRender = (_renderer, _scene, camera) => {
      mesh.count = this.drawnCount(mesh, camera, role);
    };
    // `camera` is the main camera: the one the frame is rendered with.
    mesh.onBeforeShadow = (_renderer, object, camera) => {
      shadowOf.modelView.value.multiplyMatrices(
        camera.matrixWorldInverse,
        object.matrixWorld,
      );
      shadowOf.projection11.value = camera.projectionMatrix.elements[5];
      mesh.count = this.drawnCount(mesh, camera, role);
    };
  }

  private get allMeshes(): InstancedMesh[] {
    return this.impostor ? [...this.meshes, this.impostor] : this.meshes;
  }

  /** The model's vertex arrays are shared by every tile and kept: another
   * view may still need to upload them. */
  protected override _releaseGeometryArrays() {}

  /** Bytes of the instance data on the GPU (the model's own are shared). */
  instanceBytes(): number {
    return this.allMeshes.reduce(
      (sum, mesh) =>
        // Per tree, beside its matrix: `_batchid`, `batchId`, `treeFadeMpp`.
        sum + mesh.instanceMatrix.array.byteLength + this.order.length * 4 * 3,
      0,
    );
  }

  /** Applies a changed event: new positions (terrain) and material. */
  updateTrees(t: NavaraTreesMesh, positions: Float32Array | undefined) {
    this.material = t.material;
    this.treeUniforms.wind.value = t.material.wind ?? 0;
    if (positions) this.positions = permute(positions, this.order, 3);
    this._update(modelMaterial(t.material), t.active);
    this.placeTrees();
  }

  /**
   * How many trees `camera` may see of `mesh`: those not yet faded out at the
   * mesh's nearest point, the leading run of the falling `fadeOutMpp`. None
   * when every tree of the tile is in the other's part of the impostor band:
   * too small on screen for the model, or too large for the impostor.
   */
  private drawnCount(
    mesh: InstancedMesh,
    camera: Camera,
    role: "model" | "impostor",
  ): number {
    const sphere = mesh.boundingSphere;
    const screenHeight = this.treeUniforms.screenHeight.value;
    const all = this.order.length;
    if (!sphere || !screenHeight) return all;
    _c.copy(sphere.center)
      .applyMatrix4(mesh.matrixWorld)
      .applyMatrix4(camera.matrixWorldInverse);
    const [near, far] = [-_c.z - sphere.radius, -_c.z + sphere.radius];
    // Ground meters per CSS pixel at `depth`.
    const mppAt = (depth: number) =>
      (depth * 2) / (camera.projectionMatrix.elements[5] * screenHeight);
    const band = this.treeUniforms.band.value;
    const { size = 12, sizeVariation = 0.3 } = this.material;
    if (role === "model" && near > 0) {
      const tallest = size * (1 + sizeVariation);
      if (tallest / mppAt(near) <= band.x) return 0;
    }
    if (role === "impostor") {
      if (far <= 0) return 0;
      const shortest = size * (1 - sizeVariation);
      if (shortest / mppAt(far) >= band.y) return 0;
    }
    if (near <= 0) return all;
    const mpp = mppAt(near);
    // First tree gone at `mpp`: `fadeOutMpp` falls, so binary search.
    let [lo, hi] = [0, this.fadeOutMpp.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.fadeOutMpp[mid] > mpp) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private placeTrees() {
    const { size = 12, sizeVariation = 0.3, height = 0 } = this.material;
    const center = this.position;
    for (let i = 0; i < this.bearings.length; i++) {
      _p.fromArray(this.positions, i * 3);
      // Up: the ellipsoid normal at the tree's absolute position.
      _up
        .set(
          (_p.x + center.x) / WGS84_A2,
          (_p.y + center.y) / WGS84_A2,
          (_p.z + center.z) / WGS84_B2,
        )
        .normalize();
      _east.crossVectors(Z_AXIS, _up).normalize();
      _north.crossVectors(_up, _east);
      // glTF is Y up: +X east, +Y up, +Z south.
      _frame.makeBasis(_east, _up, _north.negate());
      _frame.setPosition(_p.addScaledVector(_up, height));
      const bearing = this.bearings[i];
      _yaw.setFromAxisAngle(_up.set(0, 1, 0), (-bearing * Math.PI) / 180);
      const treeHeight = size * (1 + sizeVariation * (2 * unitOf(bearing) - 1));
      _scale.setScalar(treeHeight / this.model.height);
      _tree.compose(_p.set(0, 0, 0), _yaw, _scale).premultiply(_frame);
      this.meshes.forEach((mesh, k) => {
        mesh.setMatrixAt(
          i,
          _m.multiplyMatrices(_tree, this.model.parts[k].matrix),
        );
      });
      this.impostor?.setMatrixAt(i, _tree);
    }
    for (const mesh of this.allMeshes) {
      mesh.instanceMatrix.needsUpdate = true;
      // The bounds take in every tree, not the last frame's drawn count.
      mesh.count = this.order.length;
      mesh.computeBoundingSphere();
    }
  }
}

/** Impostors per renderer (a texture belongs to one GL context) and model,
 * `null` when baking failed. Kept for the page's life, like the models. */
const impostors = new WeakMap<
  WebGLRenderer,
  Map<TreeModel, TreeImpostor | null>
>();

/** The model's impostor, baked on first use. */
function impostorOf(
  model: TreeModel,
  renderer: WebGLRenderer,
): TreeImpostor | undefined {
  let byModel = impostors.get(renderer);
  if (!byModel) impostors.set(renderer, (byModel = new Map()));
  if (!byModel.has(model)) {
    try {
      byModel.set(model, bakeTreeImpostor(renderer, model.parts));
    } catch (e: unknown) {
      console.warn(
        "Failed to bake the tree impostor: far trees draw the model",
        e,
      );
      byModel.set(model, null);
    }
  }
  return byModel.get(model) ?? undefined;
}

/** Builds a tile's trees from the engine's event, or nothing when the
 * model cannot be loaded. Takes the event's point buffers. */
export async function createTreesMesh(
  ctx: EventContext,
  t: NavaraTreesMesh,
): Promise<TreesMesh | undefined> {
  const { buf } = ctx;
  const g = t.geometry;
  // Taken now, while the handles are live; the model loads asynchronously.
  const positions = g.position ? buf.removeF32(g.position.data) : undefined;
  const batchIds = buf.removeF32(g.batch_ids.data);
  const bearings = g.bearings ? buf.removeF32(g.bearings.data) : undefined;
  // `[min, max]` ground meters per pixel per tree; a tree always drawn has an
  // infinite `max`, which the shader takes as the largest float.
  const bands = g.scale_bands ? buf.removeF32(g.scale_bands.data) : undefined;
  const featureIndices = buf.u32(g.batch_index.data)?.slice();
  const url = t.material.url;
  if (!url || !positions || !batchIds || !bearings || !bands || !featureIndices)
    return;
  const fadeOutMpp = Float32Array.from(
    { length: featureIndices.length },
    (_, i) => Math.min(bands[i * 2 + 1], 3.4e38),
  );
  const model = await loadTreeModel(url);
  if (!model) return;
  const { tx, ty, tz } = t.transform;
  return new TreesMesh(
    ctx,
    model,
    t,
    {
      center: new Vector3(tx, ty, tz),
      positions,
      bearings,
      fadeOutMpp,
      featureIndices,
      batchIds: Uint32Array.from(batchIds),
    },
    impostorOf(model, ctx.viewContext.getRenderer()),
  );
}

/**
 * The color of a tree model seen from above, to paint the forest it stands
 * in with a draped canopy polygon under the trees, which carries the forest
 * where few trees are drawn. It is the average base color of the model's
 * upward-facing surfaces, weighted by the area they show from above (texture
 * and vertex colors averaged in) and darkened by the cosine of their tilt, so
 * trunk sides and the undersides of crowns count for nothing. It matches the
 * trees' hue, not their lighting: crowns seen from the side render darker
 * than flat ground under most lights. `undefined` when the model cannot be
 * loaded or shows nothing from above.
 */
export async function treeCanopyColor(url: string): Promise<Color | undefined> {
  const model = await loadTreeModel(url);
  return model && canopyColorOf(model);
}
