import type { PolylineMaterial } from "@navaramap/engine";
import {
  BufferAttribute,
  DataTexture,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
} from "three";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  hasBatchScalarSlot,
  initBatchedMaterial,
  POLYLINE_BATCH_SUPPORT,
  readBatchScalar,
} from "../batchTexture";
import { createPolylineMaterialEnhancer } from "../material/enhancer";
import { TileScene } from "../scene";

import { BatchedFeatureMesh } from "./batchedFeature";
import { PolylineMesh } from "./polyline";

// Mock worker module to avoid os.cpus() error in test environment
vi.mock("@navaramap/worker", () => ({}));

afterEach(() => {
  vi.restoreAllMocks();
});

/** A draped polyline mesh with its enhancer mounted, as `init` leaves it. */
const drapedPolyline = (blur = 0, viewContext: object = {}) => {
  const mesh = new PolylineMesh({
    viewContext,
  } as unknown as PolylineMesh["ctx"]);
  const enhancer = createPolylineMaterialEnhancer(mesh.material);
  enhancer.mount({ base: { isTexturized: true, blur } });
  (
    mesh as unknown as { _enhancedMaterial: typeof enhancer }
  )._enhancedMaterial = enhancer;
  return { mesh, enhancer };
};

/** Batch writes always land: the texture write is tested in batchTexture. */
const landAllBatchWrites = () =>
  vi
    .spyOn(BatchedFeatureMesh.prototype, "_updateBatchAttribute")
    .mockImplementation(function (this: BatchedFeatureMesh) {
      this.needsUpdate();
      return true;
    });

/** Gives the mesh a real batch texture of `batchLength` features. */
const withBatchTexture = (mesh: PolylineMesh, batchLength: number) => {
  mesh.batchLength = batchLength;
  initBatchedMaterial(mesh.material, {
    ...POLYLINE_BATCH_SUPPORT,
    batchLength,
  });
};

const materialWithBlur = (blur: number) =>
  ({ blur, width: 6, maxWidth: 1000 }) as unknown as PolylineMaterial;

describe("PolylineMesh per-feature blur", () => {
  it("blends only once a feature's blur is above 0", () => {
    const { mesh, enhancer } = drapedPolyline();
    withBatchTexture(mesh, 2);

    mesh._updateBatchAttribute(0, "lineBlur", 0);
    expect(hasBatchScalarSlot(mesh.material, "lineBlur")).toBe(true);
    expect(enhancer.states().batchBlurEnabled).toBe(false);

    mesh._updateBatchAttribute(1, "lineBlur", 5);
    expect(enhancer.states().batchBlurEnabled).toBe(true);

    // Once on, a later 0 is written like any other value.
    mesh._updateBatchAttribute(1, "lineBlur", 0);
    expect(enhancer.states().batchBlurEnabled).toBe(true);
    expect(readBatchScalar(mesh.material, 1, "lineBlur")).toBe(0);
  });

  it("re-reads the drape scene's translucency after the first blurred feature", () => {
    const { mesh } = drapedPolyline();
    withBatchTexture(mesh, 1);
    landAllBatchWrites();
    const scene = new TileScene("layer", 0);
    scene.add(mesh);
    // event/feature.ts marks the tile's layer scene dirty on `needsUpdate`.
    mesh.addEventListener("needsUpdate" as never, () => {
      scene.revision++;
    });

    expect(scene.hasTransparentMesh).toBe(false);
    mesh._updateBatchAttribute(0, "lineBlur", 0);
    expect(scene.hasTransparentMesh).toBe(false);
    mesh._updateBatchAttribute(0, "lineBlur", 4);
    expect(scene.hasTransparentMesh).toBe(true);
  });

  it("keeps a feature's own blur of 0 when the material's changes", () => {
    const { mesh, enhancer } = drapedPolyline();
    withBatchTexture(mesh, 3);
    mesh._updateBatchAttribute(0, "lineBlur", 0);
    mesh._updateBatchAttribute(1, "lineBlur", 0);

    mesh._update(materialWithBlur(4), true);

    expect(enhancer.states().blur).toBe(4);
    expect(readBatchScalar(mesh.material, 0, "lineBlur")).toBe(0);
    expect(readBatchScalar(mesh.material, 1, "lineBlur")).toBe(0);
    // Never asked for one: follows the material.
    expect(readBatchScalar(mesh.material, 2, "lineBlur")).toBe(-1);
  });

  it("writes no feature when the material's blur changes", () => {
    const { mesh } = drapedPolyline();
    withBatchTexture(mesh, 3);
    mesh._updateBatchAttribute(0, "lineBlur", 0);
    const write = vi.spyOn(
      BatchedFeatureMesh.prototype,
      "_updateBatchAttribute",
    );

    mesh._update(materialWithBlur(4), true);

    expect(write).not.toHaveBeenCalled();
  });

  it("leaves the features never written at the material's blur", () => {
    const { mesh } = drapedPolyline();
    withBatchTexture(mesh, 3);
    mesh._updateBatchAttribute(0, "lineBlur", 0);
    mesh._updateBatchAttribute(1, "lineBlur", 5);

    expect(readBatchScalar(mesh.material, 0, "lineBlur")).toBe(0);
    expect(readBatchScalar(mesh.material, 1, "lineBlur")).toBe(5);
    expect(readBatchScalar(mesh.material, 2, "lineBlur")).toBe(-1);
  });

  // standard: MapLibre Style Spec line-blur (minimum 0)
  // ref: https://maplibre.org/maplibre-style-spec/layers/#line-blur
  it("writes a negative blur as a hard edge, not as the material-blur sentinel", () => {
    const { mesh } = drapedPolyline(3);
    withBatchTexture(mesh, 1);

    mesh._updateBatchAttribute(0, "lineBlur", -1);

    expect(readBatchScalar(mesh.material, 0, "lineBlur")).toBe(0);
  });
});

