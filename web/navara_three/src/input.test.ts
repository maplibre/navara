import type { Core } from "@navaramap/engine";
import { Matrix4 } from "three";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registerInputEvents } from "./input";
import { TerrainSampleCache, type WorldPoint } from "./pick/terrainSample";

/** The gesture the engine tells for the fingers, as `Core.nextTouchGesture`. */
type Gesture = "pinch" | "spread" | "rotate" | "doubleSwipe" | "swipe";

function setup(
  zooms: boolean,
  getTerrainSample = vi.fn(() => ({
    point: [1, 2, 3] as WorldPoint | null,
  })),
) {
  // The engine: a programmatic move asks the held gesture for a sample,
  // and the next input carrying one takes it.
  const engine = { needsGestureSample: false };
  const input = vi.fn((event: object) => {
    if ("terrain_sample" in event) engine.needsGestureSample = false;
  });
  const gesture = { next: "spread" as Gesture | undefined };
  const nextTouchGesture = vi.fn(() => gesture.next);
  const needsGestureSample = vi.fn(() => engine.needsGestureSample);
  const element = document.createElement("div");
  // Reading the sample may block on a GPU readback.
  const dispose = registerInputEvents(
    { input, nextTouchGesture, needsGestureSample } as unknown as Core,
    element,
    getTerrainSample,
    () => true,
    () => zooms,
  );
  return {
    input,
    element,
    getTerrainSample,
    gesture,
    nextTouchGesture,
    engine,
    dispose,
  };
}

const finger = (clientX: number, identifier: number) => ({
  clientX,
  clientY: 10,
  identifier,
});

/** A touch event of the fingers at `x` (one per finger), the first `changed` of them changed. */
function touchEvent(type: string, x: number[], changed = 1): Event {
  const touches = x.map(finger);
  const event = new Event(type, { cancelable: true });
  Object.defineProperty(event, "touches", { value: touches });
  Object.defineProperty(event, "targetTouches", { value: touches });
  Object.defineProperty(event, "changedTouches", {
    value: touches.slice(0, changed),
  });
  return event;
}

const touchmove = (x: number[]) => touchEvent("touchmove", x);

