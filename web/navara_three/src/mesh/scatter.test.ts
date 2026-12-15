import type {
  ScatterMaterial as NavaraScatterMaterial,
  ScatterMesh as NavaraScatterMesh,
} from "@navaramap/engine";
import {
  BufferAttribute,
  BufferGeometry,
  Group,
  InstancedMesh,
  type Material,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  ShaderLib,
  Vector3,
  type WebGLProgramParametersWithUniforms,
} from "three";
import invariant from "tiny-invariant";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { mockRenderer } from "../batchTexture/test-utils";
import type { EventContext } from "../event/context";
import { overrideMaterialsForMRT } from "../material/overrideMaterialsForMRT";
import type { Quality } from "../quality";

import { createScatterMesh, ScatterMesh } from "./scatter";

/** glTF loads by URL that a test resolves when it chooses. */
const gltfLoads = vi.hoisted(() => new Map<string, (gltf: unknown) => void>());
vi.mock("../loaders", () => ({
  createGltfLoader: () => ({
    loadAsync: (url: string) =>
      new Promise((resolve) => gltfLoads.set(url, resolve)),
  }),
}));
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

const WGS84_A = 6378137;
const SCREEN_HEIGHT = 800;

/** A model level of `triangles` triangles (all on one point: only the count
 * matters to the sort). */
const level = (triangles: number) => {
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    "position",
    new BufferAttribute(new Float32Array([0, 0, 0, 0, 1, 0, 1, 0, 0]), 3),
  );
  geometry.setIndex(new BufferAttribute(new Uint16Array(3 * triangles), 1));
  geometry.computeBoundingSphere();
  return {
    geometry,
    material: new MeshStandardMaterial(),
    matrix: new Matrix4(),
  };
};

const material = (quality: Quality) =>
  ({
    show: true,
    quality,
    size: 12,
    sizeVariation: 0,
    height: 0,
    wind: 0,
    dither: true,
    castShadow: false,
    receiveShadow: false,
  }) as unknown as NavaraScatterMaterial;

