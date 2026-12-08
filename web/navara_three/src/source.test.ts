import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

import { Core, initSync } from "@navaramap/engine";
import { beforeAll, describe, expect, it } from "vitest";

import { Source } from "./source";

beforeAll(() => {
  const wasm = join(
    dirname(fileURLToPath(import.meta.url)),
    "../../wasm/navara_engine/navara_wasm_bg.wasm",
  );
  initSync({ module: readFileSync(wasm) });
});

// standard: MapLibre Style Spec sources geojson maxzoom (Navara's default is
// 12, where MapLibre's is 18)
// ref: https://maplibre.org/maplibre-style-spec/sources/#geojson-maxzoom
describe("geojson source maxZoom through the engine", () => {
  const data = { type: "FeatureCollection", features: [] };

  it("stores 12 by default, a fraction rounded down, and an update clamped to 24", () => {
    const core = new Core("geojson-max-zoom");
    core.addSource({ id: "plain", type: "geojson", data });
    core.addSource({ id: "fraction", type: "geojson", data, maxZoom: 14.5 });
    expect(core.getSourceDescription("plain").maxZoom).toBe(12);
    expect(core.getSourceDescription("fraction").maxZoom).toBe(14);

    new Source("plain", "geojson", core).update({
      type: "geojson",
      maxZoom: 30,
    });
    expect(core.getSourceDescription("plain").maxZoom).toBe(24);
    core.free();
  });
});