describe("registerInputEvents", () => {
  let dispose: (() => void) | undefined;
  afterEach(() => dispose?.());

  it("sends the terrain sample with a wheel event that zooms", () => {
    const view = setup(true);
    dispose = view.dispose;
    view.element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    expect(view.getTerrainSample).toHaveBeenCalledTimes(1);
    expect(view.input).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "wheel",
        terrain_sample: { point: [1, 2, 3] },
      }),
    );
  });

  it("sends the terrain sample with a two-finger move the engine takes for a pinch", () => {
    for (const gesture of ["pinch", "spread"] as const) {
      const view = setup(true);
      view.gesture.next = gesture;
      view.element.dispatchEvent(touchmove([100, 200]));
      expect(view.nextTouchGesture).toHaveBeenCalledWith([
        { id: 0, x: 100, y: 10 },
        { id: 1, x: 200, y: 10 },
      ]);
      expect(view.getTerrainSample).toHaveBeenCalledTimes(1);
      expect(view.input).toHaveBeenCalledWith({
        type: "touchmove",
        x: 100,
        y: 10,
        id: 0,
        terrain_sample: { point: [1, 2, 3] },
      });
      view.dispose();
    }
  });

  it("does not measure for a tilt, a rotation or a two-finger swipe", () => {
    for (const gesture of ["rotate", "doubleSwipe", undefined] as const) {
      const view = setup(true);
      view.gesture.next = gesture;
      view.element.dispatchEvent(touchmove([100, 200]));
      expect(view.getTerrainSample).not.toHaveBeenCalled();
      expect(view.input).toHaveBeenCalledWith({
        type: "touchmove",
        x: 100,
        y: 10,
        id: 0,
      });
      view.dispose();
    }
  });

  it("does not measure for a one-finger move or a pinch that cannot zoom", () => {
    const one = setup(true);
    one.element.dispatchEvent(touchmove([100]));
    expect(one.getTerrainSample).not.toHaveBeenCalled();
    expect(one.input).toHaveBeenCalledWith({
      type: "touchmove",
      x: 100,
      y: 10,
      id: 0,
    });
    one.dispose();
    const view = setup(false);
    dispose = view.dispose;
    view.element.dispatchEvent(touchmove([100, 200]));
    expect(view.getTerrainSample).not.toHaveBeenCalled();
  });

  it("measures for the fingers that start a gesture, not for a finger added to it", () => {
    const view = setup(true);
    dispose = view.dispose;
    view.element.dispatchEvent(touchEvent("touchstart", [100, 200], 2));
    expect(view.getTerrainSample).toHaveBeenCalledTimes(1);
    expect(view.input).toHaveBeenCalledTimes(2);
    for (const [event] of view.input.mock.calls) {
      expect(event).toHaveProperty("terrain_sample", { point: [1, 2, 3] });
    }
    view.input.mockClear();
    view.element.dispatchEvent(touchEvent("touchstart", [100, 200, 300], 1));
    expect(view.getTerrainSample).toHaveBeenCalledTimes(1);
    expect(view.input.mock.calls[0][0]).not.toHaveProperty("terrain_sample");
  });

  it("measures for a gesture move only once the engine asks for it after a programmatic move", () => {
    const view = setup(true);
    dispose = view.dispose;
    view.element.dispatchEvent(new MouseEvent("mousedown", { button: 0 }));
    view.element.dispatchEvent(new MouseEvent("mousemove", { buttons: 1 }));
    expect(view.getTerrainSample).toHaveBeenCalledTimes(1);
    view.engine.needsGestureSample = true;
    view.element.dispatchEvent(new MouseEvent("mousemove", { buttons: 1 }));
    expect(view.getTerrainSample).toHaveBeenCalledTimes(2);
    expect(view.input).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "mousemove",
        terrain_sample: { point: [1, 2, 3] },
      }),
    );
    view.element.dispatchEvent(new MouseEvent("mousemove", { buttons: 1 }));
    expect(view.getTerrainSample).toHaveBeenCalledTimes(2);
    // A tilt move of two fingers, too.
    view.gesture.next = "doubleSwipe";
    view.element.dispatchEvent(touchmove([100, 200]));
    expect(view.getTerrainSample).toHaveBeenCalledTimes(2);
    view.engine.needsGestureSample = true;
    view.element.dispatchEvent(touchmove([100, 210]));
    expect(view.getTerrainSample).toHaveBeenCalledTimes(3);
  });

  it("sends the button that went up, not the last one that went down", () => {
    const view = setup(true);
    dispose = view.dispose;
    view.element.dispatchEvent(new MouseEvent("mousedown", { button: 0 }));
    view.element.dispatchEvent(new MouseEvent("mousedown", { button: 2 }));
    view.element.dispatchEvent(new MouseEvent("mouseup", { button: 0 }));
    expect(view.input).toHaveBeenLastCalledWith({ type: "mouseup", button: 0 });
  });

  it("counts the fingers on the canvas, not those elsewhere on the page", () => {
    const view = setup(true);
    dispose = view.dispose;
    // A finger rests elsewhere on the page; the first lands on the canvas.
    const event = new Event("touchstart", { cancelable: true });
    const canvas = finger(100, 1);
    Object.defineProperty(event, "touches", {
      value: [finger(500, 0), canvas],
    });
    Object.defineProperty(event, "targetTouches", { value: [canvas] });
    Object.defineProperty(event, "changedTouches", { value: [canvas] });
    view.element.dispatchEvent(event);
    expect(view.getTerrainSample).toHaveBeenCalledTimes(1);
    const move = new Event("touchmove", { cancelable: true });
    const fingers = [finger(100, 1), finger(200, 2)];
    Object.defineProperty(move, "touches", {
      value: [finger(500, 0), ...fingers],
    });
    Object.defineProperty(move, "targetTouches", { value: fingers });
    Object.defineProperty(move, "changedTouches", { value: fingers });
    view.element.dispatchEvent(move);
    expect(view.nextTouchGesture).toHaveBeenCalledWith([
      { id: 1, x: 100, y: 10 },
      { id: 2, x: 200, y: 10 },
    ]);
  });

  it("does not measure for a wheel event that cannot zoom", () => {
    // Zoom disabled, a flight or follow mode moving the camera.
    const view = setup(false);
    dispose = view.dispose;
    view.element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    expect(view.getTerrainSample).not.toHaveBeenCalled();
    const [event] = view.input.mock.calls[0];
    expect(event).toEqual({ type: "wheel", x: 0, y: -100 });
  });
});

