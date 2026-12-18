import { beforeAll, describe, expect, it, vi } from "vitest";

import type ThreeView from "../index";
import { initTestEngine } from "../test-utils/engine";

import { MeshHandle } from "./BaseHandle";
import type { MeshDesc } from "./MeshDesc";
import {
  MotionDesc,
  type MotionBinding,
  type MotionConfig,
  type MotionObject,
  type MotionSource,
  type MotionUpdate,
} from "./MotionDesc";
import type { ViewContext } from "./ViewContext";

// `BaseDesc` generates its id in the engine WASM.
beforeAll(initTestEngine);

/** A mesh descriptor that records what a motion hands it. */
class FakeTarget {
  destroyed = false;
  readonly bindings: (MotionBinding | undefined)[] = [];
  readonly checked: MotionBinding[] = [];
  /** What {@link checkMotion} throws, while set. */
  refusal?: string;
  /** What {@link bindMotion} throws for a binding, while set. */
  bindError?: string;
  constructor(readonly id: string) {}
  checkMotion(binding: MotionBinding): void {
    this.checked.push(binding);
    if (this.refusal) throw new Error(this.refusal);
  }
  bindMotion(binding: MotionBinding | undefined): void {
    if (binding && this.bindError) throw new Error(this.bindError);
    this.bindings.push(binding);
  }
  onDestroy(): void {
    this.destroyed = true;
  }
  get last(): MotionBinding | undefined {
    return this.bindings[this.bindings.length - 1];
  }
}

const KINDS = ["bus", "car", "bus", "walk"];

/** Moves four objects whose `kind` is {@link KINDS}; counts its sources. */
class TestMotionDesc extends MotionDesc<MotionConfig, MotionUpdate> {
  created = 0;
  kinds = KINDS;
  disposed: MotionSource[] = [];
  protected createSource(): MotionSource {
    this.created++;
    const generation = this.created;
    const kinds = this.kinds;
    return {
      shader: {
        vertex:
          "bool nvr_motionPose(int o, out vec3 h, out vec3 l, out mat3 a) { return true; }",
        uniforms: { nvr_generation: { value: generation } },
        defines: {},
        cacheKey: "test",
      },
      objects: Int32Array.from(kinds, (_, index) => index),
      object: (i) => ({
        id: `o${i}`,
        properties: { kind: kinds[i], vehicle: { kind: kinds[i] } },
      }),
    };
  }
  protected disposeSource(source: MotionSource): void {
    this.disposed.push(source);
  }
  rebuildNow(): void {
    this.rebuild();
  }
  replaceObjects(updates: MotionUpdate, kinds: string[]): void {
    this.updateMotionConfig(updates, () => {
      this.kinds = kinds;
    });
  }
}

/** A view context whose meshes are `meshes`. */
function setup() {
  const meshes: MeshHandle[] = [];
  const ctx = {
    _getMeshes: function* () {
      yield* meshes;
    },
  } as unknown as ViewContext;
  const addTarget = (id: string) => {
    const target = new FakeTarget(id);
    const handle = new MeshHandle(target as unknown as MeshDesc);
    meshes.push(handle);
    return { target, handle };
  };
  const motion = (config: MotionConfig) =>
    new TestMotionDesc({} as ThreeView, ctx, config);
  return { ctx, meshes, addTarget, motion };
}

const objectsOf = (binding: MotionBinding | undefined) =>
  binding ? Array.from(binding.objects) : undefined;

