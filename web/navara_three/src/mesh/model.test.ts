import type { ModelMaterial as NavaraModelMaterial } from "@navaramap/engine";
import {
  BufferAttribute,
  BufferGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  ShaderLib,
  Texture,
  type WebGLProgramParametersWithUniforms,
} from "three";
import invariant from "tiny-invariant";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  batchBaseIndex,
  featureIdTextureSampling,
  getBatchDataTexture,
  getBatchTextureLayout,
  getBatchTransitionTimeUniform,
  tickBatchTransitions,
  type FeatureIdTextureSource,
} from "../batchTexture";
import { mockRenderer } from "../batchTexture/test-utils";
import { Color } from "../Color";
import { FeatureEvaluator } from "../evaluations";
import type { EventContext, FeatureHandler } from "../event/context";
import { overrideMaterialsForMRT } from "../material/overrideMaterialsForMRT";

import {
  ModelMesh,
  type ModelMaterial,
  type ModelMeshInput,
  type ModelMeshMaterial,
} from "./model";

vi.mock("@navaramap/worker", () => ({}));
vi.mock("@navaramap/engine", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // The real one needs the WASM module.
  Vec3: class {
    constructor(
      public x: number,
      public y: number,
      public z: number,
    ) {}
  },
}));

const BATCH_LENGTH = 2;
const renderer = mockRenderer();

/** A mesh whose two vertices belong to features 0 and 1 (`_BATCHID`). */
const batchedMesh = (material = new MeshStandardMaterial()) => {
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    "position",
    new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0]), 3),
  );
  geometry.setAttribute(
    "_batchid",
    new BufferAttribute(new Float32Array([0, 1]), 1),
  );
  return new Mesh(geometry, material);
};

const createModel = (
  meshes: Mesh[],
  options: {
    material?: {
      color?: number;
      emissiveColor?: number;
      emissiveIntensity?: number;
    };
    featureIdTextures?: ReadonlyMap<Mesh, FeatureIdTextureSource>;
    /** `feature_id_sets` JSON of the engine's model mesh. */
    featureIdSets?: string;
    /** Whether the engine draws the model; drawn by default. */
    active?: boolean;
  } = {},
) => {
  const scene = new Group();
  scene.add(...meshes);
  const ctx = {
    buf: { u32: () => new Uint32Array([10, 11]) },
    uniforms: {},
    viewContext: {
      getRenderer: () => renderer,
      applyShadowMaterial: vi.fn(),
      removeShadowMaterial: vi.fn(),
    },
  } as unknown as EventContext;
  // As the model event builds it: a batch id per feature, one per item.
  const input: ModelMeshInput = {
    material: { ...options.material, show: true } as ModelMeshMaterial,
    batchLength: BATCH_LENGTH,
    batchIds: new Uint32Array([10, 11]),
    dataSize: 1,
    featureIdSets: options.featureIdSets,
    active: options.active ?? true,
  };
  return new ModelMesh(
    ctx,
    { scene, isTiles3d: true, featureIdTextures: options.featureIdTextures },
    input,
  );
};

const handler = {
  readAllBatchedProperties: vi.fn((_, callback) => {
    for (let i = 0; i < BATCH_LENGTH; i++) callback(i, i, {});
  }),
} as unknown as FeatureHandler;

/** The color row of batch `id`, or its start value or timing row. */
const readRow = (material: ModelMaterial, id: number, key: string) => {
  const texture = getBatchDataTexture(material);
  const layout = getBatchTextureLayout(material);
  invariant(texture && layout);
  const row = layout.getVec3Row(key as never);
  invariant(row !== undefined);
  const base = batchBaseIndex(BATCH_LENGTH, 1, id, row);
  return [...(texture.image.data as Float32Array).subarray(base, base + 3)];
};

const red = new Color().setRGB(1, 0, 0);
const white = new Color().setRGB(1, 1, 1);

const featureIdTexture = (): FeatureIdTextureSource => {
  const sampling = featureIdTextureSampling({
    texCoord: 0,
    channels: [0],
    featureCount: BATCH_LENGTH,
  });
  invariant(sampling);
  return { ...sampling, texture: new Texture() };
};

