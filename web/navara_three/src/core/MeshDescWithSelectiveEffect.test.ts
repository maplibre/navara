import { BoxGeometry, Mesh, MeshBasicMaterial, Scene } from "three";
import { beforeAll, describe, expect, it, vi } from "vitest";

import type ThreeView from "../index";
import { resolveGBufferOptions } from "../material";
import { initTestEngine } from "../test-utils/engine";

import type { MeshConfig, MeshUpdate } from "./MeshDesc";
import { MeshDescWithSelectiveEffect } from "./MeshDescWithSelectiveEffect";
import type { ViewContext } from "./ViewContext";

// `BaseDesc` generates its id in the engine WASM.
beforeAll(initTestEngine);

class TestMeshDesc extends MeshDescWithSelectiveEffect<
  MeshConfig,
  MeshUpdate,
  Mesh
> {
  createMesh() {
    return new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
  }
}

const create = () => {
  const scenes = {
    opaque: new Scene(),
    transparent: new Scene(),
    mrt: new Scene(),
    background: new Scene(),
    skyEnvMap: new Scene(),
    draped: new Scene(),
  };
  const ctx = {
    scenes,
    emit: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    applyShadowMaterial: vi.fn(),
    registerPickableMesh: vi.fn(),
    selectiveEffectRegistry: { slotCount: 0, computeMask: () => 0 },
  } as unknown as ViewContext;
  const view = {
    buffers: resolveGBufferOptions(),
    sampleTerrainHeight: vi.fn(() => undefined),
    observeTerrainHeightAt: vi.fn(() => () => {}),
  } as unknown as ThreeView;
  const desc = new TestMeshDesc(view, ctx, {});
  desc.onCreate();
  return { desc, scenes };
};

// test-floor: the pass does not depend on the G-buffers or the effects, so the
// case with neither covers the ones that turned them on.
describe("MeshDescWithSelectiveEffect pass", () => {
  it("renders in the MRT pass though no effect or G-buffer needs it", () => {
    const { desc, scenes } = create();
    expect(desc.raw?.parent).toBe(scenes.mrt);
  });
});
