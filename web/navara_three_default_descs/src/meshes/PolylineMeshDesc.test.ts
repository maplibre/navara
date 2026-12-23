import type ThreeView from "@navaramap/three";
import type { LatLngHeight, ViewContext } from "@navaramap/three";
import type { BufferGeometry, Mesh } from "three";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PolylineMeshDesc, type PolylineMeshConfig } from "./PolylineMeshDesc";

/** Base props the last mounted polyline enhancer holds. */
const enhancer = vi.hoisted(() => ({
  base: {} as Record<string, unknown>,
  /** `update()` calls since the last mount. */
  updates: 0,
}));
/** Calls to the stubbed `packLineGradient`. */
const packCalls = vi.hoisted(() => ({ count: 0 }));
/** The materials the geometry builder was called with. */
const builtMaterials = vi.hoisted(() => [] as Record<string, unknown>[]);

// Importing the real @navaramap/three touches WASM at module load. The base
// class is stubbed down to what the desc calls, and the WASM geometry builder
// to its contract: `undefined` below two distinct positions.
vi.mock("@navaramap/three", async () => {
  const { InstancedBufferGeometry, Matrix4, Mesh, Vector3 } =
    await import("three");
  class MeshDescWithSelectiveEffect {
    readonly id = "polyline-test";
    protected _instance?: Mesh;
    protected _effectIds: string[];
    constructor(
      protected view: unknown,
      protected ctx: unknown,
      config: { effectIds?: string[] },
    ) {
      this._effectIds = config.effectIds ?? [];
    }
    get raw() {
      return this._instance;
    }
    onCreate() {
      this._instance = (this as unknown as { createMesh(): Mesh }).createMesh();
    }
    composeTransform() {
      return new Matrix4();
    }
    emit() {}
    onUpdateConfig() {}
    onDestroy() {
      this._instance = undefined;
    }
  }
  return {
    MeshDescWithSelectiveEffect,
    DrapedMesh: class DrapedMesh extends Mesh {},
    SOLID_DASH_ROW: 0,
    // Validated like the real one, packed into what a test can read back.
    packLineGradient: (stops: { progress: number }[]) => {
      packCalls.count++;
      if (stops.some((s) => !(s.progress >= 0 && s.progress <= 1))) {
        throw new RangeError("gradient: progress outside [0, 1]");
      }
      return stops.length === 0
        ? undefined
        : { count: stops.length, progress: stops.map((s) => s.progress) };
    },
    geodeticToVector3: (p: LatLngHeight) => new Vector3(p.lng, p.lat, p.height),
    vector3ToGeodetic: (v: InstanceType<typeof Vector3>) => ({
      lng: v.x,
      lat: v.y,
      height: v.z,
    }),
    polylineGroundVolume: (range: { min: number; max: number }) => [
      range.min - 1,
      range.max + 1,
    ],
    setupRTECallback: () => () => {},
    // Only the segment count, which the desc sizes its batch ids by.
    createVolumeLineGeometry: (built: { startHigh: Float32Array }) => {
      const geometry = new InstancedBufferGeometry();
      geometry.instanceCount = built.startHigh.length / 3;
      return geometry;
    },
    createLineSegmentTextureReleasedOnUpload: () => ({ dispose: () => {} }),
    createPolylineMaterialEnhancer: () => ({
      mount: (props: { base: Record<string, unknown> }) => {
        enhancer.base = { ...props.base };
        enhancer.updates = 0;
      },
      update: (props: { base: Record<string, unknown> }) => {
        Object.assign(enhancer.base, props.base);
        enhancer.updates++;
      },
      states: () => ({}),
      mutates: () => ({
        updateUniforms: () => {},
        updateRteUniforms: () => {},
      }),
      programCacheKey: () => "",
      transformShader: () => {},
    }),
    buildPolylineGeometry: (
      ring: Float64Array,
      _geocentric: boolean,
      _ring: boolean,
      material: Record<string, unknown>,
    ) => {
      builtMaterials.push(material);
      if (ring.length === 0) return undefined;
      let distinct = 1;
      for (let i = 3; i < ring.length; i += 3) {
        if (
          ring[i] !== ring[i - 3] ||
          ring[i + 1] !== ring[i - 2] ||
          ring[i + 2] !== ring[i - 1]
        ) {
          distinct++;
        }
      }
      if (distinct < 2) return undefined;
      const segments = distinct - 1;
      const vec3 = () => new Float32Array(segments * 3);
      const vec4 = () => new Float32Array(segments * 4);
      return {
        position: new Float32Array(24),
        startHigh: vec3(),
        startLow: vec3(),
        endHigh: vec3(),
        endLow: vec3(),
        startNormalAndLengthHigh: vec4(),
        endNormalAndSegmentLength: vec4(),
        rightNormalAndLineLength: vec4(),
        indices: new Uint32Array(36),
        extent: { west: 0, south: 0, east: 1, north: 1 },
        lineSegments: new Float32Array(segments * 12),
        // Stand-in progress whose size tells the lines apart.
        lineProgress: new Float32Array(segments * 2).fill(distinct),
        // A stand-in length that tells the lines apart.
        lineLength: segments * 100,
      };
    },
  };
});

