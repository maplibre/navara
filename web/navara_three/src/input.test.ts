import type { Core } from "@navaramap/engine";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registerInputEvents } from "./input";

function setup(zooms: boolean) {
  const input = vi.fn();
  const element = document.createElement("div");
  // Reading the sample may block on a GPU readback.
  const getTerrainSample = vi.fn(() => ({
    point: [1, 2, 3] as [number, number, number],
  }));
  const dispose = registerInputEvents(
    { input } as unknown as Core,
    element,
    getTerrainSample,
    () => true,
    () => zooms,
  );
  return { input, element, getTerrainSample, dispose };
}

/** A touchmove of the fingers at `x` (one per finger), the first one moved. */
function touchmove(x: number[]): Event {
  const touches = x.map((clientX, identifier) => ({
    clientX,
    clientY: 10,
    identifier,
  }));
  const event = new Event("touchmove", { cancelable: true });
  Object.defineProperty(event, "touches", { value: touches });
  Object.defineProperty(event, "changedTouches", {
    value: touches.slice(0, 1),
  });
  return event;
}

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

  it("sends the terrain sample with a two-finger move that may pinch", () => {
    const view = setup(true);
    dispose = view.dispose;
    view.element.dispatchEvent(touchmove([100, 200]));
    expect(view.getTerrainSample).toHaveBeenCalledTimes(1);
    expect(view.input).toHaveBeenCalledWith({
      type: "touchmove",
      x: 100,
      y: 10,
      id: 0,
      terrain_sample: { point: [1, 2, 3] },
    });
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
