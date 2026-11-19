import type {
  TreesMaterial as NavaraTreesMaterial,
  TreesMesh as NavaraTreesMesh,
} from "@navaramap/engine";
import {
  Box3,
  BufferGeometry,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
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

/**
 * Fades each tree out as the trees of its level close up on screen: drawn
 * in full until the ground under it is half its `treeFadeMpp` meters per
 * pixel, gone past it, and dithered (no blending, so it stays in the
 * G-buffer) in between. A tree faded out is moved off screen.
 */
function applyTreeFade(material: Material, viewportHeight: { value: number }) {
  const transform = material.onBeforeCompile.bind(material);
  const programCacheKey = material.customProgramCacheKey.bind(material);
  material.onBeforeCompile = (shader, renderer) => {
    transform(shader, renderer);
    shader.uniforms.nvrTreeViewportHeight = viewportHeight;
    shader.vertexShader = createReplacer(shader.vertexShader)
      .replace(
        "void main() {",
        `in float treeFadeMpp;
uniform float nvrTreeViewportHeight;
out float nvrTreeFade;
void main() {`,
      )
      .replace(
        "#include <project_vertex>",
        `#include <project_vertex>
{
  // Ground meters per CSS pixel at the tree's foot.
  float depth = -(modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).z;
  float mpp = depth * 2.0 / (projectionMatrix[1][1] * nvrTreeViewportHeight);
  nvrTreeFade = 1.0 - smoothstep(0.5 * treeFadeMpp, treeFadeMpp, mpp);
}`,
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
  material.customProgramCacheKey = () => `${programCacheKey()}|nvr-tree-fade`;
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
    const group = new Group();
    const meshes = model.parts.map((part) => {
      const geometry = new TileGeometry(part.geometry);
      geometry.setAttribute(
        "_batchid",
        new InstancedBufferAttribute(Float32Array.from(data.featureIndices), 1),
      );
      geometry.setAttribute(
        "treeFadeMpp",
        new InstancedBufferAttribute(data.fadeOutMpp, 1),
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
    this.bearings = data.bearings;
    this.positions = data.positions;
    this.material = t.material;
    this.position.copy(data.center);
    const viewportHeight = { value: 1 };
    for (const mesh of meshes) {
      applyTreeFade(mesh.material as Material, viewportHeight);
      mesh.onBeforeRender = (renderer) => {
        viewportHeight.value = renderer.domElement.clientHeight || 1;
      };
    }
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
        sum + mesh.instanceMatrix.array.byteLength + mesh.count * 4 * 3,
      0,
    );
  }

  /** Applies a changed event: new positions (terrain) and material. */
  updateTrees(t: NavaraTreesMesh, positions: Float32Array | undefined) {
    this.material = t.material;
    if (positions) this.positions = positions;
    this._update(modelMaterial(t.material), t.active);
    this.placeTrees();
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