const A = { lng: 139, lat: 35, height: 0 };
const B = { lng: 139.1, lat: 35.1, height: 0 };
const C = { lng: 139.2, lat: 35, height: 0 };

const unobserve = vi.fn();
const view = {
  sampleTerrainHeightRange: () => ({ min: 10, max: 20 }),
  observeTerrainHeightRange: vi.fn(() => unobserve),
} as unknown as ThreeView;

const ctxMethods = {
  genGlobalBatchId: vi.fn(() => 7),
  registerPickableMesh: vi.fn(),
  unregisterPickableMesh: vi.fn(),
  registerLineDash: vi.fn(() => 0),
  releaseLineDash: vi.fn(),
  applyShadowMaterial: vi.fn(),
  removeShadowMaterial: vi.fn(),
  emit: vi.fn(),
  selectiveEffectRegistry: { computeMask: () => 0 },
  getRenderer: () => ({ capabilities: { maxTextureSize: 2048 } }),
};
// The desc reads a dozen `get*Uniform()`s it only hands to the enhancer.
const ctx = new Proxy(ctxMethods, {
  get: (target, key) =>
    key in target
      ? target[key as keyof typeof target]
      : () => ({ value: null }),
}) as unknown as ViewContext;

beforeEach(() => {
  vi.clearAllMocks();
  builtMaterials.length = 0;
});

const create = (polyline: PolylineMeshConfig["polyline"]) => {
  const desc = new PolylineMeshDesc(view, ctx, { polyline, pickable: true });
  desc.onCreate();
  return desc;
};

const meshOf = (desc: PolylineMeshDesc): Mesh => {
  const mesh = desc.raw;
  if (!mesh) throw new Error("no instance");
  return mesh as Mesh;
};

/** Three.js draws an indexed geometry only, and this one draws no index. */
const drawsNothing = (geometry: BufferGeometry) =>
  geometry.index === null && Object.keys(geometry.attributes).length === 0;

