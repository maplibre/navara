// Faults planted by hand in gridPicks.ts, each caught here: clicking points
// under a panel that covers the canvas.
import { describe, expect, it } from "vitest";

import { clickGridPicks } from "./gridPicks.js";

/**
 * A 1000 x 500 canvas with a panel over its top-right 256 x 200 px; every
 * click on the canvas picks a feature numbered by the click.
 */
function fakePage() {
  const clicks: [number, number][] = [];
  const underPanel = (x: number, y: number) => x >= 744 && y < 200;
  const page = {
    locator: () => ({
      first: () => ({
        boundingBox: async () => ({ x: 0, y: 0, width: 1000, height: 500 }),
      }),
    }),
    evaluate: async (_fn: unknown, arg?: { x: number; y: number }) =>
      arg
        ? !underPanel(arg.x, arg.y)
        : JSON.stringify({ batchId: clicks.length }),
    mouse: {
      click: async (x: number, y: number) => {
        clicks.push([x, y]);
      },
    },
    waitForTimeout: async () => {},
  };
  return { page, clicks, underPanel };
}

describe("clickGridPicks", () => {
  it("clicks only where the canvas is on top", async () => {
    const { page, clicks, underPanel } = fakePage();
    const seen = await clickGridPicks(page as never, 9, 4);
    expect(clicks.some(([x, y]) => underPanel(x, y))).toBe(false);
    // 2 of 9 columns (x 800, 900) x 1 row (y 100) lie under the panel.
    expect(clicks).toHaveLength(9 * 4 - 2);
    expect(seen.size).toBe(clicks.length);
  });
});