describe("MotionDesc targets", () => {
  it("hands each target the objects it selects, with the motion's GLSL", () => {
    const { addTarget, motion } = setup();
    const buses = addTarget("buses");
    const all = addTarget("all");
    const unfiltered = addTarget("unfiltered");
    const desc = motion({
      targets: [
        {
          mesh: buses.handle,
          filter: ({ properties }) => properties.kind === "bus",
        },
        all.handle,
        { mesh: unfiltered.handle },
      ],
    });
    desc.onCreate();

    expect(objectsOf(buses.target.last)).toEqual([0, 2]);
    expect(objectsOf(all.target.last)).toEqual([0, 1, 2, 3]);
    expect(objectsOf(unfiltered.target.last)).toEqual([0, 1, 2, 3]);
    const binding = buses.target.last;
    expect(binding?.motionId).toBe(desc.id);
    expect(binding?.object(2)).toEqual({
      id: "o2",
      properties: { kind: "bus", vehicle: { kind: "bus" } },
    });
    expect(binding?.shader.vertex).toContain("bool nvr_motion(");
    expect(binding?.shader.uniforms.nvr_generation.value).toBe(1);
  });

  it("filters nested properties in source order and reevaluates on a new filter or source", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const buses = vi.fn(({ properties }: MotionObject) => {
      const vehicle = properties.vehicle as { kind: string };
      return vehicle.kind === "bus";
    });
    const desc = motion({ targets: [{ mesh: handle, filter: buses }] });
    desc.onCreate();
    expect(objectsOf(target.last)).toEqual([0, 2]);
    expect(buses).toHaveBeenCalledTimes(4);

    desc.onUpdateConfig({ visible: false });
    desc.onUpdateConfig({ targets: [{ mesh: handle, filter: buses }] });
    expect(buses).toHaveBeenCalledTimes(4);
    expect(target.bindings).toHaveLength(1);

    desc.rebuildNow();
    expect(buses).toHaveBeenCalledTimes(8);
    expect(objectsOf(target.last)).toEqual([0, 2]);

    desc.onUpdateConfig({
      targets: [{ mesh: handle, filter: ({ id }) => id === "o3" }],
    });
    expect(objectsOf(target.last)).toEqual([3]);
  });

  it("binds a replacement predicate only against the replacement objects", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const desc = motion({ targets: [handle] });
    desc.onCreate();
    const filter = vi.fn(
      ({ properties }: MotionObject) => properties.kind === "train",
    );
    desc.replaceObjects({ targets: [{ mesh: handle, filter }] }, [
      "train",
      "tram",
    ]);
    expect(filter.mock.calls.map(([object]) => object.properties.kind)).toEqual(
      ["train", "tram"],
    );
    expect(objectsOf(target.last)).toEqual([0]);
    expect(target.bindings).toHaveLength(2);
  });

  it("keeps a target unbound if a predicate removes it during evaluation", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const desc = motion({ targets: [handle] });
    desc.onCreate();
    desc.onUpdateConfig({
      targets: [
        {
          mesh: handle,
          filter: ({ id }) => {
            if (id === "o0") desc.onUpdateConfig({ targets: [] });
            return true;
          },
        },
      ],
    });
    expect(target.bindings).toEqual([expect.anything(), undefined]);
  });

  it("moves all bindings to the new source when a filter resubmits equivalent targets during rebuild", () => {
    const { addTarget, motion } = setup();
    const first = addTarget("first");
    const second = addTarget("second");
    const desc = motion({});
    let rebuilding = false;
    const filter = () => {
      if (rebuilding) {
        rebuilding = false;
        desc.onUpdateConfig({ targets });
      }
      return true;
    };
    const targets = [{ mesh: first.handle, filter }, second.handle];
    desc.onUpdateConfig({ targets });
    desc.onCreate();

    rebuilding = true;
    desc.rebuildNow();
    expect(first.target.last?.shader.uniforms.nvr_generation.value).toBe(2);
    expect(second.target.last?.shader.uniforms.nvr_generation.value).toBe(2);
    expect(desc.disposed).toHaveLength(1);
  });

  it("skips a pending target deleted by another target's predicate", () => {
    const { addTarget, motion } = setup();
    const first = addTarget("first");
    const second = addTarget("second");
    const desc = motion({
      targets: [
        {
          mesh: first.handle,
          filter: () => {
            second.handle.delete();
            return true;
          },
        },
        second.handle,
      ],
    });
    desc.onCreate();
    expect(second.target.bindings).toEqual([]);
  });

  it("does not select objects when an untyped filter returns a promise", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const filter = (async () => false) as unknown as (
      object: MotionObject,
    ) => boolean;
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const desc = motion({ targets: [{ mesh: handle, filter }] });
      desc.onCreate();
      expect(objectsOf(target.last)).toEqual([]);
      expect(report).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("filter failed"),
        expect.any(TypeError),
      );
    } finally {
      report.mockRestore();
    }
  });

  it("binds an empty selection when a filter throws", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const error = new Error("filter failed");
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const desc = motion({
        targets: [
          {
            mesh: handle,
            filter: ({ id }) => {
              if (id === "o1") throw error;
              return true;
            },
          },
        ],
      });
      desc.onCreate();
      expect(objectsOf(target.last)).toEqual([]);
      expect(report).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("t"),
        error,
      );
    } finally {
      report.mockRestore();
    }
  });

  it("hides every object while the motion is not visible", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const desc = motion({ targets: [handle], visible: false });
    desc.onCreate();
    const visible = target.last?.shader.uniforms.nvr_motionVisible;
    expect(visible?.value).toBe(0);

    desc.onUpdateConfig({ visible: true });
    expect(visible?.value).toBe(1);
  });

  it("rebinds only the targets whose selection changed, and unbinds the ones left out", () => {
    const { addTarget, motion } = setup();
    const a = addTarget("a");
    const b = addTarget("b");
    const c = addTarget("c");
    const bus = ({ properties }: MotionObject) => properties.kind === "bus";
    const desc = motion({
      targets: [
        { mesh: a.handle, filter: bus },
        {
          mesh: b.handle,
          filter: ({ properties }) => properties.kind === "car",
        },
      ],
    });
    desc.onCreate();

    desc.onUpdateConfig({
      targets: [
        { mesh: a.handle, filter: bus },
        {
          mesh: c.handle,
          filter: ({ properties }) =>
            properties.kind === "walk" || properties.kind === "car",
        },
      ],
    });
    expect(a.target.bindings).toHaveLength(1);
    expect(b.target.bindings).toEqual([expect.anything(), undefined]);
    expect(objectsOf(c.target.last)).toEqual([1, 3]);

    desc.onUpdateConfig({
      targets: [
        {
          mesh: a.handle,
          filter: ({ properties }) => properties.kind === "walk",
        },
      ],
    });
    expect(objectsOf(a.target.last)).toEqual([3]);
    expect(c.target.last).toBeUndefined();
  });

  it("hands every target the new source on a rebuild, then frees the old one", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const desc = motion({ targets: [handle] });
    desc.onCreate();
    const first = target.last;

    desc.rebuildNow();
    expect(target.bindings).toHaveLength(2);
    expect(target.last?.shader.uniforms.nvr_generation.value).toBe(2);
    expect(desc.disposed).toHaveLength(1);
    expect(first?.shader.uniforms.nvr_generation.value).toBe(1);
  });

  it("returns every target to its own instances and frees the source when deleted", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const desc = motion({ targets: [handle] });
    desc.onCreate();

    desc.onDestroy();
    expect(target.bindings).toEqual([expect.anything(), undefined]);
    expect(desc.disposed).toHaveLength(1);
  });

  it("forgets a deleted target without calling into it", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const desc = motion({ targets: [handle] });
    desc.onCreate();

    handle.delete();
    desc.rebuildNow();
    desc.onDestroy();
    expect(target.bindings).toHaveLength(1);
    expect(target.checked).toHaveLength(1);
  });

  it("lets another motion take a target once the first one leaves it", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const first = motion({ targets: [handle] });
    first.onCreate();
    const second = motion({ targets: [handle] });
    expect(() => second.onCreate()).toThrow(/already moved by motion/);

    first.onUpdateConfig({ targets: [] });
    second.onCreate();
    expect(target.last?.motionId).toBe(second.id);
  });

  it("hands a target its minimumPixelSize, and rebinds it when only that changes", () => {
    const { addTarget, motion } = setup();
    const a = addTarget("a");
    const b = addTarget("b");
    const desc = motion({
      targets: [{ mesh: a.handle, minimumPixelSize: 12 }, b.handle],
    });
    desc.onCreate();
    expect(a.target.last?.minimumPixelSize).toBe(12);
    expect(b.target.last?.minimumPixelSize).toBeUndefined();

    desc.onUpdateConfig({
      targets: [{ mesh: a.handle, minimumPixelSize: 12 }, b.handle],
    });
    expect(a.target.bindings).toHaveLength(1);

    desc.onUpdateConfig({
      targets: [{ mesh: a.handle, minimumPixelSize: 4 }, b.handle],
    });
    expect(a.target.bindings).toHaveLength(2);
    expect(a.target.last?.minimumPixelSize).toBe(4);
    expect(b.target.bindings).toHaveLength(1);
  });

  it("refuses a minimumPixelSize that is not a number of pixels and changes nothing", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const desc = motion({ targets: [handle] });
    desc.onCreate();
    for (const minimumPixelSize of [-1, Number.NaN, Infinity]) {
      expect(() =>
        desc.onUpdateConfig({ targets: [{ mesh: handle, minimumPixelSize }] }),
      ).toThrow(/minimumPixelSize/);
    }
    expect(() =>
      motion({ targets: [{ mesh: handle, minimumPixelSize: -1 }] }).onCreate(),
    ).toThrow(/minimumPixelSize/);
    expect(target.bindings).toHaveLength(1);
  });

  it("refuses a target it cannot take and changes nothing", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const other = new MeshHandle(new FakeTarget("x") as unknown as MeshDesc);
    const desc = motion({ targets: [handle] });
    desc.onCreate();

    expect(() => desc.onUpdateConfig({ targets: [other] })).toThrow(
      /not a mesh of this view/,
    );
    expect(() => desc.onUpdateConfig({ targets: [handle, handle] })).toThrow(
      /listed twice/,
    );
    expect(target.bindings).toHaveLength(1);
    expect(target.last?.motionId).toBe(desc.id);
  });

  it("applies nothing of an update whose targets it refuses", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const other = new MeshHandle(new FakeTarget("x") as unknown as MeshDesc);
    const desc = motion({ targets: [handle] });
    desc.onCreate();

    expect(() =>
      desc.onUpdateConfig({ visible: false, targets: [other] }),
    ).toThrow(/not a mesh of this view/);
    expect(desc.visible).toBe(true);
    expect(target.last?.shader.uniforms.nvr_motionVisible.value).toBe(1);
  });

  it("refuses a mesh that cannot be moved", () => {
    const { meshes, motion } = setup();
    const plain = new MeshHandle({
      id: "plain",
      onDestroy: vi.fn(),
    } as unknown as MeshDesc);
    meshes.push(plain);
    expect(() => motion({ targets: [plain] }).onCreate()).toThrow(
      /cannot be moved by a motion/,
    );
  });

  it("checks each target with the binding it then hands it, filtering once", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const filter = vi.fn(() => true);
    motion({ targets: [{ mesh: handle, filter }] }).onCreate();
    expect(target.checked).toEqual([target.last]);
    expect(filter).toHaveBeenCalledTimes(KINDS.length);
  });

  it("throws a target's refusal on create, naming both, and binds nothing", () => {
    const { addTarget, motion } = setup();
    const good = addTarget("good");
    const bad = addTarget("bad");
    bad.target.refusal = "- it reads `modelMatrix`";
    const desc = motion({ targets: [good.handle, bad.handle] });
    expect(() => desc.onCreate()).toThrow(
      `Motion "${desc.id}" cannot move mesh "${bad.handle.id}":\n- it reads \`modelMatrix\``,
    );
    expect(good.target.bindings).toHaveLength(0);
    expect(bad.target.bindings).toHaveLength(0);
    expect(desc.disposed).toHaveLength(1);

    // Nothing holds the targets: another motion takes them.
    bad.target.refusal = undefined;
    motion({ targets: [good.handle, bad.handle] }).onCreate();
    expect(good.target.bindings).toHaveLength(1);
  });

  it("applies nothing of an update with a target that refuses", () => {
    const { addTarget, motion } = setup();
    const kept = addTarget("kept");
    const bad = addTarget("bad");
    bad.target.refusal = "- no";
    const desc = motion({ targets: [kept.handle] });
    desc.onCreate();

    expect(() =>
      desc.onUpdateConfig({ visible: false, targets: [bad.handle] }),
    ).toThrow(/cannot move mesh/);
    expect(desc.visible).toBe(true);
    expect(kept.target.bindings).toHaveLength(1);
    expect(kept.target.last?.motionId).toBe(desc.id);
    expect(bad.target.bindings).toHaveLength(0);

    // The refused mesh is free for another motion.
    bad.target.refusal = undefined;
    motion({ targets: [bad.handle] }).onCreate();
    expect(bad.target.bindings).toHaveLength(1);
  });

  it("warns of a target that refuses a rebuilt source and lets it go", () => {
    const error = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { addTarget, motion } = setup();
      const kept = addTarget("kept");
      const bad = addTarget("bad");
      const desc = motion({ targets: [kept.handle, bad.handle] });
      desc.onCreate();

      bad.target.refusal = "- no";
      desc.rebuildNow();
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0][0])).toMatch(
        new RegExp(`cannot move mesh "${bad.handle.id}"`),
      );
      expect(bad.target.last).toBeUndefined();
      expect(kept.target.last?.shader.uniforms.nvr_generation.value).toBe(2);

      // Its later rebuilds leave it alone.
      bad.target.refusal = undefined;
      desc.rebuildNow();
      expect(bad.target.bindings).toHaveLength(2);
    } finally {
      error.mockRestore();
    }
  });

  it("checks again for a new filter and a new source, and not for an unchanged target", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const desc = motion({ targets: [handle] });
    desc.onCreate();
    desc.onUpdateConfig({ targets: [handle] });
    expect(target.checked).toHaveLength(1);
    desc.onUpdateConfig({ targets: [{ mesh: handle, filter: () => true }] });
    expect(target.checked).toHaveLength(2);
    desc.rebuildNow();
    expect(target.checked).toHaveLength(3);
    expect(target.checked[2]).toBe(target.last);
  });

  it("checks nothing while it has no source", () => {
    const { addTarget, motion } = setup();
    const { target, handle } = addTarget("t");
    const desc = motion({ targets: [handle] });
    desc.kinds = [];
    vi.spyOn(
      desc as unknown as { createSource(): MotionSource | undefined },
      "createSource",
    ).mockReturnValue(undefined);
    desc.onCreate();
    expect(target.checked).toHaveLength(0);
  });

  it("warns of a refusal of an update that also replaces the objects, and drops that target", () => {
    const error = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { addTarget, motion } = setup();
      const kept = addTarget("kept");
      const bad = addTarget("bad");
      bad.target.refusal = "- no";
      const desc = motion({ targets: [kept.handle] });
      desc.onCreate();
      expect(() =>
        desc.replaceObjects({ targets: [kept.handle, bad.handle] }, ["train"]),
      ).not.toThrow();
      expect(error).toHaveBeenCalledTimes(1);
      expect(bad.target.bindings).toHaveLength(0);
      expect(objectsOf(kept.target.last)).toEqual([0]);
    } finally {
      error.mockRestore();
    }
  });

  it("lets go of a target whose bind throws, binding the others", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { addTarget, motion } = setup();
      const before = addTarget("before");
      const bad = addTarget("bad");
      const after = addTarget("after");
      bad.target.bindError = "draws 3 instances for 4 objects";
      const desc = motion({
        targets: [before.handle, bad.handle, after.handle],
      });
      expect(() => desc.onCreate()).not.toThrow();
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0][0])).toMatch(
        new RegExp(`dropped mesh "${bad.handle.id}"`),
      );
      expect(objectsOf(before.target.last)).toEqual([0, 1, 2, 3]);
      expect(objectsOf(after.target.last)).toEqual([0, 1, 2, 3]);
      expect(bad.target.last).toBeUndefined();

      // No motion keeps it, and later rebuilds leave it alone.
      desc.rebuildNow();
      expect(error).toHaveBeenCalledTimes(1);
      bad.target.bindError = undefined;
      motion({ targets: [bad.handle] }).onCreate();
      expect(objectsOf(bad.target.last)).toEqual([0, 1, 2, 3]);
    } finally {
      error.mockRestore();
    }
  });
});
