import type { Core } from "@navaramap/engine";
import { afterEach, describe, expect, it, vi } from "vitest";

import { registerInputEvents } from "./input";

function setup(wheelZooms: boolean) {
  const input = vi.fn();
  const element = document.createElement("div");
  // Reading the distance may block on a GPU readback.
  const getTerrainDistance = vi.fn(() => ({ distance: 100, current: true }));
  const dispose = registerInputEvents(
    { input } as unknown as Core,
    element,
    getTerrainDistance,
    () => true,
    () => wheelZooms,
  );
  return { input, element, getTerrainDistance, dispose };
}

describe("registerInputEvents", () => {
  let dispose: (() => void) | undefined;
  afterEach(() => dispose?.());

  it("sends the terrain distance with a wheel event that zooms", () => {
    const view = setup(true);
    dispose = view.dispose;
    view.element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    expect(view.getTerrainDistance).toHaveBeenCalledTimes(1);
    expect(view.input).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "wheel",
        terrain_distance: 100,
        terrain_distance_current: true,
      }),
    );
  });

  it("does not measure for a wheel event that cannot zoom", () => {
    // Zoom disabled, a flight or follow mode moving the camera.
    const view = setup(false);
    dispose = view.dispose;
    view.element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    expect(view.getTerrainDistance).not.toHaveBeenCalled();
    const [event] = view.input.mock.calls[0];
    expect(event).toEqual({ type: "wheel", x: 0, y: -100 });
  });
});
