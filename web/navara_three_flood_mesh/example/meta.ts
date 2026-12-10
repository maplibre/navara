import type { DevPageMeta } from "../../navara_three/example/helpers/devPageMeta";

export default {
  covers: ["web/navara_three_flood_mesh/src/**"],
  lookFor:
    "The example plays each dataset's flood with its colorings, time slider and pick panel. `/probe.html` shows the synthetic series of `probeFixture.ts` straight down, colored by `kind` or `value`; `node example/probeCheck.mjs <origin>` compares its colors at the cell centers with sampleTimeSeriesFlood, checks that a coloring with `missing: null` leaves the cells without a value undrawn, and checks that deleting and adding the mesh gives its textures back.",
  params: {
    dataset: "dataset to show, a key of datasets.json (default: the first)",
    colorBy: "coloring to start with, a value of the coloring select",
    clouds: "`off` to start without clouds",
    showUnderground:
      "meters of terrain the water shows through (default: the dataset's, else 2)",
  },
  evidenceFor: [],
} satisfies DevPageMeta;