describe("PolylineMeshDesc empty line", () => {
  it.each([
    ["no positions", []],
    ["one position", [A]],
    ["the same position twice", [A, { ...A }]],
  ])("creates an empty line from %s", (_, positions) => {
    const desc = create({ positions, clampToGround: false });
    expect(drawsNothing(meshOf(desc).geometry)).toBe(true);
  });

  it("creates an empty line from an empty GeoJSON line", () => {
    const desc = create({ geojson: { type: "LineString", coordinates: [] } });
    expect(drawsNothing(meshOf(desc).geometry)).toBe(true);
  });

  it("keeps the mesh and its picking from a line to an empty line and back", () => {
    const desc = create({ positions: [A, B], clampToGround: false });
    const mesh = meshOf(desc);
    expect(drawsNothing(mesh.geometry)).toBe(false);
    const lineGeometry = mesh.geometry;
    const disposeLine = vi.spyOn(lineGeometry, "dispose");

    desc.onUpdateConfig({ polyline: { positions: [] } });
    expect(desc.raw).toBe(mesh);
    expect(drawsNothing(mesh.geometry)).toBe(true);
    expect(disposeLine).toHaveBeenCalled();

    const emptyGeometry = mesh.geometry;
    const disposeEmpty = vi.spyOn(emptyGeometry, "dispose");
    desc.onUpdateConfig({ polyline: { positions: [A] } });
    desc.onUpdateConfig({ polyline: { positions: [B] } });
    // A line that stays empty keeps its geometry.
    expect(mesh.geometry).toBe(emptyGeometry);
    expect(disposeEmpty).not.toHaveBeenCalled();

    desc.onUpdateConfig({ polyline: { positions: [A, B, C] } });
    expect(disposeEmpty).toHaveBeenCalled();
    expect(desc.raw).toBe(mesh);
    expect(drawsNothing(mesh.geometry)).toBe(false);
    expect(mesh.geometry.getAttribute("attrBatchId").getX(0)).toBe(7);

    expect(desc.batchId).toBe(7);
    expect(ctxMethods.genGlobalBatchId).toHaveBeenCalledTimes(1);
    expect(ctxMethods.registerPickableMesh).toHaveBeenCalledTimes(1);
    expect(ctxMethods.registerPickableMesh).toHaveBeenCalledWith(desc.id, mesh);
    expect(ctxMethods.unregisterPickableMesh).not.toHaveBeenCalled();
  });

  it("stops watching the ground while a clamped line is empty", () => {
    const desc = create({ positions: [], clampToGround: true });
    expect(drawsNothing(meshOf(desc).geometry)).toBe(true);
    expect(view.observeTerrainHeightRange).not.toHaveBeenCalled();
    expect(enhancer.base.minMaxHeight).toEqual([0, 0]);
    expect(enhancer.base.groundHeightRange).toEqual([0, 0]);

    desc.onUpdateConfig({ polyline: { positions: [A, B] } });
    expect(view.observeTerrainHeightRange).toHaveBeenCalledTimes(1);
    expect(enhancer.base.minMaxHeight).toEqual([9, 21]);
    expect(enhancer.base.groundHeightRange).toEqual([10, 20]);

    desc.onUpdateConfig({ polyline: { positions: [B] } });
    expect(unobserve).toHaveBeenCalledTimes(1);
    expect(enhancer.base.minMaxHeight).toEqual([0, 0]);
    expect(drawsNothing(meshOf(desc).geometry)).toBe(true);
  });

  it("restyles and destroys an empty line", () => {
    const desc = create({ positions: [], clampToGround: true });
    desc.onUpdateConfig({ polyline: { width: 4, dashArray: [2, 1] } });
    expect(enhancer.base.width).toBe(4);
    desc.onDestroy();
    expect(ctxMethods.unregisterPickableMesh).toHaveBeenCalledWith(
      "polyline-test",
    );
  });

  it.each([
    ["no positions", []],
    ["one position", [A]],
    ["the same position twice", [A, { ...A }]],
  ])("returns no coordinates for an empty line from %s", (_, positions) => {
    const desc = create({ positions });
    expect(desc.toGeoJSON()).toEqual({ type: "LineString", coordinates: [] });
  });

  it("requests the globe normal only while a line shades with it", () => {
    const desc = create({ positions: [A], useGroundNormals: true });
    expect(desc.getRequiredBuffers()).toEqual([]);

    desc.onUpdateConfig({ polyline: { positions: [A, B] } });
    expect(desc.getRequiredBuffers()).toEqual(["globeNormal"]);
    expect(ctxMethods.emit).toHaveBeenCalledTimes(1);
    expect(ctxMethods.emit).toHaveBeenCalledWith("gbufferRequirementsChanged");

    desc.onUpdateConfig({ polyline: { positions: [B] } });
    expect(desc.getRequiredBuffers()).toEqual([]);
    expect(ctxMethods.emit).toHaveBeenCalledTimes(2);

    desc.onUpdateConfig({ polyline: { positions: [A] } });
    expect(ctxMethods.emit).toHaveBeenCalledTimes(2);
  });

  it("keeps throwing on a configuration error and leaves the line as it was", () => {
    expect(() => create(undefined)).toThrow(/configuration is required/);
    expect(() => create({ positions: [[A, B], [C]] })).toThrow(/single line/);

    const desc = create({ positions: [A, B], clampToGround: false });
    const geometry = meshOf(desc).geometry;
    expect(() =>
      desc.onUpdateConfig({ polyline: { positions: [[A, B], [C]] } }),
    ).toThrow(/single line/);
    expect(meshOf(desc).geometry).toBe(geometry);
  });
});

