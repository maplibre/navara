import type { Core } from "@navaramap/engine";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registerInputEvents } from "./input";

function setup(wheelZooms: boolean) {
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
    () => wheelZooms,
  );
  return { input, element, getTerrainSample, dispose };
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
