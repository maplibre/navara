import type { PolylineMaterial } from "@navaramap/engine";
import { BufferAttribute, DataTexture } from "three";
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
import { PolylineMesh, progressRange } from "./polyline";

// Mock worker module to avoid os.cpus() error in test environment
vi.mock("@navaramap/worker", () => ({}));

afterEach(() => {
  vi.restoreAllMocks();
});

/** A draped polyline mesh with its enhancer mounted, as `init` leaves it. */
const drapedPolyline = (blur = 0) => {
  const mesh = new PolylineMesh({
    viewContext: {},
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
  // `line_progress`.
  it("draws the color with a warning when the source did not measure progress", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { mesh, enhancer } = drapedPolyline();
    mesh._update(materialWithGradient(stops), true);
    expect(enhancer.states().gradient).toBeNull();
    expect(mesh.geometry.getAttribute("nvr_lineProgress")).toBeUndefined();
    // Once per page, not per tile.
    mesh._update(materialWithGradient(stops), true);
    drapedPolyline().mesh._update(materialWithGradient(stops), true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("lineMetrics: true");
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
  /** A draped mesh with a pending `line_progress`, and the stubs `dispose` calls. */
  const pending = (values: number[]) => {
    const { mesh, enhancer } = drapedPolyline();
    Object.assign(mesh.ctx.viewContext, {
      releaseLineDash: vi.fn(),
      removeShadowMaterial: vi.fn(),
    });
    const progress = new BufferAttribute(new Float32Array(values), 1);
    Object.assign(mesh, {
      _pendingLineProgress: progress,
      _hasLineProgress: true,
    });
    return { mesh, enhancer, progress };
  };

  it("measures the progress range when a gradient first attaches the progress", () => {
    const { mesh, enhancer } = pending([-1, -1, 0.25, 0.375, 0.5]);
    mesh._update(material, true);
    expect(enhancer.states().gradientRange).toEqual([0.25, 0.5]);
  });

  it("gives a clone the range after the original's array was released", () => {
    const { mesh, enhancer, progress } = pending([0.25, 0.5]);
    const clone = mesh.clone();
    mesh._update(material, true);
    // What `releaseAttributeAfterUpload` does once the GPU has the array.
    (progress as unknown as { array: Float32Array | null }).array = null;
    clone._update(material, true);
    expect(enhancer.states().gradientRange).toEqual([0.25, 0.5]);
  });

  it("keeps the shared ramp when a clone is disposed", () => {
    const { mesh } = pending([0, 1]);
    mesh._update(material, true);
    const dispose = vi.spyOn(DataTexture.prototype, "dispose");
    mesh.clone().dispose();
    expect(dispose).not.toHaveBeenCalled();
    // It goes with the material, which the removal disposes.
    mesh.material.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });
});

describe("progressRange", () => {
  it("covers the known progress values, skipping the unknown negative ones", () => {
    expect(progressRange(new Float32Array([-1, -1, 0.25, 0.5, 0.375]))).toEqual(
      [0.25, 0.5],
    );
    expect(progressRange(new Float32Array([-1, -1]))).toEqual([0, 1]);
  });
});
