import type { PointMesh as NavaraPointMesh } from "@navaramap/engine";
import type { ShaderMaterial, WebGLProgramParametersWithUniforms } from "three";
import invariant from "tiny-invariant";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  batchBaseIndex,
  getBatchDataTexture,
  getBatchTextureLayout,
  getBatchTransitionTimeUniform,
  readBatchScalar,
  readBatchShowOpacity,
  tickBatchTransitions,
} from "../../batchTexture";
import { mockRenderer } from "../../batchTexture/test-utils";
import { Color } from "../../Color";
import { FeatureEvaluator } from "../../evaluations";
import type { EventContext, FeatureHandler } from "../../event/context";
import { GEOMETRY_TYPES } from "../constants";

import { InstancedSpriteMesh } from "./instancedSprite";

vi.mock("@navaramap/worker", () => ({}));

const BATCH_LENGTH = 2;
const renderer = mockRenderer();

/** A two-feature point mesh event, as the engine hands it over. */
const pointMeshEvent = (material: Record<string, unknown> = {}) =>
  ({
    material: {
      size: 10,
      color: 0xffffff,
      opacity: 1,
      show: true,
      ...material,
    },
    transform: { tx: 0, ty: 0, tz: 0 },
    batch_length: BATCH_LENGTH,
    geometry: {
      batch_ids: { data: new Float32Array([0, 1]), size: 1 },
      position: { data: new Float32Array([0, 0, 0, 10, 0, 0]), size: 3 },
    },
  }) as unknown as NavaraPointMesh;

const createSprite = async (material: Record<string, unknown> = {}) => {
  const ctx = {
    buf: { removeF32: (d: Float32Array) => d },
    viewContext: { getRenderer: () => renderer },
    uniforms: { horizonMinHeight: { value: 0 } },
  } as unknown as EventContext;
  const mesh = new InstancedSpriteMesh({
    ctx,
    geometryType: GEOMETRY_TYPES.Point,
  });
  await mesh._init(pointMeshEvent(material));
  return mesh;
};

const handler = {
  readAllBatchedProperties: vi.fn((_, callback) => {
    for (let i = 0; i < BATCH_LENGTH; i++) callback(i, i, {});
  }),
} as unknown as FeatureHandler;

/** The vec3 row `key` of batch `id`. */
const readRow = (material: ShaderMaterial, id: number, key: string) => {
  const texture = getBatchDataTexture(material);
  const layout = getBatchTextureLayout(material);
  invariant(texture && layout);
  const row = layout.getVec3Row(key as never);
  invariant(row !== undefined, key);
  const base = batchBaseIndex(BATCH_LENGTH, 1, id, row);
  return [...(texture.image.data as Float32Array).subarray(base, base + 3)];
};

const red = new Color().setRGB(1, 0, 0);

