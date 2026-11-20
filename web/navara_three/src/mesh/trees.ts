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
  Quaternion,
  Vector3,
  type Material,
} from "three";

import type { Color } from "../Color";
import type { EventContext } from "../event/context";
import { createGltfLoader } from "../loaders";
import { createReplacer } from "../utils";

import { ModelMesh, type ModelMeshMaterial } from "./model";
import { canopyColorOf, type TreePart } from "./treeCanopyColor";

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
};

/** Where a model part sits in its tree: the tree's foot and up axis in the
 * part's own coordinates, and the model's height. */
type PartFrame = {
  foot: { value: Vector3 };
  up: { value: Vector3 };
  modelHeight: { value: number };
};

/**
 * Patches a tree part's material:
 *
 * - Fade: each tree fades out as the trees of its level close up on screen,
 *   drawn in full until the ground under it is half its `treeFadeMpp` meters
 *   per pixel, gone past it, and dithered (no blending, so it stays in the
 *   G-buffer) in between. A tree faded out is moved off screen.
 * - Wind: a tree bends away from the wind, more with height, and sways around
 *   that lean. Only trees at least a few dozen pixels tall move: the sway of
 *   a smaller tree would not show.
 *
 * With `shadowOf`, it patches a shadow depth material instead, which is drawn
 * from the light: the fade is then measured from the main camera, so a tree
 * casts a shadow exactly where and as it is drawn.
 */
function applyTreeShader(
  material: Material,
  tree: TreeUniforms,
  part: PartFrame,
  shadowOf?: FadeCamera,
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
      nvrTreeFoot: part.foot,
      nvrTreeUp: part.up,
      nvrTreeModelHeight: part.modelHeight,
      ...(shadowOf && {
        nvrTreeMainModelView: shadowOf.modelView,
        nvrTreeMainProjection11: shadowOf.projection11,
      }),
    });
    shader.vertexShader = createReplacer(shader.vertexShader)
      .replace(
        "void main() {",
        `in float treeFadeMpp;
uniform float nvrTreeScreenHeight;
uniform float nvrTreeTime;
uniform float nvrTreeWind;
uniform vec3 nvrTreeWindDirection;
uniform vec3 nvrTreeFoot;
uniform vec3 nvrTreeUp;
uniform float nvrTreeModelHeight;
${shadowOf ? "uniform mat4 nvrTreeMainModelView;\nuniform float nvrTreeMainProjection11;" : ""}
out float nvrTreeFade;
void main() {`,
      )
      .replace(
        "#include <project_vertex>",
        `{
  vec3 foot = (instanceMatrix * vec4(nvrTreeFoot, 1.0)).xyz;
  // Ground meters per CSS pixel at the tree's foot.
  float depth = -(${modelView} * vec4(foot, 1.0)).z;
  float mpp = depth * 2.0 / (${projection11} * max(nvrTreeScreenHeight, 1.0));
  nvrTreeFade = 1.0 - smoothstep(0.5 * treeFadeMpp, treeFadeMpp, mpp);
  if (nvrTreeWind > 0.0) {
    // The tree's up axis in the tile's frame, its length the tree's scale.
    vec3 up = mat3(instanceMatrix) * nvrTreeUp;
    float scale2 = dot(up, up);
    float treeHeight = sqrt(scale2) * nvrTreeModelHeight;
    vec3 fromFoot = (instanceMatrix * vec4(transformed, 1.0)).xyz - foot;
    float along = clamp(dot(fromFoot, up) / (scale2 * nvrTreeModelHeight), 0.0, 1.5);
    float pixels = treeHeight / max(mpp, 1e-6);
    float phase = 6.2831853 * fract(sin(dot(foot.xy + foot.z, vec2(12.9898, 78.233))) * 43758.5453);
    float t = nvrTreeTime * 0.001;
    float sway = 0.65 + 0.3 * sin(1.7 * t + phase) + 0.05 * sin(4.3 * t + 2.0 * phase);
    vec3 offset = nvrTreeWindDirection * (nvrTreeWind * treeHeight * along * along * sway *
      smoothstep(16.0, 64.0, pixels));
    transformed += inverse(mat3(instanceMatrix)) * offset;
  }
}
#include <project_vertex>`,
      )
      .replace(
        "#include <logdepthbuf_vertex>",
        `#include <logdepthbuf_vertex>
if (nvrTreeFade <= 0.0) gl_Position = vec4(2.0, 2.0, 0.0, 1.0);`,
      ).source;
    shader.fragmentShader = createReplacer(shader.fragmentShader).replace(
      "void main() {",
      `in float nvrTreeFade;
void main() {
  // Interleaved gradient noise: an even screen-door pattern.
  if (nvrTreeFade < 1.0 &&
      fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) >= nvrTreeFade)
    discard;`,
    ).source;
  };
  material.customProgramCacheKey = () =>
    `${programCacheKey()}|nvr-tree${shadowOf ? "-shadow" : ""}`;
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
      applyTreeShader(mesh.material as Material, this.treeUniforms, part);
      if (mesh.customDepthMaterial) {
        applyTreeShader(
          mesh.customDepthMaterial,
          this.treeUniforms,
          part,
          shadowOf,
        );
      }
      mesh.onBeforeRender = (_renderer, _scene, camera) => {
        mesh.count = this.drawnCount(mesh, camera);
      };
      // `camera` is the main camera: the one the frame is rendered with.
      mesh.onBeforeShadow = (_renderer, object, camera) => {
        shadowOf.modelView.value.multiplyMatrices(
          camera.matrixWorldInverse,
          object.matrixWorld,
        );
        shadowOf.projection11.value = camera.projectionMatrix.elements[5];
        mesh.count = this.drawnCount(mesh, camera);
      };
    });
    this.placeTrees();
  }

  /** The model's vertex arrays are shared by every tile and kept: another
   * view may still need to upload them. */
  protected override _releaseGeometryArrays() {}

  /** Bytes of the instance data on the GPU (the model's own are shared). */
  instanceBytes(): number {
    return this.meshes.reduce(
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
   * mesh's nearest point, the leading run of the falling `fadeOutMpp`.
   */
  private drawnCount(mesh: InstancedMesh, camera: Camera): number {
    const sphere = mesh.boundingSphere;
    const screenHeight = this.treeUniforms.screenHeight.value;
    if (!sphere || !screenHeight) return this.order.length;
    _c.copy(sphere.center)
      .applyMatrix4(mesh.matrixWorld)
      .applyMatrix4(camera.matrixWorldInverse);
    const depth = -_c.z - sphere.radius;
    if (depth <= 0) return this.order.length;
    const mpp =
      (depth * 2) / (camera.projectionMatrix.elements[5] * screenHeight);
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
    }
    for (const mesh of this.meshes) {
      mesh.instanceMatrix.needsUpdate = true;
      // The bounds take in every tree, not the last frame's drawn count.
      mesh.count = this.order.length;
      mesh.computeBoundingSphere();
    }
  }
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
  return new TreesMesh(ctx, model, t, {
    center: new Vector3(tx, ty, tz),
    positions,
    bearings,
    fadeOutMpp,
    featureIndices,
    batchIds: Uint32Array.from(batchIds),
  });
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
