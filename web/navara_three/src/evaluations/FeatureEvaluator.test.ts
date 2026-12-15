import {
  BufferAttribute,
  BufferGeometry,
  InstancedBufferGeometry,
  MeshBasicMaterial,
  Object3D,
} from "three";
import invariant from "tiny-invariant";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import {
  batchBaseIndex,
  getBatchDataTexture,
  getBatchTextureLayout,
  readBatchShowOpacity,
  tickBatchTransitions,
  type BatchTextureSupport,
} from "../batchTexture";
import { mockRenderer } from "../batchTexture/test-utils";
import { Color } from "../Color";
import type { EventContext, FeatureHandler } from "../event/context";
import type { HeatmapLayers } from "../heatmap/HeatmapLayers";
import { HeatmapMesh } from "../heatmap/HeatmapMesh";
import { BatchedFeatureMesh } from "../mesh";

import {
  FeatureEvaluator,
  type FeatureInfo,
  type GeometryType,
} from "./FeatureEvaluator";

// Mock worker module to avoid os.cpus() error in test environment
vi.mock("@navaramap/worker", () => ({}));

describe("FeatureEvaluator", () => {
  let mockHandler: FeatureHandler;
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Create mock FeatureHandler with minimal implementation
    mockHandler = {
      readAllBatchedProperties: vi.fn((_, callback) => {
        // Simulate a single batch with empty properties object
        callback(0, 0, {});
      }),
      readFilteredBatchedProperties: vi.fn((_, __, callback) => {
        // Simulate a single batch with empty properties object (not array)
        // Production code expects Record<string, unknown>, not an array
        callback(0, 0, {});
      }),
    } as unknown as FeatureHandler;

    // Spy on console.warn to check for warnings
    consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleWarnSpy.mockRestore();
  });

  describe("determineGeometryType", () => {
    it("should pass through valid geometry type literals", () => {
      // Test representative types: billboard and text (critical for symbol layers)
      const mockMesh = new Object3D();
      Object.defineProperty(mockMesh, "geometryType", {
        get: () => "billboard",
        configurable: true,
      });

      const evaluator = new FeatureEvaluator(
        mockHandler,
        "test-layer",
        0n,
        mockMesh,
      );

      let capturedGeometryType: GeometryType | undefined;
      evaluator.readFeatureProperties(({ meshGeomType: gt }) => {
        capturedGeometryType = gt;
      });

      expect(capturedGeometryType).toBe("billboard");
      expect(consoleWarnSpy).not.toHaveBeenCalled();
    });

    it("should return undefined and warn once for invalid values", () => {
      const mockMesh = new Object3D();
      Object.defineProperty(mockMesh, "geometryType", {
        get: () => "invalid-type",
        configurable: true,
      });

      const evaluator = new FeatureEvaluator(
        mockHandler,
        "test-layer",
        0n,
        mockMesh,
      );

      // First evaluation - should warn
      let capturedGeometryType: GeometryType | undefined;
      evaluator.readFeatureProperties(({ meshGeomType: gt }) => {
        capturedGeometryType = gt;
      });

      expect(capturedGeometryType).toBeUndefined();
      expect(consoleWarnSpy).toHaveBeenCalledTimes(1);
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Invalid geometry type returned from geometryType getter: "invalid-type"',
        ),
      );

      // Second evaluation - should NOT warn again (same object)
      consoleWarnSpy.mockClear();
      evaluator.readFeatureProperties(({ meshGeomType: gt }) => {
        capturedGeometryType = gt;
      });

      expect(capturedGeometryType).toBeUndefined();
      expect(consoleWarnSpy).not.toHaveBeenCalled(); // No additional warnings
    });

    it("should return undefined without warning when geometryType is not present", () => {
      const mockMesh = new Object3D();
      // No geometryType getter

      const evaluator = new FeatureEvaluator(
        mockHandler,
        "test-layer",
        0n,
        mockMesh,
      );

      let capturedGeometryType: GeometryType | undefined;
      evaluator.readFeatureProperties(({ meshGeomType: gt }) => {
        capturedGeometryType = gt;
      });

      expect(capturedGeometryType).toBeUndefined();
      expect(consoleWarnSpy).not.toHaveBeenCalled();
    });

    it("should read geometryType dynamically on each evaluation (critical for symbol layers)", () => {
      const mockMesh = new Object3D();
      let currentType: GeometryType = "billboard";
      Object.defineProperty(mockMesh, "geometryType", {
        get: () => currentType,
        configurable: true,
      });

      const evaluator = new FeatureEvaluator(
        mockHandler,
        "test-layer",
        0n,
        mockMesh,
      );

      // First read - should be "billboard"
      let capturedGeometryType: GeometryType | undefined;
      evaluator.readFeatureProperties(({ meshGeomType: gt }) => {
        capturedGeometryType = gt;
      });
      expect(capturedGeometryType).toBe("billboard");

      // Change the geometry type (simulates symbol layer switching from billboard to text)
      currentType = "text";

      // Second read - should be "text" (not cached)
      evaluator.readFeatureProperties(({ meshGeomType: gt }) => {
        capturedGeometryType = gt;
      });
      expect(capturedGeometryType).toBe("text");
    });
  });

  describe("featureId", () => {
    // Only row 0 has a top-level id; row 1 only has a `$id` property.
    function idHandler() {
      return {
        readAllBatchedProperties: vi.fn(
          (
            _: bigint,
            cb: (
              i: number,
              id: number,
              p?: Record<string, unknown>,
              featureId?: string | number,
            ) => void,
          ) => {
            cb(0, 10, {}, 1);
            cb(1, 11, { $id: "b" }, undefined);
          },
        ),
        readFilteredBatchedProperties: vi.fn(
          (
            _: bigint,
            __: string[],
            cb: (
              i: number,
              id: number,
              f?: unknown[],
              featureId?: string | number,
            ) => void,
          ) => {
            cb(0, 10, [undefined], 1);
            cb(1, 11, ["b"], undefined);
          },
        ),
      } as unknown as FeatureHandler;
    }

    it("pairs each row with its top-level id", () => {
      const evaluator = new FeatureEvaluator(
        idHandler(),
        "test-layer",
        0n,
        new Object3D(),
      );

      const ids: (string | number | undefined)[] = [];
      evaluator.readFeatureProperties(({ featureId }, row) => {
        ids[row] = featureId;
      });

      // A `$id` property is not the feature id.
      expect(ids).toEqual([1, undefined]);
    });

    it("provides ids to filtered reads too", () => {
      const evaluator = new FeatureEvaluator(
        idHandler(),
        "test-layer",
        0n,
        new Object3D(),
      );

      const ids: (string | number | undefined)[] = [];
      evaluator.readFilteredFeatureProperties(["$id"], ({ featureId }, row) => {
        ids[row] = featureId;
      });

      expect(ids).toEqual([1, undefined]);
    });

    it("keeps the ids when replaying cached properties", () => {
      const handler = idHandler();
      const evaluator = new FeatureEvaluator(
        handler,
        "test-layer",
        0n,
        new Object3D(),
      );

      const ids: (string | number | undefined)[] = [];
      const filteredIds: (string | number | undefined)[] = [];
      evaluator.readFeatureProperties(() => {});
      evaluator.readFeatureProperties(({ featureId }, row) => {
        ids[row] = featureId;
      });
      evaluator.readFilteredFeatureProperties(["$id"], () => {});
      evaluator.readFilteredFeatureProperties(["$id"], ({ featureId }, row) => {
        filteredIds[row] = featureId;
      });

      expect(ids).toEqual([1, undefined]);
      expect(filteredIds).toEqual([1, undefined]);
      expect(handler.readAllBatchedProperties).toHaveBeenCalledTimes(1);
      expect(handler.readFilteredBatchedProperties).toHaveBeenCalledTimes(1);
    });

    it("passes a restricted evaluation the info a whole one passes", () => {
      for (const filters of [undefined, ["$id"]]) {
        const evaluator = new FeatureEvaluator(
          idHandler(),
          "test-layer",
          0n,
          new Object3D(),
        );
        const whole: FeatureInfo[] = [];
        evaluator.evaluate(
          (info) => {
            whole.push(info);
            return {};
          },
          { filters },
        );
        evaluator._restrictTo([0, 1]);

        const restricted: FeatureInfo[] = [];
        evaluator.evaluate(
          (info) => {
            restricted.push(info);
            return {};
          },
          { filters },
        );

        expect(restricted).toEqual(whole);
      }
    });
  });

  describe("restricted evaluation", () => {
    /** An evaluator over three features with batch ids 10, 11 and 12. */
    const threeFeatures = () => {
      const handler = {
        readFilteredBatchedProperties: vi.fn((_, __, callback) => {
          for (let i = 0; i < 3; i++) callback(i, 10 + i, [i]);
        }),
      } as unknown as FeatureHandler;
      return {
        handler,
        evaluator: new FeatureEvaluator(handler, "l", 0n, new Object3D()),
      };
    };

    it("calls back only for the restricted features, from the cached properties", () => {
      const { handler, evaluator } = threeFeatures();
      evaluator.evaluate(() => ({}), { filters: ["v"] });
      evaluator._restrictTo(evaluator._batchIndicesOf(new Set([12, 99])));

      const seen: unknown[] = [];
      evaluator.evaluate(
        ({ batchId, properties }) => {
          seen.push([batchId, properties?.["v"]]);
          return {};
        },
        { filters: ["v"] },
      );

      expect(seen).toEqual([[12, 2]]);
      expect(handler.readFilteredBatchedProperties).toHaveBeenCalledOnce();
    });

    it("evaluates every feature when the properties it reads are not cached", () => {
      const { evaluator } = threeFeatures();
      evaluator.evaluate(() => ({}), { filters: ["v"] });
      evaluator._restrictTo([0]);

      const seen: number[] = [];
      evaluator.evaluate(
        ({ batchId }) => {
          seen.push(batchId);
          return {};
        },
        { filters: ["w"] },
      );

      expect(seen).toEqual([10, 11, 12]);
    });

    it("finds every feature sharing a batch id", () => {
      const handler = {
        readFilteredBatchedProperties: vi.fn((_, __, callback) => {
          for (const [index, batchId] of [7, 8, 7].entries()) {
            callback(index, batchId, [index]);
          }
        }),
      } as unknown as FeatureHandler;
      const evaluator = new FeatureEvaluator(handler, "l", 0n, new Object3D());
      evaluator.evaluate(() => ({}), { filters: ["v"] });

      expect(evaluator._batchIndicesOf(new Set([7, 99]))).toEqual([0, 2]);
    });
  });

  // A transition key a mesh type receives (`BatchTextureConfig.transitions`)
  // blends in every pass that draws the mesh with the same clock and
  // formula; a key it does not receive, or one the CPU reads back, applies
  // its value at once. No evaluated value is dropped, and nothing blends part
  // way. The mesh suites check the passes, and that a label waiting for its
  // glyphs holds its transitions until it draws.
  describe("transitions", () => {
    const blue = new Color().setRGB(0, 0, 1);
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

    const createMesh = () => {
      const mesh = new TransitionMesh(
        new BufferGeometry(),
        new MeshBasicMaterial(),
      );
      mesh.batchLength = 2;
      mesh._setBatchIndex(new Float32Array([0, 1]), 1);
      mesh._initBatchedMaterial();
      return mesh;
    };

    /** The stored components of a slot or vec3 row of batch `id`. */
    const read = (mesh: TransitionMesh, id: number, key: string) => {
      const texture = getBatchDataTexture(mesh.material);
      const layout = getBatchTextureLayout(mesh.material);
      invariant(texture && layout);
      const data = texture.image.data as Float32Array;
      const row = layout.getVec3Row(key as never);
      if (row != null) {
        const base = batchBaseIndex(2, 1, id, row);
        return [...data.subarray(base, base + 3)];
      }
      const slot = layout.getScalarSlot(key as never);
      invariant(slot);
      return [data[batchBaseIndex(2, 1, id, slot.row) + slot.comp]];
    };

    beforeEach(() => {
      mockHandler = {
        readAllBatchedProperties: vi.fn((_, callback) => {
          callback(0, 0, {});
          callback(1, 1, {});
        }),
      } as unknown as FeatureHandler;
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    // Ends the transitions a test leaves running, so that the next test's
    // ticks run only its own.
    afterEach(() => {
      tickBatchTransitions(mockRenderer(), Infinity);
    });

    it("starts every transition of an evaluation at one moment, plus its delay", () => {
      vi.spyOn(performance, "now").mockReturnValue(1000);
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);

      evaluator.evaluate(({ batchId }) => ({
        height: 3,
        extrudedHeight: 10 + batchId,
        transition: {
          extrudedHeight: {
            duration: 500,
            delay: batchId * 100,
            easing: "cubic-out",
            from: 0,
          },
        },
      }));

      expect(read(mesh, 0, "height")).toEqual([3]);
      expect(read(mesh, 1, "extrudedHeight")).toEqual([11]);
      expect(read(mesh, 1, "extrudedHeightFrom")).toEqual([0]);
      // The epoch is the moment of the evaluation.
      expect(read(mesh, 0, "extrudedHeightTiming")).toEqual([0, 500, 5]);
      expect(read(mesh, 1, "extrudedHeightTiming")).toEqual([100, 500, 5]);
    });

    it("enters every property of a feature's first evaluation", () => {
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);

      evaluator.evaluate(() => ({
        color: new Color().setRGB(0, 0, 1),
        opacity: 1,
        transition: {
          color: { duration: 300 },
          opacity: { duration: 300, enter: 0 },
        },
      }));

      expect(read(mesh, 0, "opacityFrom")).toEqual([0]);
      expect(read(mesh, 0, "opacityTiming")).toEqual([0, 300, 0]);
    });

    it("blends the emissive of a feature without one while a show transition hides it", () => {
      vi.spyOn(performance, "now").mockReturnValue(0);
      class EmissiveMesh extends TransitionMesh {
        _getBatchTextureSupport(): BatchTextureSupport {
          return {
            scalars: ["height", "extrudedHeight"],
            vec3s: ["color", "emissive"],
            transitions: ["color", "show", "opacity", "emissive"],
          };
        }
      }
      const mesh = new EmissiveMesh(
        new BufferGeometry(),
        new MeshBasicMaterial(),
      );
      mesh.batchLength = 2;
      mesh._setBatchIndex(new Float32Array([0, 1]), 1);
      mesh._initBatchedMaterial();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      evaluator.evaluate(({ batchId }) =>
        batchId === 1 ? { emissive: blue } : { show: true },
      );

      evaluator.evaluate(({ batchId }) =>
        batchId === 0
          ? {
              show: false,
              emissive: blue,
              transition: {
                show: { duration: 300 },
                emissive: { duration: 300 },
              },
            }
          : {},
      );

      expect(read(mesh, 0, "emissiveTiming")).toEqual([0, 300, 0]);
    });

    it("gives show and opacity a timing each", () => {
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      evaluator.evaluate(() => ({ show: true, opacity: 1 }));

      evaluator.evaluate(() => ({
        show: false,
        opacity: 0,
        transition: { show: { duration: 100 }, opacity: { duration: 300 } },
      }));

      expect(read(mesh, 0, "showTiming")[1]).toBe(100);
      expect(read(mesh, 0, "opacityTiming")[1]).toBe(300);
      expect(readBatchShowOpacity(mesh.material, 0)).toEqual({
        show: 0,
        opacity: 0,
      });
    });

    it("applies an opacity without a timing at once next to a moving show", () => {
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      evaluator.evaluate(() => ({ show: true, opacity: 1 }));

      evaluator.evaluate(() => ({
        show: false,
        opacity: 0.5,
        transition: { show: { duration: 100 } },
      }));

      expect(read(mesh, 0, "showTiming")[1]).toBe(100);
      expect(
        getBatchTextureLayout(mesh.material)?.getVec3Row("opacityTiming"),
      ).toBeUndefined();
      expect(readBatchShowOpacity(mesh.material, 0)?.opacity).toBe(0.5);
    });

    it("applies the values of a feature that stays hidden at once", () => {
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      evaluator.evaluate(() => ({ show: false, height: 1 }));

      evaluator.evaluate(() => ({
        height: 2,
        transition: { height: { duration: 300 } },
      }));

      expect(read(mesh, 0, "height")).toEqual([2]);
      expect(
        getBatchTextureLayout(mesh.material)?.getVec3Row("heightTiming"),
      ).toBeUndefined();
    });

    it("tells the layer when its transitions start and end", () => {
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      const onChange = vi.fn();
      evaluator._onTransitionChange(onChange);
      vi.spyOn(performance, "now").mockReturnValue(0);
      evaluator.evaluate(() => ({ height: 1 }));

      evaluator.evaluate(() => ({
        height: 2,
        transition: { height: { duration: 300 } },
      }));
      const renderer = mockRenderer();
      tickBatchTransitions(renderer, 100);
      tickBatchTransitions(renderer, 300);

      expect(onChange.mock.calls).toEqual([[true], [false]]);
    });

    it("tells the layer that its transitions start when the delay has passed", () => {
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      const onChange = vi.fn();
      evaluator._onTransitionChange(onChange);
      vi.spyOn(performance, "now").mockReturnValue(0);
      evaluator.evaluate(() => ({ height: 1 }));

      evaluator.evaluate(() => ({
        height: 2,
        transition: { height: { duration: 300, delay: 500 } },
      }));
      const renderer = mockRenderer();
      tickBatchTransitions(renderer, 100);
      expect(onChange).not.toHaveBeenCalled();
      tickBatchTransitions(renderer, 500);

      expect(onChange.mock.calls).toEqual([[true]]);
    });

    it("enters a feature's first value from the layer's value, or from `enter`", () => {
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);

      evaluator.evaluate(({ batchId }) => ({
        extrudedHeight: 10,
        transition: {
          extrudedHeight: {
            duration: 300,
            enter: batchId === 0 ? undefined : 4,
          },
        },
      }));

      expect(read(mesh, 0, "extrudedHeightFrom")).toEqual([0]);
      expect(read(mesh, 1, "extrudedHeightFrom")).toEqual([4]);
      expect(read(mesh, 0, "extrudedHeightTiming")[1]).toBe(300);
    });

    it("enters a hidden feature that is shown", () => {
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      evaluator.evaluate(() => ({ show: false, extrudedHeight: 10 }));

      evaluator.evaluate(() => ({
        show: true,
        extrudedHeight: 10,
        transition: { extrudedHeight: { duration: 300 } },
      }));

      expect(read(mesh, 0, "extrudedHeightFrom")).toEqual([0]);
      expect(read(mesh, 0, "extrudedHeightTiming")[1]).toBe(300);
    });

    it("enters the features of a set shown again on its next evaluation only", () => {
      const now = vi.spyOn(performance, "now").mockReturnValue(0);
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      const rise = () =>
        evaluator.evaluate(() => ({
          extrudedHeight: 10,
          transition: { extrudedHeight: { duration: 300 } },
        }));
      evaluator.evaluate(() => ({ extrudedHeight: 10 }));

      evaluator._markEntering();
      rise();
      now.mockReturnValue(100);
      rise();

      expect(read(mesh, 0, "extrudedHeightFrom")).toEqual([0]);
      expect(read(mesh, 0, "extrudedHeightTiming")).toEqual([0, 300, 0]);
    });

    it("does not enter the features of a set shown again on a restricted evaluation", () => {
      vi.spyOn(performance, "now").mockReturnValue(0);
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      evaluator.evaluate(() => ({ extrudedHeight: 10 }));

      evaluator._markEntering();
      evaluator._restrictTo([0]);
      evaluator.evaluate(() => ({
        extrudedHeight: 10,
        transition: { extrudedHeight: { duration: 300 } },
      }));
      evaluator._restrictTo(undefined);

      expect(read(mesh, 0, "extrudedHeightTiming")[1]).not.toBe(300);
    });

    it("applies every value of a feature entering hidden at once", () => {
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);

      evaluator.evaluate(() => ({
        show: false,
        extrudedHeight: 10,
        transition: { extrudedHeight: { duration: 300 } },
      }));

      expect(read(mesh, 0, "extrudedHeight")).toEqual([10]);
      expect(read(mesh, 0, "extrudedHeightTiming")[1]).toBe(0);
    });

    it("applies every value of a hidden feature at once and plays none of them when it is shown again", () => {
      const now = vi.spyOn(performance, "now").mockReturnValue(0);
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      const onChange = vi.fn();
      evaluator._onTransitionChange(onChange);
      evaluator.evaluate(() => ({
        show: false,
        color: blue,
        opacity: 1,
        height: 1,
        extrudedHeight: 1,
      }));
      evaluator.evaluate(() => ({
        color: new Color().setRGB(1, 0, 0),
        opacity: 0.5,
        height: 2,
        extrudedHeight: 2,
        transition: {
          color: { duration: 300 },
          opacity: { duration: 300 },
          height: { duration: 300 },
          extrudedHeight: { duration: 300 },
        },
      }));

      now.mockReturnValue(100);
      evaluator.evaluate(() => ({ show: true }));
      const renderer = mockRenderer();
      tickBatchTransitions(renderer, 100);
      tickBatchTransitions(renderer, 200);

      expect(read(mesh, 0, "color")).toEqual([1, 0, 0]);
      expect(readBatchShowOpacity(mesh.material, 0)).toEqual({
        show: 1,
        opacity: 0.5,
      });
      expect(read(mesh, 0, "height")).toEqual([2]);
      expect(read(mesh, 0, "extrudedHeight")).toEqual([2]);
      // No key has a transition: no timing row, or one of zero duration.
      const layout = getBatchTextureLayout(mesh.material);
      for (const key of ["color", "opacity", "height", "extrudedHeight"]) {
        const timing = `${key}Timing`;
        const duration =
          layout?.getVec3Row(timing as never) === undefined
            ? 0
            : read(mesh, 0, timing)[1];
        expect({ key, duration }).toEqual({ key, duration: 0 });
      }
      expect(onChange).not.toHaveBeenCalled();
    });

    /**
     * A value given with a timing in the evaluation that hides a shown feature
     * at once applies at once, so showing the feature again within its
     * duration plays nothing. Bug: only a feature hidden before the evaluation
     * takes its values at once, so the value starts a transition that runs
     * unseen and plays when the feature is shown again.
     */
    it.fails(
      "applies at once a value moved in the evaluation that hides the feature",
      () => {
        const now = vi.spyOn(performance, "now").mockReturnValue(0);
        const mesh = createMesh();
        const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
        const onChange = vi.fn();
        evaluator._onTransitionChange(onChange);
        evaluator.evaluate(() => ({ show: true, height: 1 }));
        evaluator.evaluate(() => ({
          show: false,
          height: 2,
          transition: { height: { duration: 300 } },
        }));

        now.mockReturnValue(100);
        evaluator.evaluate(() => ({ show: true }));
        const renderer = mockRenderer();
        tickBatchTransitions(renderer, 100);
        tickBatchTransitions(renderer, 200);

        // The height drawn at 100 ms: part way through a running linear blend.
        const [to] = read(mesh, 0, "height");
        const blends =
          getBatchTextureLayout(mesh.material)?.getVec3Row("heightTiming") !==
          undefined;
        const [start, duration] = blends
          ? read(mesh, 0, "heightTiming")
          : [0, 0];
        const [from] = duration > 0 ? read(mesh, 0, "heightFrom") : [to];
        const t =
          duration > 0 ? Math.min(Math.max((100 - start) / duration, 0), 1) : 1;
        expect(from + (to - from) * t).toBe(2);
        expect(onChange).not.toHaveBeenCalled();
      },
    );

    it("re-evaluating a feature to the values it already moves to restarts none of its transitions", () => {
      const now = vi.spyOn(performance, "now").mockReturnValue(0);
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      evaluator.evaluate(() => ({ show: true }));
      // A fade-out that also moves the color and, after a delay, the height.
      const fade = () =>
        evaluator.evaluate(() => ({
          show: false,
          color: blue,
          opacity: 0,
          extrudedHeight: 10,
          transition: {
            show: { duration: 300 },
            color: { duration: 300 },
            opacity: { duration: 300 },
            extrudedHeight: { duration: 200, delay: 100 },
          },
        }));
      const keys = ["show", "color", "opacity", "extrudedHeight"];
      const started = () =>
        keys.map((key) => [
          read(mesh, 0, `${key}From`),
          read(mesh, 0, `${key}Timing`),
        ]);
      fade();
      const first = started();

      now.mockReturnValue(150);
      fade();

      expect(started()).toEqual(first);
      expect(read(mesh, 0, "extrudedHeightTiming")).toEqual([100, 200, 0]);
    });

    it("enters a hidden feature that is shown once, not again on the next evaluation", () => {
      const now = vi.spyOn(performance, "now").mockReturnValue(0);
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      evaluator.evaluate(() => ({ show: false, extrudedHeight: 10 }));
      const show = () =>
        evaluator.evaluate(() => ({
          show: true,
          extrudedHeight: 20,
          transition: { extrudedHeight: { duration: 300 } },
        }));
      show();

      now.mockReturnValue(100);
      show();

      expect(read(mesh, 0, "extrudedHeightFrom")).toEqual([0]);
      expect(read(mesh, 0, "extrudedHeightTiming")).toEqual([0, 300, 0]);
    });

    /**
     * Enters a hidden feature that is shown once, also while the transition
     * that shows it waits for its delay, so an evaluation in that delay
     * restarts none of its transitions. Bug: until its show transition starts
     * the feature reads as hidden, so every evaluation in the delay enters it
     * again and starts its transitions over.
     */
    it.fails(
      "enters a feature shown after a delay once, not again on an evaluation in the delay",
      () => {
        const now = vi.spyOn(performance, "now").mockReturnValue(0);
        const mesh = createMesh();
        const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
        evaluator.evaluate(() => ({ show: false, extrudedHeight: 10 }));
        const show = () =>
          evaluator.evaluate(() => ({
            show: true,
            extrudedHeight: 20,
            transition: {
              show: { duration: 300, delay: 500, enter: false },
              extrudedHeight: { duration: 300, delay: 500 },
            },
          }));
        show();

        now.mockReturnValue(100);
        show();

        expect(read(mesh, 0, "showTiming")).toEqual([500, 300, 0]);
        expect(read(mesh, 0, "extrudedHeightTiming")).toEqual([500, 300, 0]);
      },
    );

    it("applies at once a property the transition does not name", () => {
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      evaluator.evaluate(() => ({
        height: 1,
        color: new Color().setRGB(1, 1, 1),
      }));

      evaluator.evaluate(() => ({
        height: 2,
        color: new Color().setRGB(1, 0, 0),
        transition: { color: { duration: 300 } },
      }));

      expect(read(mesh, 0, "height")).toEqual([2]);
      expect(read(mesh, 0, "colorTiming")[1]).toBe(300);
      expect(
        getBatchTextureLayout(mesh.material)?.getVec3Row("heightTiming"),
      ).toBeUndefined();
    });

    it("enters a feature whose earlier values the mesh rejected", () => {
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      // The mesh has no emissive receiver.
      evaluator.evaluate(() => ({ emissive: new Color().setRGB(1, 0, 0) }));

      evaluator.evaluate(() => ({
        color: new Color().setRGB(1, 0, 0),
        transition: { color: { duration: 300, enter: blue } },
      }));

      expect(read(mesh, 0, "colorFrom")).toEqual([0, 0, 1]);
    });

    it("tells the mesh about a first color that equals the backfill", () => {
      const mesh = createMesh();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      evaluator.evaluate(() => ({ opacity: 0.8 }));
      const needsUpdate = vi.spyOn(mesh, "needsUpdate");

      evaluator.evaluate(() => ({
        color: new Color().setRGB(1, 1, 1),
        transition: { color: { duration: 300 } },
      }));

      expect(mesh.material.userData.defines.USE_BATCH_COLOR).toBe(true);
      expect(needsUpdate).toHaveBeenCalled();
    });

    it("applies at once a property the mesh cannot blend", () => {
      class ColorOnlyMesh extends TransitionMesh {
        _getBatchTextureSupport(): BatchTextureSupport {
          return {
            scalars: ["height"],
            vec3s: ["color"],
            transitions: ["color"],
          };
        }
      }
      const mesh = new ColorOnlyMesh(
        new BufferGeometry(),
        new MeshBasicMaterial(),
      );
      mesh.batchLength = 2;
      mesh._setBatchIndex(new Float32Array([0, 1]), 1);
      mesh._initBatchedMaterial();
      const evaluator = new FeatureEvaluator(mockHandler, "layer", 0n, mesh);
      evaluator.evaluate(() => ({ height: 1 }));

      evaluator.evaluate(() => ({
        height: 2,
        transition: { height: { duration: 300 } },
      }));

      expect(read(mesh, 0, "height")).toEqual([2]);
    });
  });
  describe("batched line styles", () => {
    it("writes `blur` to the lineBlur slot, next to `width`", () => {
      const geometry = new BufferGeometry();
      geometry.setAttribute(
        "_batchid",
        new BufferAttribute(new Float32Array([0]), 1),
      );
      const mesh = new BatchedFeatureMesh(geometry);
      mesh.batchLength = 1;
      vi.spyOn(mesh, "_initBatchDataTexture").mockImplementation(() => {});
      const write = vi
        .spyOn(mesh, "_updateBatchAttribute")
        .mockImplementation(() => true);

      const evaluator = new FeatureEvaluator(
        mockHandler,
        "test-layer",
        0n,
        mesh,
      );
      evaluator.evaluate(() => ({ width: 8, blur: 3 }));

      expect(write).toHaveBeenCalledWith(0, "lineWidth", 8);
      expect(write).toHaveBeenCalledWith(0, "lineBlur", 3);
    });
  });
  describe("heatmap kernels", () => {
    const evaluate = (values: { radius?: number; weight?: number }) => {
      const geometry = new InstancedBufferGeometry();
      geometry.setAttribute(
        "_batchid",
        new BufferAttribute(new Float32Array([0]), 1),
      );
      const mesh = new HeatmapMesh(
        {} as EventContext,
        {} as HeatmapLayers,
        "heat",
      );
      mesh.geometry = geometry;
      mesh.batchLength = 1;
      vi.spyOn(mesh, "_initBatchDataTexture").mockImplementation(() => {});
      const write = vi
        .spyOn(mesh, "_updateBatchAttribute")
        .mockImplementation(() => true);
      new FeatureEvaluator(mockHandler, "heat", 0n, mesh).evaluate(
        () => values,
      );
      return write;
    };

    it("writes a radius and a weight to the size and weight slots", () => {
      const write = evaluate({ radius: 12, weight: 0.5 });
      expect(write).toHaveBeenCalledWith(0, "size", 12);
      expect(write).toHaveBeenCalledWith(0, "weight", 0.5);
    });

    // A negative slot follows the material's value (batchTexture/core.ts).
    it("keeps a negative radius as the slot's follow-the-material value", () => {
      const write = evaluate({ radius: -1 });
      expect(write).toHaveBeenCalledWith(0, "size", -1);
    });
  });
});