describe("PolylineMesh material", () => {
  it("draws a draped line without the depth test, as the drape target it bakes into has no depth", () => {
    const uniform = () => ({ value: null });
    const mesh = new PolylineMesh({
      viewContext: {
        getRenderer: () => ({ capabilities: { maxTextureSize: 4096 } }),
        getLineDashAtlasUniform: uniform,
        applyShadowMaterial: () => {},
        registerLineDash: () => 0,
        releaseLineDash: () => {},
      },
      uniforms: {
        viewportAndPixelRatio: uniform(),
        frustumNearFar: uniform(),
        frustumRatio: uniform(),
        horizonMinHeight: uniform(),
      },
      tileTextureCompositor: { size: 512 },
    } as unknown as PolylineMesh["ctx"]);

    (
      mesh as unknown as {
        initMaterial(mesh: unknown, useRTE: boolean): void;
      }
    ).initMaterial(
      {
        material: materialWithBlur(0),
        should_be_texturized: true,
        active: true,
      },
      false,
    );

    expect(mesh.material.depthTest).toBe(false);
  });
});

describe("PolylineMesh drape flags", () => {
  /** A dash atlas that gives a pattern row 1 and a solid line row 0. */
  const dashAtlas = () => ({
    registerLineDash: (dashArray?: readonly number[]) =>
      dashArray?.length ? 1 : 0,
    releaseLineDash: () => {},
  });

  it("marks its drape scene dashed once a feature sets a pattern", () => {
    const { mesh } = drapedPolyline(0, dashAtlas());
    withBatchTexture(mesh, 2);
    landAllBatchWrites();
    const scene = new TileScene("layer", 0);
    scene.add(mesh);
    // event/feature.ts marks the tile's layer scene dirty on `needsUpdate`.
    mesh.addEventListener("needsUpdate" as never, () => {
      scene.revision++;
    });

    expect(scene.hasDashedMesh).toBe(false);
    // A cap alone draws no dashes.
    mesh._setFeatureLineDash(0, undefined, "round");
    expect(scene.hasDashedMesh).toBe(false);
    mesh._setFeatureLineDash(1, [3, 3], undefined);
    expect(scene.hasDashedMesh).toBe(true);
  });

  it("is dashed while its material sets a pattern", () => {
    const { mesh } = drapedPolyline(0, dashAtlas());
    const material = (dashArray?: number[]) =>
      ({ ...materialWithBlur(0), dashArray }) as unknown as PolylineMaterial;

    mesh._update(material([3, 3]), true);
    expect(mesh.drapeDashed).toBe(true);
    mesh._update(material(undefined), true);
    expect(mesh.drapeDashed).toBe(false);
  });
});