describe("ScatterMesh", () => {
  beforeAll(() => {
    // The scatter shader patches the G-buffer shaders.
    overrideMaterialsForMRT();
  });

  /** A layer of one two-level model (no impostor) and a camera that sees one
   * instance 350 px tall, in a fresh renderer: its own shared materials. */
  const setup = () => {
    // Two levels: 10 000 and 100 triangles, no impostor. The finer level
    // takes over at √(10 000 / 0.25) = 200 px in `ultra` and at
    // √(10 000 / 0.0625) = 400 px in `medium`.
    const fine = level(10_000);
    const coarse = level(100);
    const model = {
      levels: [[fine], [coarse]],
      height: 1,
      reach: 1,
      triangles: [10_000, 100],
      surface: { roughness: 1, metalness: 0 },
    };
    // On the equator at 0° (up is +X), looked at level from 6 m above its
    // foot, its 12 m drawn 350 px tall: the finer level in `ultra`, the
    // coarser in `medium`.
    const center = new Vector3(WGS84_A, 0, 0);
    const camera = new PerspectiveCamera(60, 1.5, 0.1, 10_000);
    const scale = 2 / ((1 / Math.tan(Math.PI / 6)) * SCREEN_HEIGHT);
    const depth = 12 / (350 * scale);
    camera.position.set(WGS84_A + 6, -depth, 0);
    camera.up.set(1, 0, 0);
    camera.lookAt(WGS84_A + 6, 0, 0);
    camera.updateMatrixWorld();
    const ctx = {
      buf: {},
      camera: { raw: camera },
      renderFlag: {},
      uniforms: {
        screenHeightPx: { value: SCREEN_HEIGHT },
        time: { value: 0 },
      },
      viewContext: {
        getRenderer: () => renderer,
        applyShadowMaterial: vi.fn(),
        removeShadowMaterial: vi.fn(),
      },
    } as unknown as EventContext;
    const renderer = mockRenderer();
    const event = (quality: Quality) =>
      ({ material: material(quality), active: true }) as NavaraScatterMesh;
    const tile = (quality: Quality = "ultra") =>
      new ScatterMesh(
        ctx,
        [{ model, impostor: undefined }],
        event(quality),
        "trees",
        {
          center,
          positions: new Float32Array(3),
          bearings: new Float32Array([0]),
          fadeOutMpp: new Float32Array([3.4e38]),
          featureIndices: new Uint32Array([0]),
          batchIds: new Uint32Array([0]),
        },
      );
    /** Instances each level draws, finest first. */
    const drawn = (t: ScatterMesh) => {
      t.updateMatrixWorld(true);
      const counts = [0, 0];
      t.traverse((o) => {
        if (!(o instanceof InstancedMesh)) return;
        const k = o.geometry.index === fine.geometry.index ? 0 : 1;
        counts[k] += o.count;
      });
      return counts;
    };

    /** Where the model's wind fades in (its shader's impostor edge). */
    const windFrom = (t: ScatterMesh) => {
      const mesh = t.children
        .flatMap((o) => o.children)
        .find((o): o is InstancedMesh => o instanceof InstancedMesh);
      invariant(mesh);
      const shader = {
        vertexShader: ShaderLib.standard.vertexShader,
        fragmentShader: ShaderLib.standard.fragmentShader,
        uniforms: { ...ShaderLib.standard.uniforms },
        defines: {},
      } as WebGLProgramParametersWithUniforms;
      (mesh.material as Material).onBeforeCompile(shader, renderer);
      expect(shader.vertexShader).toContain(
        "smoothstep(nvrScatterImpostorEdge, 1.5 * nvrScatterImpostorEdge, pixels)",
      );
      return (shader.uniforms.nvrScatterImpostorEdge as { value: number })
        .value;
    };
    return { tile, event, drawn, windFrom, ctx };
  };

  it("re-sorts every tile sharing a model once a quality update moved its edges, whichever tile the update reached", () => {
    const { tile, event, drawn, windFrom } = setup();
    const a = tile();
    const b = tile();
    expect(windFrom(a)).toBe(64);
    expect(drawn(a)).toEqual([1, 0]);
    expect(drawn(b)).toEqual([1, 0]);
    // The update reaches `a` first; `b`, not updated yet, shares the edges.
    a.updateInstances(event("medium"), undefined);
    expect(drawn(b)).toEqual([0, 1]);
    expect(drawn(a)).toEqual([0, 1]);
    expect(windFrom(b)).toBe(96);
    // Back to `ultra`, through `b` this time.
    b.updateInstances(event("ultra"), undefined);
    expect(drawn(a)).toEqual([1, 0]);
    expect(drawn(b)).toEqual([1, 0]);
  });

  it("draws every tile with the quality of the newest tile built, which carries the layer's material", () => {
    const { tile, drawn, windFrom } = setup();
    // A tile from before an update (its change event not applied yet)
    // builds the shared materials; a tile built after the update reuses them.
    const old = tile("ultra");
    const built = tile("medium");
    expect(drawn(built)).toEqual([0, 1]);
    expect(drawn(old)).toEqual([0, 1]);
    expect(windFrom(built)).toBe(96);
  });

  it("leaves the shared materials alone when a tile removed while loading resumes", async () => {
    const { windFrom, ctx } = setup();
    Object.assign(ctx, {
      buf: {
        removeF32: (data: Float32Array) => data,
        u32: (data: Uint32Array) => data,
      },
    });
    /** A tile event of one instance of model 0 of `models`. */
    const event = (quality: Quality, models: string[]) =>
      ({
        material: {
          ...material(quality),
          models: models.map((url) => ({ url })),
        },
        active: true,
        transform: { tx: WGS84_A, ty: 0, tz: 0 },
        geometry: {
          position: { data: new Float32Array(3) },
          batch_ids: { data: new Float32Array([0]) },
          bearings: { data: new Float32Array([0]) },
          scale_bands: { data: new Float32Array([0, Infinity]) },
          batch_index: { data: new Uint32Array([0]) },
        },
      }) as unknown as NavaraScatterMesh;
    const gltf = () => {
      const geometry = new BufferGeometry();
      geometry.setAttribute(
        "position",
        new BufferAttribute(new Float32Array([0, 0, 0, 0, 1, 0, 1, 0, 0]), 3),
      );
      const scene = new Group();
      scene.add(new Mesh(geometry, new MeshStandardMaterial()));
      return { scene, parser: { json: {}, associations: new Map() } };
    };
    // Built before an update to `medium`, then removed while it waits on a
    // model the update dropped.
    const removed = new AbortController();
    const old = createScatterMesh(
      ctx,
      event("ultra", ["tree.glb", "slow.glb"]),
      "trees",
      removed.signal,
    );
    removed.abort();
    const built = createScatterMesh(
      ctx,
      event("medium", ["tree.glb"]),
      "trees",
    );
    gltfLoads.get("tree.glb")?.(gltf());
    const tile = await built;
    invariant(tile);
    expect(windFrom(tile)).toBe(96);
    gltfLoads.get("slow.glb")?.(gltf());
    const resumed = await old;
    expect(windFrom(tile)).toBe(96);
    expect(resumed).toBeUndefined();
  });
});
