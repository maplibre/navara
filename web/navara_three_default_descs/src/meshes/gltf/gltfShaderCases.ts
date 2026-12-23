import {
  Color,
  createGltfLoader,
  defineMeshShaderCases,
  PickableMultiInstancedMeshWrapper,
  type ViewContext,
} from "@navaramap/three";
import { Group, Mesh, Vector3, type Material, type Object3D } from "three";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";

import { GLTFModelDesc } from "../GLTFModelDesc";
import { InstancedGltfModelMeshDesc } from "../InstancedGltfModelMeshDesc";

import { gltfFixture, type GltfFixtureOptions } from "./gltfFixture";
import {
  createSkinnedInstance,
  createSubMeshes,
  hasSkinnedMesh,
  patchSceneForModelRTE,
  type ModelChildConfig,
  type ShadowOptions,
} from "./instancedModel";
import { createModelRTE, setModelRTEPosition, type ModelRTE } from "./modelRte";
import { setupGltfModel } from "./singleModel";

/** A texture of the fixture's, for any of a material's maps. */
const TEXTURE = { index: 0 };

/**
 * Models whose materials or attributes three draws with different shader
 * code, which the model's own patches have to fit into.
 */
const MODELS = {
  lit: {},
  unlit: { material: { extensions: { KHR_materials_unlit: {} } } },
  // Samples what is behind it from its world position (`worldpos_vertex`).
  transmissive: {
    material: {
      extensions: { KHR_materials_transmission: { transmissionFactor: 1 } },
    },
  },
  "textured, alpha-tested and double-sided": {
    texture: true,
    material: {
      alphaMode: "MASK",
      doubleSided: true,
      normalTexture: TEXTURE,
      occlusionTexture: TEXTURE,
      emissiveTexture: TEXTURE,
      emissiveFactor: [1, 1, 1],
      pbrMetallicRoughness: {
        baseColorTexture: TEXTURE,
        metallicRoughnessTexture: TEXTURE,
      },
    },
  },
  blended: {
    material: {
      alphaMode: "BLEND",
      pbrMetallicRoughness: { baseColorFactor: [0, 1, 0, 0.5] },
    },
  },
  "with vertex colors, without normals": { colors: true, normals: false },
  "of two meshes sharing a material": { twice: true },
  skinned: { skinned: true },
  "with a morph target": { morph: { offset: 1, weight: 0.5 } },
} satisfies Record<string, GltfFixtureOptions>;

type ModelName = keyof typeof MODELS;
const MODEL_NAMES = Object.keys(MODELS) as ModelName[];

/** Loaded before the tests are collected: `build` is synchronous. */
const loader = createGltfLoader();
const scenes = Object.fromEntries(
  await Promise.all(
    MODEL_NAMES.map(async (name) => [
      name,
      (await loader.parseAsync(gltfFixture(MODELS[name]), "")).scene,
    ]),
  ),
) as Record<ModelName, Group>;

/** The scene as a load of its own returns it: a draw changes its materials. */
function load(name: ModelName): Object3D {
  const scene = cloneSkinned(scenes[name]);
  const copies = new Map<Material, Material>();
  scene.traverse((o) => {
    if (!(o instanceof Mesh)) return;
    const source = o.material as Material;
    const copy = copies.get(source) ?? source.clone();
    copies.set(source, copy);
    o.material = copy;
  });
  scene.updateMatrixWorld(true);
  return scene;
}

export type GltfCase = {
  model: ModelName;
  pickable?: boolean;
  /** The model's world position, which its shaders add. */
  position?: Vector3;
  /** The places of an `InstancedGltfModelMeshDesc`'s models. */
  children?: readonly ModelChildConfig[];
} & ShadowOptions;

function modelRTEAt(position = new Vector3()): ModelRTE {
  const rte = createModelRTE();
  setModelRTEPosition(rte, position);
  return rte;
}

/** What `GLTFModelDesc` draws of a loaded model. */
export const gltfModel = defineMeshShaderCases<GltfCase>({
  desc: GLTFModelDesc,
  build: ({ model, position, ...shadows }) => {
    const root = new Group().add(load(model));
    setupGltfModel(root, shadows, modelRTEAt(position));
    return root;
  },
  cases: [
    ...MODEL_NAMES.map((model) => ({
      name: model,
      config: { model },
      passKeys: ["mrt"],
    })),
    {
      name: "pickable",
      config: { model: "lit" },
      passKeys: ["mrt"],
      pickable: true,
    },
  ],
});

const CHILDREN: ModelChildConfig[] = [{}, { position: { x: 1, y: 0, z: 0 } }];

/** What `InstancedGltfModelMeshDesc` draws of a loaded model for `children`. */
export const instancedGltfModels = defineMeshShaderCases<GltfCase>({
  desc: InstancedGltfModelMeshDesc,
  build: ({ model, pickable, position, children = CHILDREN, ...shadows }) => {
    const root = new Group();
    const scene = load(model);
    const rte = modelRTEAt(position);
    patchSceneForModelRTE(scene, rte);
    if (hasSkinnedMesh(scene)) {
      for (const child of children) {
        root.add(createSkinnedInstance(scene, child, shadows, rte));
      }
      return root;
    }
    const meshes = createSubMeshes(
      scene,
      children,
      children.length,
      shadows,
      rte,
    ).map(({ inst }) => inst);
    root.add(...meshes);
    if (pickable) {
      // One batch ID per model, over all its meshes. `drawMeshShaderCase`
      // knows no wrapper for a group of instanced meshes, so it is wrapped
      // here and not by the case's `pickable`.
      const ctx = { genGlobalBatchId: () => 1 } as unknown as ViewContext;
      new PickableMultiInstancedMeshWrapper(root, meshes, children.length, ctx);
    }
    return root;
  },
  cases: [
    ...MODEL_NAMES.map((model) => ({
      name: model,
      config: { model },
      passKeys: ["mrt"],
    })),
    {
      name: "with instance colors",
      config: {
        model: "lit",
        children: [{ color: new Color().setStyle("#ff0000") }],
      },
      passKeys: ["mrt"],
    },
    {
      name: "pickable",
      config: { model: "lit", pickable: true },
      passKeys: ["mrt"],
    },
  ],
});