describe("registerInputEvents with the terrain sample cache", () => {
  /**
   * The page's input handlers over a cache whose blocking readbacks are
   * counted, with a camera the test moves as the engine would.
   */
  function page() {
    let now = 0;
    const camera = new Matrix4();
    const inView = (d: number): WorldPoint =>
      new Matrix4()
        .makeTranslation(0, 0, -d)
        .premultiply(camera)
        .elements.slice(12, 15) as WorldPoint;
    const pickSync = vi.fn(() => inView(100));
    const cache = new TerrainSampleCache(
      pickSync,
      () => new Promise<WorldPoint | null>(() => {}),
      () => camera,
      { now: () => now },
    );
    const view = setup(
      true,
      vi.fn(() => cache.get()),
    );
    return {
      view,
      pickSync,
      frame: () => {
        now += 16;
      },
      /** A tilt step about the point 100 m ahead. */
      tilt: () =>
        camera.multiply(
          new Matrix4()
            .makeTranslation(0, 0, -100)
            .multiply(new Matrix4().makeRotationX(0.01))
            .multiply(new Matrix4().makeTranslation(0, 0, 100)),
        ),
      zoom: () => camera.multiply(new Matrix4().makeTranslation(0, 0, -1)),
      turn: () => camera.multiply(new Matrix4().makeRotationY(0.01)),
    };
  }

  it("blocks on no readback through 40 tilt moves, once for the pinch after them, once for a wheel after a turn", () => {
    const { view, pickSync, frame, tilt, zoom, turn } = page();
    view.element.dispatchEvent(touchEvent("touchstart", [100, 200], 2));
    expect(pickSync).toHaveBeenCalledTimes(1);

    view.gesture.next = "doubleSwipe";
    for (let move = 0; move < 40; move++) {
      view.element.dispatchEvent(touchmove([100, 200 + move]));
      tilt();
      frame();
    }
    expect(pickSync).toHaveBeenCalledTimes(1);

    view.gesture.next = "spread";
    for (let move = 0; move < 40; move++) {
      view.element.dispatchEvent(touchmove([100 - move, 240 + move]));
      zoom();
      frame();
    }
    expect(pickSync).toHaveBeenCalledTimes(2);

    turn();
    frame();
    for (let notch = 0; notch < 5; notch++) {
      view.element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
      zoom();
      frame();
    }
    expect(pickSync).toHaveBeenCalledTimes(3);
    view.dispose();
  });

  it("blocks once on the first tilt move after a setCamera during the gesture, then on none", () => {
    const { view, pickSync, frame, tilt, turn } = page();
    view.element.dispatchEvent(touchEvent("touchstart", [100, 200], 2));
    view.gesture.next = "doubleSwipe";
    for (let move = 0; move < 10; move++) {
      view.element.dispatchEvent(touchmove([100, 200 + move]));
      tilt();
      frame();
    }
    expect(pickSync).toHaveBeenCalledTimes(1);
    // setCamera takes the camera elsewhere; the engine asks for a sample.
    turn();
    view.engine.needsGestureSample = true;
    frame();
    for (let move = 0; move < 40; move++) {
      view.element.dispatchEvent(touchmove([100, 210 + move]));
      tilt();
      frame();
    }
    expect(pickSync).toHaveBeenCalledTimes(2);
    view.dispose();
  });
});
