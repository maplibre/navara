/**
 * What the view's frame loop does for the per-feature transitions of a layer:
 * the frames it renders and what each frame of a running transition costs.
 */
import type { Core } from "@navaramap/engine";
import { BufferGeometry, MeshBasicMaterial } from "three";
import invariant from "tiny-invariant";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getBatchDataTexture,
  getBatchTransitionTimeUniform,
  type BatchTextureSupport,
} from "./batchTexture";
import {
  FeatureEvaluator,
  type EvaluatedResult,
  type FeatureInfo,
} from "./evaluations";
import type { FeatureHandler } from "./event/context";
import { Layer } from "./layer";
import { BatchedFeatureMesh } from "./mesh";

// The worker package spins up its pool at module load, which needs Node's
// `os`; these tests never reach it.
vi.mock("@navaramap/worker", () => ({}));

const { default: ThreeView } = await import("./index");

class TransitionMesh extends BatchedFeatureMesh<
  BufferGeometry,
  MeshBasicMaterial
> {
  _getBatchTextureSupport(): BatchTextureSupport {
    return {
      scalars: ["height", "extrudedHeight"],
      vec3s: ["color"],
      transitions: ["color", "height", "extrudedHeight", "show", "opacity"],
    };
  }
}

/**
 * A layer with one feature set of `featureCount` features, whose
 * `featureUpdated` listener evaluates `style` and counts its calls. The first
 * frame evaluates it.
 */
const createLayer = (
  featureCount: number,
  style: (info: FeatureInfo) => EvaluatedResult,
) => {
  const mesh = new TransitionMesh(
    new BufferGeometry(),
    new MeshBasicMaterial(),
  );
  mesh.batchLength = featureCount;
  mesh._setBatchIndex(
    Float32Array.from({ length: featureCount }, (_, i) => i),
    1,
  );
  mesh._initBatchedMaterial();
  const handler = {
    readAllBatchedProperties: (
      _: bigint,
      callback: (index: number, batchId: number, properties: object) => void,
    ) => {
      for (let i = 0; i < featureCount; i++) callback(i, i, {});
    },
  } as unknown as FeatureHandler;
  const layer = new Layer("layer", {} as Core);
  layer._registerFeatureEvaluator(
    0n,
    new FeatureEvaluator(handler, "layer", 0n, mesh),
  );
  const evaluations = { count: 0 };
  layer.on("featureUpdated", ({ evaluator }) => {
    evaluator.evaluate((info) => {
      evaluations.count++;
      return style(info);
    });
  });
  layer.forceUpdate();
  return { layer, mesh, evaluations };
};

/**
 * A view running its frame loop over `layer`, with an engine that has nothing
 * to update, as under a still camera. It records the times of the frames it
 * renders; `frame(time)` runs one frame, `performance.now()` reading `time`.
 */
const createView = (layer: Layer) => {
  let loop: ((time: number) => void) | undefined;
  const renderer = {
    info: { reset: () => undefined },
    setAnimationLoop: (callback: (time: number) => void) => {
      loop = callback;
    },
    initTexture: vi.fn(),
    capabilities: { maxTextureSize: 16384 },
  };
  const rendered: number[] = [];
  const view = Object.assign(Object.create(ThreeView.prototype) as object, {
    _options: {},
    _renderer: renderer,
    _renderFlag: { forceUpdate: false, animation: false },
    layersManager: { getResourceLayers: () => [layer] },
    _update: () => false,
    _render: (time: number) => rendered.push(time),
    _dispatcher: { inFlight: () => 0 },
    _frameTick: 0,
    size: () => 0,
    emit: () => true,
  }) as unknown as { _startMainLoop(): void };
  Object.defineProperty(view, "eventContext", { value: { updatedAt: 0 } });
  view._startMainLoop();
  const now = vi.spyOn(performance, "now");
  return {
    renderer,
    rendered,
    frame: (time: number) => {
      now.mockReturnValue(time);
      loop?.(time);
    },
  };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a running transition", () => {
  /**
   * What the frames after the one that starts a 1 s transition of every
   * feature cost: evaluate calls, texels changed, texture uploads and writes
   * of the transition clock.
   */
  const costOfFrames = (featureCount: number) => {
    const { layer, mesh, evaluations } = createLayer(featureCount, () => ({
      extrudedHeight: 10,
      transition: { extrudedHeight: { duration: 1000 } },
    }));
    const view = createView(layer);
    view.frame(0);
    expect(evaluations.count).toBe(featureCount);

    const texture = getBatchDataTexture(mesh.material);
    const clock = getBatchTransitionTimeUniform(mesh.material);
    invariant(texture && clock);
    const data = texture.image.data as Float32Array;
    const texels = data.slice();
    const { version } = texture;
    const addUpdateRange = vi.spyOn(texture, "addUpdateRange");
    view.renderer.initTexture.mockClear();
    let clockValue = clock.value;
    let clockWrites = 0;
    Object.defineProperty(clock, "value", {
      get: () => clockValue,
      set: (value: number) => {
        clockValue = value;
        clockWrites++;
      },
    });
    evaluations.count = 0;

    for (let t = 100; t <= 1200; t += 100) view.frame(t);

    let texelsChanged = 0;
    for (let i = 0; i < data.length; i++) {
      if (!Object.is(data[i], texels[i])) texelsChanged++;
    }
    return {
      evaluations: evaluations.count,
      texelsChanged,
      uploads:
        addUpdateRange.mock.calls.length +
        view.renderer.initTexture.mock.calls.length +
        (texture.version - version),
      clockWrites,
      sameTexture: getBatchDataTexture(mesh.material) === texture,
    };
  };

  it("costs one clock update per frame whatever the feature count, and evaluates nothing and writes no texel", () => {
    const one = costOfFrames(1);
    const many = costOfFrames(10_000);

    // The frames at 100 to 1000 ms run the transition.
    expect(one).toEqual({
      evaluations: 0,
      texelsChanged: 0,
      uploads: 0,
      clockWrites: 10,
      sameTexture: true,
    });
    expect(many).toEqual(one);
  });
});

describe("the frames the view renders", () => {
  it("renders every frame while a transition blends, and none while it waits for its delay", () => {
    const { layer } = createLayer(2, () => ({
      extrudedHeight: 10,
      transition: { extrudedHeight: { duration: 300, delay: 500 } },
    }));
    const view = createView(layer);

    for (let t = 0; t <= 1000; t += 100) view.frame(t);

    // The frame at 0 renders the evaluation; the blend runs from 500 to 800.
    expect(view.rendered).toEqual([0, 500, 600, 700, 800]);
  });

  /**
   * The view renders no frame while transitions only wait for their delay,
   * also between two blends of one feature set. Bug: the transitions of one
   * batch data texture (a feature set's, or one glTF material's of a model)
   * run as one span from the earliest start to the latest end, so the frames
   * between two blends on it render. `guide/BATCH_TEXTURE.md` ("Clock",
   * "gaps between its transitions included") describes that current
   * behaviour; the fix updates that line too.
   */
  it.fails(
    "renders no frame between two blends while the second waits for its delay",
    () => {
      const { layer } = createLayer(2, ({ batchId }) => ({
        extrudedHeight: 10,
        transition: {
          extrudedHeight: { duration: 200, delay: batchId === 0 ? 0 : 600 },
        },
      }));
      const view = createView(layer);

      for (let t = 0; t <= 1000; t += 100) view.frame(t);

      // Feature 0 blends from 0 to 200, feature 1 from 600 to 800.
      expect(view.rendered).toEqual([0, 100, 200, 600, 700, 800]);
    },
  );
});