describe("PolylineMeshDesc gradient", () => {
  const stops = [
    { progress: 0, color: { toHex: () => 0xff4f9a }, opacity: 0 },
    { progress: 1, color: { toHex: () => 0xff4f9a } },
  ] as unknown as NonNullable<
    NonNullable<PolylineMeshConfig["polyline"]>["gradient"]
  >;

  /** The `nvr_lineProgress` attribute of the desc's current geometry. */
  const lineProgressOf = (desc: PolylineMeshDesc) =>
    (meshOf(desc).geometry as BufferGeometry).getAttribute("nvr_lineProgress");

  it("hands the gradient to the material and the progress to the geometry", () => {
    const desc = create({ positions: [A, B], gradient: stops });
    expect(enhancer.base.gradient).toMatchObject({ count: 2 });
    expect(enhancer.base).not.toHaveProperty("lineLength");
    expect(builtMaterials[builtMaterials.length - 1]).not.toHaveProperty(
      "gradient",
    );
    expect(lineProgressOf(desc).itemSize).toBe(2);
    expect(lineProgressOf(desc).array[0]).toBe(2);

    // A new line brings its own progress and keeps the gradient.
    desc.onUpdateConfig({ polyline: { positions: [A, B, C] } });
    expect(lineProgressOf(desc).array[0]).toBe(3);
    expect(enhancer.base.gradient).toMatchObject({ count: 2 });

    // A style change keeps the gradient without rebuilding the line.
    const geometry = meshOf(desc).geometry;
    desc.onUpdateConfig({ polyline: { width: 3 } });
    expect(enhancer.base.gradient).toMatchObject({ count: 2 });
    expect(meshOf(desc).geometry).toBe(geometry);

    desc.onUpdateConfig({ polyline: { gradient: [] } });
    expect(enhancer.base.gradient).toBeNull();
  });

  it("puts the progress on the geometry only once the line has a gradient", () => {
    const desc = create({ positions: [A, B] });
    expect(lineProgressOf(desc)).toBeUndefined();
    expect(enhancer.base.gradientMaxWidth).toBe(2048);

    // A gradient set later needs no new geometry.
    const geometry = meshOf(desc).geometry;
    desc.onUpdateConfig({ polyline: { gradient: stops } });
    expect(meshOf(desc).geometry).toBe(geometry);
    expect(lineProgressOf(desc).array[0]).toBe(2);

    // A new line keeps it while the gradient stays.
    desc.onUpdateConfig({ polyline: { positions: [A, B, C] } });
    expect(lineProgressOf(desc).array[0]).toBe(3);
  });

  it("updates the material once per positions update", () => {
    // A clamped line also updates it when it watches the new ground.
    const desc = create({
      positions: [A, B],
      gradient: stops,
      clampToGround: false,
    });
    desc.onUpdateConfig({ polyline: { positions: [A, B, C] } });
    expect(enhancer.updates).toBe(1);
  });

  it("packs the gradient only when a patch sets it", () => {
    const desc = create({ positions: [A, B], gradient: stops });
    const packed = enhancer.base.gradient;
    packCalls.count = 0;

    desc.onUpdateConfig({ polyline: { width: 3, positions: [A, C] } });
    expect(packCalls.count).toBe(0);
    expect(enhancer.base.gradient).toBe(packed);

    desc.onUpdateConfig({ polyline: { gradient: stops.slice(1) } });
    expect(packCalls.count).toBe(1);
    expect(enhancer.base.gradient).toMatchObject({ count: 1 });
  });

  it("exposes the length the builder measured, the one progress is measured on", () => {
    const desc = create({ positions: [A, B], gradient: stops });
    expect(desc.lineLength).toBe(100);

    desc.onUpdateConfig({ polyline: { positions: [A, B, C] } });
    expect(desc.lineLength).toBe(200);

    // A style change keeps the line, and its length.
    desc.onUpdateConfig({ polyline: { width: 4 } });
    expect(desc.lineLength).toBe(200);
  });

  it("takes no length from an empty line", () => {
    const desc = create({ positions: [A, B], gradient: stops });
    desc.onUpdateConfig({ polyline: { positions: [A] } });
    expect(desc.lineLength).toBe(0);
  });

  it("rejects a gradient and leaves the line as it was", () => {
    const bad = [{ ...stops[0], progress: 2 }];
    expect(() =>
      create({ positions: [A, B], gradient: bad, clampToGround: true }),
    ).toThrow(RangeError);
    expect(view.observeTerrainHeightRange).not.toHaveBeenCalled();

    const desc = create({ positions: [A, B], gradient: stops });
    const geometry = meshOf(desc).geometry;
    expect(() =>
      desc.onUpdateConfig({
        polyline: { positions: [A, B, C], gradient: bad },
      }),
    ).toThrow(RangeError);
    expect(meshOf(desc).geometry).toBe(geometry);
    expect(enhancer.base.gradient).toMatchObject({ count: 2 });
    expect(desc.lineLength).toBe(100);
  });
});