describe("ModelMesh transitions", () => {
  beforeAll(() => {
    overrideMaterialsForMRT();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blends the features of every mesh, each from its own texture", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const meshes = [batchedMesh(), batchedMesh()];
    const model = createModel(meshes);
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, model);
    evaluator.evaluate(() => ({ color: white }));

    evaluator.evaluate(() => ({
      color: red,
      transition: { color: { duration: 300 } },
    }));

    for (const { material } of meshes) {
      expect(readRow(material, 0, "color")).toEqual([1, 0, 0]);
      expect(readRow(material, 0, "colorFrom")).toEqual([1, 1, 1]);
      expect(readRow(material, 0, "colorTiming").slice(0, 2)).toEqual([0, 300]);
      expect(material.userData.defines.USE_BATCH_TRANSITION_COLOR).toBe(true);
    }
  });

  it("enters a feature of each mesh on that mesh's first value, from the layer's color", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const meshes = [batchedMesh(), batchedMesh()];
    const model = createModel(meshes, { material: { color: 0x00ff00 } });
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, model);

    evaluator.evaluate(() => ({
      color: red,
      transition: { color: { duration: 300 } },
    }));

    for (const { material } of meshes) {
      expect(readRow(material, 1, "colorFrom")).toEqual([0, 1, 0]);
      expect(readRow(material, 1, "colorTiming")[1]).toBe(300);
    }
  });

  it("enters the emissive from the layer's emissive", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const material = new MeshStandardMaterial();
    const model = createModel([batchedMesh(material)], {
      material: { emissiveColor: 0x0000ff, emissiveIntensity: 2 },
    });
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, model);

    evaluator.evaluate(() => ({
      emissive: red,
      emissiveIntensity: 4,
      transition: {
        emissive: { duration: 300 },
        emissiveIntensity: { duration: 300 },
      },
    }));

    expect(readRow(material, 0, "emissiveFrom")).toEqual([0, 0, 1]);
    const layout = getBatchTextureLayout(material);
    const slot = layout?.getScalarSlot("emissiveIntensityFrom");
    invariant(slot);
    const texture = getBatchDataTexture(material);
    invariant(texture);
    expect(
      (texture.image.data as Float32Array)[
        batchBaseIndex(BATCH_LENGTH, 1, 0, slot.row) + slot.comp
      ],
    ).toBe(2);
  });

  it("stops tinting with the layer's color once a color transition starts", () => {
    const material = new MeshStandardMaterial({ color: 0xffffff });
    const model = createModel([batchedMesh(material)], {
      material: { color: 0xff0000 },
    });
    expect(material.color.getHex()).toBe(0xff0000);
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, model);

    evaluator.evaluate(() => ({
      color: red,
      transition: { color: { duration: 300 } },
    }));
    model._update(
      { color: 0x00ff00, show: true } as unknown as NavaraModelMaterial,
      true,
    );

    expect(material.color.getHex()).toBe(0xffffff);
  });

  it("tells the layer once while the transitions of several textures run", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const meshes = [batchedMesh(), batchedMesh()];
    const model = createModel(meshes);
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, model);
    const onChange = vi.fn();
    evaluator._onTransitionChange(onChange);
    evaluator.evaluate(() => ({ color: white }));
    evaluator.evaluate(() => ({
      color: red,
      transition: { color: { duration: 300 } },
    }));
    // The second texture runs longer.
    const target = model._transitionTarget(meshes[1]);
    invariant(target);
    target._updateBatchTransition(
      0,
      "color",
      [0, 0, 1],
      {
        from: undefined,
        restart: false,
        enter: [1, 1, 1],
        entering: false,
        hidden: false,
      },
      { start: 0, duration: 600, easing: "linear" },
      0,
    );

    tickBatchTransitions(renderer, 100);
    tickBatchTransitions(renderer, 300);
    expect(onChange.mock.calls).toEqual([[true]]);
    tickBatchTransitions(renderer, 600);
    expect(onChange.mock.calls).toEqual([[true], [false]]);
  });

  it("runs no transition of a model removed while it waits for its delay", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const meshes = [batchedMesh()];
    const model = createModel(meshes);
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, model);
    const onChange = vi.fn();
    evaluator._onTransitionChange(onChange);
    evaluator.evaluate(() => ({ color: white }));
    evaluator.evaluate(() => ({
      color: red,
      transition: { color: { duration: 300, delay: 500 } },
    }));

    // What removing the object does (event/objectRemoved.ts).
    for (const mesh of meshes) mesh.material.dispose();
    model.dispatchEvent({ type: "removedFromWorld" } as never);
    tickBatchTransitions(renderer, 600);

    expect(onChange).not.toHaveBeenCalled();
  });

  it("binds the transition clock in the color and the depth programs", () => {
    const mesh = batchedMesh();
    createModel([mesh]);
    const clock = getBatchTransitionTimeUniform(mesh.material);

    for (const material of [mesh.material, mesh.customDepthMaterial]) {
      invariant(material);
      const shader = {
        vertexShader: ShaderLib.standard.vertexShader,
        fragmentShader: ShaderLib.standard.fragmentShader,
        uniforms: { ...ShaderLib.standard.uniforms },
        defines: {},
      } as WebGLProgramParametersWithUniforms;
      material.onBeforeCompile(shader, renderer);
      expect(shader.uniforms.nvr_transitionTime).toBe(clock);
    }
  });

  it("allocates no transition rows for results without a transition", () => {
    const mesh = batchedMesh();
    const model = createModel([mesh]);
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, model);

    evaluator.evaluate(() => ({ color: red }));

    const layout = getBatchTextureLayout(mesh.material);
    expect(layout?.getVec3Row("colorTiming")).toBeUndefined();
    expect(
      Object.keys(mesh.material.userData.defines).filter((name) =>
        name.startsWith("USE_BATCH_TRANSITION"),
      ),
    ).toEqual([]);
  });

  // A per-feature result applies to the features it was evaluated for, or to
  // none: a mesh that holds several features is never styled or picked as
  // one, including when its features cannot be resolved (featureIdTexture
  // and modelBatchIds tests).
  describe("feature ID textures", () => {
    it("blends the features of a mesh that reads its IDs per texel", () => {
      vi.spyOn(performance, "now").mockReturnValue(0);
      const mesh = batchedMesh();
      mesh.geometry.deleteAttribute("_batchid");
      const model = createModel([mesh], {
        featureIdTextures: new Map([[mesh, featureIdTexture()]]),
      });
      const evaluator = new FeatureEvaluator(handler, "layer", 0n, model);
      evaluator.evaluate(() => ({ color: white, opacity: 1 }));

      evaluator.evaluate(() => ({
        color: red,
        opacity: 0.5,
        transition: { color: { duration: 300 }, opacity: { duration: 300 } },
      }));

      const { material } = mesh;
      expect(readRow(material, 0, "colorFrom")).toEqual([1, 1, 1]);
      expect(readRow(material, 0, "colorTiming")[1]).toBe(300);
      expect(readRow(material, 0, "opacityTiming")[1]).toBe(300);
      expect(material.userData.defines.USE_FEATURE_ID_TEXTURE).toBe(true);
      expect(material.userData.defines.USE_BATCH_TRANSITION_OPACITY).toBe(true);
    });

    it("styles every mesh of one glTF material when its first values blend", () => {
      vi.spyOn(performance, "now").mockReturnValue(0);
      const shared = new MeshStandardMaterial();
      const meshes = [batchedMesh(shared), batchedMesh(shared)];
      for (const mesh of meshes) mesh.geometry.deleteAttribute("_batchid");
      const model = createModel(meshes, {
        featureIdTextures: new Map(meshes.map((m) => [m, featureIdTexture()])),
      });
      const evaluator = new FeatureEvaluator(handler, "layer", 0n, model);

      evaluator.evaluate(() => ({
        color: red,
        opacity: 0.5,
        emissive: red,
        transition: {
          color: { duration: 300 },
          opacity: { duration: 300 },
          emissive: { duration: 300 },
        },
      }));

      for (const { material } of meshes) {
        expect(material.userData.defines).toMatchObject({
          USE_BATCH_COLOR: true,
          USE_BATCH_SHOW_OPACITY: true,
          USE_BATCH_EMISSIVE: true,
        });
      }
    });

    it("counts the meshes of one glTF material as one texture", () => {
      vi.spyOn(performance, "now").mockReturnValue(0);
      const shared = new MeshStandardMaterial();
      const meshes = [batchedMesh(shared), batchedMesh(shared)];
      for (const mesh of meshes) mesh.geometry.deleteAttribute("_batchid");
      const model = createModel(meshes, {
        featureIdTextures: new Map(meshes.map((m) => [m, featureIdTexture()])),
      });
      const evaluator = new FeatureEvaluator(handler, "layer", 0n, model);
      const onChange = vi.fn();
      evaluator._onTransitionChange(onChange);
      evaluator.evaluate(() => ({ color: white }));

      evaluator.evaluate(() => ({
        color: red,
        transition: { color: { duration: 300 } },
      }));
      tickBatchTransitions(renderer, 100);
      tickBatchTransitions(renderer, 300);

      expect(getBatchTransitionTimeUniform(meshes[0].material)).toBe(
        getBatchTransitionTimeUniform(meshes[1].material),
      );
      expect(onChange.mock.calls).toEqual([[true], [false]]);
    });
  });
});

describe("ModelMesh content", () => {
  it("lists the feature ID sets the engine reports", () => {
    const sets = [
      { label: "building", featureCount: 3 },
      { label: "featureId_1", featureCount: 10 },
    ];
    const model = createModel([batchedMesh()], {
      featureIdSets: JSON.stringify(sets),
    });

    expect(model.content?.featureIdSets).toEqual(sets);
    expect(createModel([batchedMesh()]).content?.featureIdSets).toBeUndefined();
  });

  it("is built hidden while the engine keeps it inactive", () => {
    expect(createModel([batchedMesh()], { active: false }).visible).toBe(false);
    expect(createModel([batchedMesh()]).visible).toBe(true);
  });
});
