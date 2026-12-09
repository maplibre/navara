// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import * as datum from "./datum";
import { sampleRasters } from "./rasters";

vi.mock("./datum", async (importOriginal) => {
  const original = await importOriginal<typeof datum>();
  return { ...original, cellCenter: vi.fn(original.cellCenter) };
});

describe("sampleRasters", () => {
  it("places no cell center without terrain or a sea level", async () => {
    vi.mocked(datum.cellCenter).mockClear();
    await sampleRasters(
      {
        source: "levels",
        width: 2,
        height: 2,
        x0: 139.00005,
        y0: 35.00005,
        dx: 1e-4,
        dy: 1e-4,
        times: [0],
        step: () => ({ levels: [1, 2, 3, 4], fields: {} }),
      },
      { output: new Map(), datum: new datum.Ellipsoid() },
    );
    expect(datum.cellCenter).not.toHaveBeenCalled();
  });
});
