import type { MotionBinding, MotionObject } from "@navaramap/three";
import { Temporal } from "temporal-polyfill";
import { describe, expect, it, vi } from "vitest";

vi.mock("@navaramap/three", async () => {
  const { MotionDesc } =
    await import("../../../../navara_three/src/core/MotionDesc");
  const { MeshHandle } =
    await import("../../../../navara_three/src/core/BaseHandle");
  const { toEpochMilliseconds } =
    await import("../../../../navara_core/src/timeInput");
  return {
    MeshHandle,
    MotionDesc,
    toEpochMilliseconds,
    packMovingObjects: () => {
      let disposed = false;
      return {
        positionAt: (_index: number, time: number) => {
          positionTimes.push(time);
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

const evaluation = vi.hoisted(() => ({ refuse: false }));
const positionTimes = vi.hoisted((): number[] => []);

vi.mock("./evaluation", () => ({
  MovingObjectEvaluation: class {
    uniforms = { nvr_moSamples: { value: null }, nvr_moTimeHigh: { value: 0 } };
    stateUniforms = {
      nvr_moState0: { value: null },
      nvr_moState1: { value: null },
    };
    constructor() {
      if (evaluation.refuse) throw new Error("no float render targets");
    }
    setTime(): void {}
    render(): void {}
    dispose(): void {}
  },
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

describe("SampledPositionMotionDesc times", () => {
  it("reads a Date, Unix ms and a Temporal instant as the same time, shown or asked for", () => {
    const ctx = {
      getRenderer: () => ({}),
      _getMeshes: () => [],
      requestUpdate: () => {},
    };
    const inputs = [
      new Date(500),
      500,
      Temporal.Instant.fromEpochMilliseconds(500),
    ];
    const desc = new SampledPositionMotionDesc({} as never, ctx as never, {
      id: "motion",
      sampledPositions: {
        objects: [{ id: "a", times: [0, 1000], positions: [0, 0, 0, 0, 0, 0] }],
        time: 0,
      },
    });
    desc.onCreate();
    positionTimes.length = 0;

    for (const time of inputs) {
      desc.onUpdateConfig({ sampledPositions: { time: 0 } });
      desc.onUpdateConfig({ sampledPositions: { time } });
      desc.getPosition("a");
      desc.getPosition("a", time);
    }

    expect(positionTimes).toEqual([500, 500, 500, 500, 500, 500]);
  });
});

describe("SampledPositionMotionDesc targets", () => {
  it("hands its targets the evaluated state and the heading, not the samples", () => {
    const bindMotion = vi.fn<(binding: MotionBinding | undefined) => void>();
    const mesh = new MeshHandle({ id: "target", bindMotion } as never);
    const ctx = { getRenderer: () => ({}), _getMeshes: () => [mesh] };
    const desc = new SampledPositionMotionDesc({} as never, ctx as never, {
      id: "motion",
      sampledPositions: {
        objects: [{ id: "a", times: [0, 1], positions: [0, 0, 0, 0, 0, 0] }],
      },
      targets: [mesh],
    });
    desc.onCreate();
    const binding = bindMotion.mock.lastCall?.[0];
    expect(Object.keys(binding?.shader.uniforms ?? {}).sort()).toEqual([
      "nvr_moFixedHeading",
      "nvr_moHeadingMode",
      "nvr_moState0",
      "nvr_moState1",
      "nvr_motionVisible",
    ]);
  });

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

  it("logs the evaluation's refusal and leaves its targets drawing their own children", () => {
    evaluation.refuse = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const bindMotion = vi.fn<(binding: MotionBinding | undefined) => void>();
      const mesh = new MeshHandle({ id: "target", bindMotion } as never);
      const ctx = { getRenderer: () => ({}), _getMeshes: () => [mesh] };
      const desc = new SampledPositionMotionDesc({} as never, ctx as never, {
        id: "motion",
        sampledPositions: {
          objects: [{ id: "a", times: [0, 1], positions: [0, 0, 0, 0, 0, 0] }],
        },
        targets: [mesh],
      });
      desc.onCreate();
      expect(error).toHaveBeenCalledOnce();
      expect(String(error.mock.calls[0][0])).toMatch(/no float render targets/);
      expect(bindMotion.mock.calls).toEqual([[undefined]]);
      expect(desc.getPosition("a")).toBeUndefined();
    } finally {
      evaluation.refuse = false;
      error.mockRestore();
    }
  });
});
