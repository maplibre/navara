import type { MotionBinding, MotionObject } from "@navaramap/three";
import { describe, expect, it, vi } from "vitest";

vi.mock("@navaramap/three", async () => {
  const { MotionDesc } =
    await import("../../../../navara_three/src/core/MotionDesc");
  const { MeshHandle } =
    await import("../../../../navara_three/src/core/BaseHandle");
  return {
    MeshHandle,
    MotionDesc,
    packMovingObjects: () => {
      let disposed = false;
      return {
        positionAt: () => {
          // A freed set reads memory the WASM heap has handed to others.
          if (disposed) throw new Error("read after free");
          return { lng: 0, lat: 0, height: 0, heading: 0 };
        },
        dispose: () => {
          disposed = true;
        },
      };
    },
  };
});

vi.mock("./evaluation", () => ({
  MovingObjectEvaluation: class {
    uniforms = {};
    direct = false;
    setTime(): void {}
    render(): void {}
    dispose(): void {}
  },
  movingObjectCacheKey: () => "",
  movingObjectDefines: () => ({}),
}));

vi.mock(
  "@shaders/glsl/chunks/sampled_position_motion_pars_vertex.glsl",
  () => ({ default: "" }),
);

const { SampledPositionMotionDesc } = await import("./index");
const { MeshHandle } = await import("@navaramap/three");

describe("SampledPositionMotionDesc.getPosition", () => {
  it("answers nothing once the motion is deleted, without reading the freed samples", () => {
    const ctx = { getRenderer: () => ({}), _getMeshes: () => [] };
    const desc = new SampledPositionMotionDesc({} as never, ctx as never, {
      id: "motion",
      sampledPositions: {
        objects: [{ id: "a", times: [0, 1], positions: [0, 0, 0, 0, 0, 0] }],
        time: 0,
      },
    });
    desc.onCreate();
    expect(desc.getPosition("a")).toBeDefined();

    desc.onDestroy();
    expect(desc.getPosition("a")).toBeUndefined();
  });
});

describe("SampledPositionMotionDesc targets", () => {
  it("runs a new filter only on replacement objects and skips it on time updates", () => {
    const bindMotion = vi.fn<(binding: MotionBinding) => void>();
    const mesh = new MeshHandle({ id: "target", bindMotion } as never);
    const ctx = { getRenderer: () => ({}), _getMeshes: () => [mesh] };
    const object = (id: string) => ({
      id,
      times: [0, 1],
      positions: [0, 0, 0, 0, 0, 0],
    });
    const desc = new SampledPositionMotionDesc({} as never, ctx as never, {
      id: "motion",
      sampledPositions: { objects: [object("old")] },
      targets: [mesh],
    });
    desc.onCreate();

    const filter = vi.fn(({ id }: MotionObject) => id === "new");
    desc.onUpdateConfig({
      sampledPositions: { objects: [object("new")] },
      targets: [{ mesh, filter }],
    });
    expect(filter.mock.calls.map(([sample]) => sample.id)).toEqual(["new"]);
    expect(bindMotion).toHaveBeenCalledTimes(2);
    expect(Array.from(bindMotion.mock.lastCall?.[0].objects ?? [])).toEqual([
      0,
    ]);

    desc.onUpdateConfig({ sampledPositions: { time: 1 } });
    expect(filter).toHaveBeenCalledOnce();
    expect(bindMotion).toHaveBeenCalledTimes(2);
  });
});
