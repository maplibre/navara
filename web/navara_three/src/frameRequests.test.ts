/**
 * Which frames the view renders when something asks for a frame while one is
 * rendering: a descriptor's `update(time)` runs inside the render (the
 * `preRender` emit), and a request it makes there renders the next frame.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

import {
  MotionDesc,
  type MotionConfig,
  type MotionSource,
  type MotionUpdate,
} from "./core/MotionDesc";
import { MotionDescRegistry } from "./core/MotionDescRegistry";
import type { ViewContext } from "./core/ViewContext";
import { LayersManager } from "./layersManager";
import { initTestEngine } from "./test-utils/engine";

// The worker package spins up its pool at module load, which needs Node's
// `os`; these tests never reach it.
vi.mock("@navaramap/worker", () => ({}));

const { default: ThreeView } = await import("./index");
type View = InstanceType<typeof ThreeView>;

// `BaseDesc` generates its id in the engine WASM.
beforeAll(initTestEngine);

/**
 * A view running its frame loop with an engine that has nothing to update, as
 * under a still camera. Its render emits `preRender` and then calls
 * `duringRender`; `frame(time)` runs one tick, and `rendered` lists the times
 * of the ticks that rendered.
 */
const createView = (duringRender: (view: View) => void = () => undefined) => {
  let loop: ((time: number) => void) | undefined;
  const rendered: number[] = [];
  const view = Object.create(ThreeView.prototype) as View;
  const ctx = { _getMeshes: function* () {} } as unknown as ViewContext;
  const motion = new MotionDescRegistry(view, ctx);
  Object.assign(view, {
    events: {},
    onceEvents: {},
    _options: {},
    _disposed: false,
    _renderer: {
      info: { reset: () => undefined },
      setAnimationLoop: (callback: (time: number) => void) => {
        loop = callback;
      },
    },
    _renderFlag: { forceUpdate: false, animation: false },
    registries: { motion },
    layersManager: new LayersManager(),
    _update: () => false,
    _render: (time: number) => {
      rendered.push(time);
      view.emit("preRender", time);
      duringRender(view);
    },
    _dispatcher: { inFlight: () => 0 },
    _frameTick: 0,
    size: () => 0,
  });
  Object.defineProperty(view, "eventContext", { value: { updatedAt: 0 } });
  // A class field, so `Object.create` leaves it out.
  Object.assign(view, {
    forceUpdate: () => {
      (
        view as unknown as { _renderFlag: { forceUpdate: boolean } }
      )._renderFlag.forceUpdate = true;
    },
  });
  (view as unknown as { _startMainLoop(): void })._startMainLoop();
  return {
    view,
    rendered,
    motion,
    frames: (...times: number[]) => {
      for (const time of times) loop?.(time);
    },
  };
};

describe("a frame request made while a frame renders", () => {
  it("renders the next frame", () => {
    let ask = true;
    const { view, rendered, frames } = createView((v) => {
      if (ask) v.forceUpdate();
      ask = false;
    });
    view.forceUpdate();
    frames(0, 16, 32, 48);
    expect(rendered).toEqual([0, 16]);
  });

  it("draws a frame whose render threw again on the next tick", () => {
    let throws = true;
    const { view, rendered, frames } = createView(() => {
      if (!throws) return;
      throws = false;
      throw new Error("update failed");
    });
    view.forceUpdate();
    expect(() => frames(0)).toThrow("update failed");
    frames(16, 32);
    expect(rendered).toEqual([0, 16]);
  });

  it("draws no frame again after a throw when that frame was not requested", () => {
    const { view, rendered, frames } = createView(() => {
      throw new Error("update failed");
    });
    const flag = (view as unknown as { _renderFlag: { animation: boolean } })
      ._renderFlag;
    flag.animation = true;
    expect(() => frames(0)).toThrow("update failed");
    flag.animation = false;
    frames(16, 32);
    expect(rendered).toEqual([0]);
  });

  it("renders no further frame when nothing asks", () => {
    const { view, rendered, frames } = createView();
    view.forceUpdate();
    frames(0, 16, 32);
    expect(rendered).toEqual([0]);
  });

  it("keeps rendering while every frame asks, and stops on the frame after the requests stop", () => {
    let asking = true;
    const { view, rendered, frames } = createView((v) => {
      if (asking) v.forceUpdate();
    });
    view.forceUpdate();
    frames(0, 16, 32);
    asking = false;
    frames(48, 64, 80);
    expect(rendered).toEqual([0, 16, 32, 48]);
  });

  it("keeps a motion moving whose update(time) calls requestUpdate(), without view.animation", () => {
    const moves: number[] = [];
    let moving = true;
    class TickingMotionDesc extends MotionDesc<
      MotionConfig & { ticking?: object },
      MotionUpdate
    > {
      update(time: number): void {
        if (!moving) return;
        moves.push(time);
        this.requestUpdate();
      }
      protected createSource(): MotionSource | undefined {
        return undefined;
      }
      protected disposeSource(): void {}
    }
    const { view, rendered, motion, frames } = createView();
    motion.register("ticking", TickingMotionDesc);
    view.addMotion({ ticking: {} } as never);
    frames(0, 16, 32);
    moving = false;
    frames(48, 64, 80);
    expect(moves).toEqual([0, 16, 32]);
    expect(rendered).toEqual([0, 16, 32, 48]);
  });
});