describe("PolylineMesh gradient", () => {
  const materialWithGradient = (
    gradient: { progress: number; color: number; opacity?: number }[],
  ) =>
    ({
      gradient,
      width: 6,
      maxWidth: 1000,
    }) as unknown as PolylineMaterial;
  const stops = [
    { progress: 0, color: 0xff0000, opacity: 0 },
    { progress: 1, color: 0x0000ff },
  ];

  /** A draped mesh whose geometry came with `line_progress`, as `initGeometry` keeps it. */
  const withLineProgress = (values = [0, 0.5, 1]) => {
    const { mesh, enhancer } = drapedPolyline();
    const progress = new BufferAttribute(new Float32Array(values), 1);
    Object.assign(mesh, {
      _pendingLineProgress: progress,
      _hasLineProgress: true,
    });
    return { mesh, enhancer, progress };
  };

  it("attaches the progress and packs the stops once the material has a gradient", () => {
    const { mesh, enhancer, progress } = withLineProgress();
    mesh._update(materialWithGradient([]), true);
    expect(enhancer.states().gradient).toBeNull();
    expect(mesh.geometry.getAttribute("nvr_lineProgress")).toBeUndefined();

    mesh._update(materialWithGradient(stops), true);
    const packed = enhancer.states().gradient;
    expect(packed?.stops.map((s) => s.opacity)).toEqual([0, 1]);
    expect(mesh.geometry.getAttribute("nvr_lineProgress")).toBe(progress);
    // A blended stop makes the drape bake blend.
    expect(mesh.drapeTransparent).toBe(true);

    // The same stops in another material object keep the packed gradient.
    mesh._update(materialWithGradient(stops.map((s) => ({ ...s }))), true);
    expect(enhancer.states().gradient).toBe(packed);

    mesh._update(materialWithGradient([]), true);
    expect(enhancer.states().gradient).toBeNull();
  });

  // A vector tile, or a `geojson` source without `lineMetrics`, sends no
  // `line_progress`. The warning is once per page, so the module is loaded
  // afresh for this test alone.
  it("draws the color with a warning when the source did not measure progress", async () => {
    vi.resetModules();
    const { PolylineMesh: FreshPolylineMesh } = await import("./polyline");
    const { createPolylineMaterialEnhancer: freshEnhancer } =
      await import("../material/enhancer");
    const fresh = () => {
      const mesh = new FreshPolylineMesh({
        viewContext: {},
      } as unknown as PolylineMesh["ctx"]);
      const enhancer = freshEnhancer(mesh.material);
      enhancer.mount({ base: { isTexturized: true } });
      Object.assign(mesh, { _enhancedMaterial: enhancer });
      return { mesh, enhancer };
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { mesh, enhancer } = fresh();
    mesh._update(materialWithGradient(stops), true);
    expect(enhancer.states().gradient).toBeNull();
    expect(mesh.geometry.getAttribute("nvr_lineProgress")).toBeUndefined();
    // Once per page, not per tile.
    mesh._update(materialWithGradient(stops), true);
    fresh().mesh._update(materialWithGradient(stops), true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("lineMetrics: true");
  });
});

describe("PolylineMesh volume geometry", () => {
  /** What the worker sends for a volume line of `segments` segments. */
  const initVolume = (segments: number) => {
    const { mesh } = drapedPolyline();
    const arrays: (Float32Array | Uint32Array)[] = [];
    const add = (array: Float32Array | Uint32Array, size: number) => ({
      data: arrays.push(array) - 1,
      size,
    });
    const floats = (size: number) =>
      add(new Float32Array(segments * size), size);
    const take = (handle: number) => arrays[handle];
    Object.assign(mesh.ctx, { buf: { removeF32: take, removeU32: take } });
    const result = (
      mesh as unknown as {
        initGeometry: (m: unknown) => { success: boolean; useRTE: boolean };
      }
    ).initGeometry({
      geometry: {
        position: add(new Float32Array(24), 3),
        indices: add(new Uint32Array(36), 1).data,
        start_high: floats(3),
        start_low: floats(3),
        end_high: floats(3),
        end_low: floats(3),
        start_normal_and_length_high: floats(4),
        end_normal_and_segment_length: floats(4),
        right_normal_and_line_length: floats(4),
        batch_ids: floats(1),
        batch_index: add(new Uint32Array(segments), 1),
        line_progress: floats(2),
      },
    });
    return { mesh, result };
  };

  it("stores 104 bytes per segment and one box", () => {
    const { mesh, result } = initVolume(3);

    expect(result).toEqual({ success: true, useRTE: true });
    const geometry = mesh.geometry as unknown as InstancedBufferGeometry;
    expect(geometry).toBeInstanceOf(InstancedBufferGeometry);
    expect(geometry.instanceCount).toBe(3);
    const perSegment = Object.values(geometry.attributes).filter(
      (attribute) => attribute instanceof InstancedBufferAttribute,
    );
    const bytes = perSegment.reduce((sum, a) => sum + a.array.byteLength, 0);
    expect(bytes).toBe(3 * 104);
    expect(Object.keys(geometry.attributes)).toHaveLength(
      perSegment.length + 1,
    );
    expect(geometry.attributes.position.count).toBe(8);
  });

  it("attaches a gradient's progress per segment", () => {
    const { mesh } = initVolume(3);

    mesh._update(
      {
        gradient: [
          { progress: 0, color: 0xff0000 },
          { progress: 1, color: 0x0000ff },
        ],
        width: 6,
        maxWidth: 1000,
      } as unknown as PolylineMaterial,
      true,
    );

    const progress = mesh.geometry.getAttribute("nvr_lineProgress");
    expect(progress).toBeInstanceOf(InstancedBufferAttribute);
    expect(progress?.count).toBe(3);
  });
});

describe("PolylineMesh gradient range and clones", () => {
  const stops = [
    { progress: 0, color: 0xff0000 },
    { progress: 1, color: 0x0000ff },
  ];
  const material = {
    gradient: stops,
    width: 6,
    maxWidth: 1000,
  } as unknown as PolylineMaterial;

  /**
   * A draped mesh whose geometry went through `initGeometry`: one flat
   * segment with `line_progress`, and the range the worker measured.
   */
  const built = (
    lineProgress: number[],
    lineProgressRange: number[] | undefined,
  ) => {
    const { mesh, enhancer } = drapedPolyline();
    Object.assign(mesh.ctx.viewContext, {
      releaseLineDash: vi.fn(),
      removeShadowMaterial: vi.fn(),
    });
    const arrays = new Map<number, Float32Array | Uint32Array>([
      [1, new Float32Array([0, 0, 0, 1, 0, 0])],
      [2, new Float32Array(8)],
      [3, new Uint32Array([0, 1])],
      [4, new Float32Array(lineProgress)],
    ]);
    const take = (handle: number) => arrays.get(handle);
    Object.assign(mesh.ctx, { buf: { removeF32: take, removeU32: take } });
    const result = (
      mesh as unknown as {
        initGeometry: (m: unknown) => { success: boolean };
      }
    ).initGeometry({
      geometry: {
        position: { data: 1, size: 3 },
        right_normal_and_line_length: { data: 2, size: 4 },
        indices: 3,
        line_progress: { data: 4, size: 1 },
        line_progress_range:
          lineProgressRange && new Float32Array(lineProgressRange),
      },
    });
    expect(result.success).toBe(true);
    return { mesh, enhancer };
  };

  it("takes the range the worker measured and attaches nothing without a gradient", () => {
    // Values outside the range show it is not measured from them.
    const { mesh, enhancer } = built([0, 1], [0.25, 0.5]);
    mesh._update(
      { ...material, gradient: [] } as unknown as PolylineMaterial,
      true,
    );
    expect(enhancer.states().gradient).toBeNull();
    expect(mesh.geometry.getAttribute("nvr_lineProgress")).toBeUndefined();

    mesh._update(material, true);
    expect(enhancer.states().gradientRange).toEqual([0.25, 0.5]);
    expect(mesh.geometry.getAttribute("nvr_lineProgress")).toBeDefined();
  });

  it("bakes over [0, 1] when no line of the batch has a known progress", () => {
    const { mesh, enhancer } = built([-1, -1], undefined);
    mesh._update(material, true);
    expect(enhancer.states().gradientRange).toEqual([0, 1]);
  });

  it("keeps the shared ramp when a clone is disposed", () => {
    const { mesh } = built([0, 1], [0, 1]);
    mesh._update(material, true);
    const dispose = vi.spyOn(DataTexture.prototype, "dispose");
    mesh.clone().dispose();
    expect(dispose).not.toHaveBeenCalled();
    // It goes with the material, which the removal disposes.
    mesh.material.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