// user: transition-blends-or-applies-at-once
describe("InstancedSpriteMesh transitions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Ends the transitions a test leaves running, so that the next test's
  // ticks run only its own.
  afterEach(() => {
    tickBatchTransitions(renderer, Infinity);
  });

  it("blends color, opacity and emissive from the material's values", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const mesh = await createSprite({
      color: 0x00ff00,
      opacity: 0.5,
      emissiveColor: 0x0000ff,
      emissiveIntensity: 2,
    });
    const material = mesh.material as ShaderMaterial;
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);

    evaluator.evaluate(() => ({
      color: red,
      opacity: 1,
      emissive: red,
      emissiveIntensity: 3,
      transition: {
        color: { duration: 300 },
        opacity: { duration: 300 },
        emissive: { duration: 300 },
        emissiveIntensity: { duration: 300 },
      },
    }));

    expect(readRow(material, 0, "colorFrom")).toEqual([0, 1, 0]);
    expect(readRow(material, 0, "colorTiming")[1]).toBe(300);
    expect(readRow(material, 0, "opacityTiming")[1]).toBe(300);
    expect(readRow(material, 0, "emissiveFrom")).toEqual([0, 0, 1]);
    expect(readRow(material, 0, "emissiveIntensityTiming")[1]).toBe(300);
    expect(material.userData.defines.USE_BATCH_TRANSITION_COLOR).toBe(true);
  });

  it("starts the emissive of an evaluated feature without one from the material's", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const mesh = await createSprite({
      emissiveColor: 0x0000ff,
      emissiveIntensity: 2,
    });
    const material = mesh.material as ShaderMaterial;
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    // Feature 1's emissive turns the per-feature emissive on for the mesh.
    evaluator.evaluate(({ batchId }) =>
      batchId === 1 ? { emissive: red } : { color: red },
    );

    evaluator.evaluate(({ batchId }) =>
      batchId === 0
        ? {
            emissive: red,
            emissiveIntensity: 3,
            transition: {
              emissive: { duration: 300 },
              emissiveIntensity: { duration: 300 },
            },
          }
        : {},
    );

    expect(readRow(material, 0, "emissiveFrom")).toEqual([0, 0, 1]);
    const slot = getBatchTextureLayout(material)?.getScalarSlot(
      "emissiveIntensityFrom",
    );
    invariant(slot);
    const data = getBatchDataTexture(material)?.image.data as Float32Array;
    expect(data[batchBaseIndex(BATCH_LENGTH, 1, 0, slot.row) + slot.comp]).toBe(
      2,
    );
  });

  it("starts an emissive color alone from the material's color times its intensity", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const mesh = await createSprite({
      emissiveColor: 0x0000ff,
      emissiveIntensity: 2,
    });
    const material = mesh.material as ShaderMaterial;
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(({ batchId }) =>
      batchId === 1 ? { emissive: red } : { color: red },
    );

    evaluator.evaluate(({ batchId }) =>
      batchId === 0
        ? { emissive: red, transition: { emissive: { duration: 300 } } }
        : {},
    );

    // Folded with the intensity of 1 it now has, the blend starts from the
    // material's blue × 2.
    expect(readRow(material, 0, "emissiveFrom")).toEqual([0, 0, 2]);
    expect(readBatchScalar(material, 0, "emissiveIntensity")).toBe(1);
  });

  it("starts an evaluated feature without an emissive from the material's, not `enter`", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const mesh = await createSprite({
      emissiveColor: 0x0000ff,
      emissiveIntensity: 2,
    });
    const material = mesh.material as ShaderMaterial;
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(({ batchId }) =>
      batchId === 1 ? { emissive: red } : { color: red },
    );

    evaluator.evaluate(({ batchId }) =>
      batchId === 0
        ? {
            emissive: red,
            emissiveIntensity: 3,
            transition: {
              emissive: {
                duration: 300,
                enter: new Color().setRGB(0, 1, 0),
              },
              emissiveIntensity: { duration: 300, enter: 0 },
            },
          }
        : {},
    );

    expect(readRow(material, 0, "emissiveFrom")).toEqual([0, 0, 1]);
    const slot = getBatchTextureLayout(material)?.getScalarSlot(
      "emissiveIntensityFrom",
    );
    invariant(slot);
    const data = getBatchDataTexture(material)?.image.data as Float32Array;
    expect(data[batchBaseIndex(BATCH_LENGTH, 1, 0, slot.row) + slot.comp]).toBe(
      2,
    );
  });

  it("binds the transition clock in the sprite program", async () => {
    const mesh = await createSprite();
    const material = mesh.material as ShaderMaterial;
    const shader = {
      vertexShader: material.vertexShader,
      fragmentShader: material.fragmentShader,
      uniforms: {},
      defines: {},
    } as unknown as WebGLProgramParametersWithUniforms;

    material.onBeforeCompile(shader, renderer);

    expect(shader.uniforms.nvr_transitionTime).toBe(
      getBatchTransitionTimeUniform(material),
    );
  });

  it("applies show, height and size at once, as declutter reads them", async () => {
    const mesh = await createSprite();
    const material = mesh.material as ShaderMaterial;
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({ height: 1 }));

    evaluator.evaluate(() => ({
      show: false,
      height: 5,
      size: 20,
      transition: {
        show: { duration: 300 },
        height: { duration: 300 },
        size: { duration: 300 },
      } as never,
    }));

    expect(readBatchShowOpacity(material, 0)?.show).toBe(0);
    expect(readBatchScalar(material, 0, "height")).toBe(5);
    expect(readBatchScalar(material, 0, "size")).toBe(20);
    const layout = getBatchTextureLayout(material);
    expect(layout?.getVec3Row("showTiming")).toBeUndefined();
    expect(layout?.getVec3Row("heightTiming")).toBeUndefined();
  });

  it("enters from the material color the layer has now", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const mesh = await createSprite({ color: 0xff0000 });
    const material = mesh.material as ShaderMaterial;
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({ color: new Color().setRGB(1, 1, 1) }));
    await mesh._update(pointMeshEvent({ color: 0x0000ff }));
    evaluator.evaluate(() => ({ show: false }));

    evaluator.evaluate(() => ({
      show: true,
      color: red,
      transition: { color: { duration: 300 } },
    }));

    expect(readRow(material, 0, "colorFrom")).toEqual([0, 0, 1]);
  });

  it("still enters a feature after the material writes a value through", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const mesh = await createSprite({ color: 0x00ff00 });
    const material = mesh.material as ShaderMaterial;
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(({ batchId }) =>
      batchId === 1 ? { rotation: 30 } : {},
    );
    // Writes the material's rotation through to every feature.
    await mesh._update(pointMeshEvent({ color: 0x00ff00, rotation: 45 }));

    evaluator.evaluate(({ batchId }) =>
      batchId === 0
        ? { color: red, transition: { color: { duration: 300 } } }
        : {},
    );

    expect(readRow(material, 0, "colorFrom")).toEqual([0, 1, 0]);
  });

  it("enters from the material opacity the shader draws", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const mesh = await createSprite({ opacity: 1.5 });
    const material = mesh.material as ShaderMaterial;
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);

    evaluator.evaluate(() => ({
      opacity: 0.5,
      transition: { opacity: { duration: 300 } },
    }));

    const slot = getBatchTextureLayout(material)?.getScalarSlot("opacityFrom");
    invariant(slot);
    const data = getBatchDataTexture(material)?.image.data as Float32Array;
    expect(data[batchBaseIndex(BATCH_LENGTH, 1, 0, slot.row) + slot.comp]).toBe(
      1,
    );
  });

  it("tells the layer when its transitions start and end", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const mesh = await createSprite();
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    const onChange = vi.fn();
    evaluator._onTransitionChange(onChange);
    evaluator.evaluate(() => ({ color: new Color().setRGB(1, 1, 1) }));

    evaluator.evaluate(() => ({
      color: red,
      transition: { color: { duration: 300 } },
    }));
    tickBatchTransitions(renderer, 100);
    tickBatchTransitions(renderer, 300);

    expect(onChange.mock.calls).toEqual([[true], [false]]);
  });

  /**
   * A feature whose first value is one the mesh keeps outside the batch data
   * texture (`declutterPriority`, `image`, `icon`) has appeared, so a later
   * value with a timing does not enter it again. Bug: those setters write no
   * texel, so the feature still reads as never evaluated and the later value
   * enters it, fading the shown feature in from `enter`.
   */
  it.fails(
    "does not enter a feature again after a first value kept outside the texture",
    async () => {
      vi.spyOn(performance, "now").mockReturnValue(0);
      const mesh = await createSprite();
      const material = mesh.material as ShaderMaterial;
      const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
      evaluator.evaluate(() => ({ declutterPriority: 5 }));

      evaluator.evaluate(() => ({
        opacity: 1,
        transition: { opacity: { duration: 300, enter: 0 } },
      }));

      const timing =
        getBatchTextureLayout(material)?.getVec3Row("opacityTiming");
      expect(
        timing === undefined ? 0 : readRow(material, 0, "opacityTiming")[1],
      ).toBe(0);
    },
  );
});
