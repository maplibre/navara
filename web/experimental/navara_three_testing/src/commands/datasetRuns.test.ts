// run() of sweep, leak and pick-oracle against a fake page whose evaluate
// runs the callback in Node, against a fake probe on globalThis.
//
// Faults planted by hand, each caught here:
// | # | Fault                                                          | Caught by                                            |
// | - | -------------------------------------------------------------- | ---------------------------------------------------- |
// | 1 | sweep --ids not checked against page.datasets                   | sweep exits 2 naming an id the page does not have    |
// | 2 | leak ids not checked against page.datasets                      | leak exits 2 naming an id the page does not have     |
// | 3 | leak runs on a page that lists no datasets                      | leak exits 2 on a page that lists no datasets        |
// | 4 | pick-oracle lets a dataset's fetch error abort the run (exit 2) | pick-oracle keeps an earlier mismatch ...            |
// | 5 | pick-oracle pushes no verdict for a dataset whose fetch failed  | does not pass a run where a dataset's data ...      |
// | 6 | pick-oracle prints no row for a dataset whose fetch failed      | reports a dataset whose data cannot be fetched ...   |
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TilesetExpectations } from "../node/metadata.js";

import { runCommand } from "./index.js";

const fake = vi.hoisted(() => ({
  datasets: ["a", "b"] as string[] | undefined,
  selected: [] as string[],
  /** The `id` of the feature every grid click picks; row 1 is decoded. */
  pickedId: 99,
}));

vi.mock("../node/browser.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../node/browser.js")>()),
  launchBrowser: async () => ({ close: async () => {} }),
  openPage: async () => ({
    page: {
      on: () => {},
      // The callbacks only read globalThis.__navaraProbe.
      evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg),
    },
    errors: [],
    failedRequests: [],
    close: async () => {},
  }),
}));

vi.mock("./gridPicks.js", () => ({
  clickGridPicks: async () => new Map([[1, { batchId: 1, id: fake.pickedId }]]),
}));

vi.mock("../node/metadata.js", () => ({
  collectTilesetExpectations: async (
    url: string,
  ): Promise<TilesetExpectations> => {
    if (url.includes("/missing/")) {
      throw new Error(`HTTP 404 for ${url}`);
    }
    return {
      rows: [{ row: { id: 1 }, expected: {}, uri: "a.b3dm" }],
      entities: { tile: [], content: [], group: [] },
      gltf: [],
      skipped: [],
    };
  },
}));

const URL_FLAG = ["--url", "http://localhost:1/x.html"];

beforeEach(() => {
  fake.datasets = ["a", "b"];
  fake.selected = [];
  fake.pickedId = 99;
  const urls = [
    { id: "a", url: "http://data/a/tileset.json" },
    { id: "b", url: "http://data/missing/tileset.json" },
  ];
  (globalThis as Record<string, unknown>).__navaraProbe = {
    state: () => ({
      page: {
        datasets: fake.datasets,
        datasetUrls: fake.datasets ? urls : undefined,
        features: 0,
        asset: "",
        tileset: "",
        picked: "",
      },
      memory: {},
      errors: [],
    }),
    actions: {
      select: (id: string) => fake.selected.push(id),
      clear: () => {},
      setMaterial: () => {},
      settle: async () => true,
    },
  };
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "table").mockImplementation(() => {});
});
afterEach(() => {
  delete (globalThis as Record<string, unknown>).__navaraProbe;
  vi.restoreAllMocks();
});

const stderr = () =>
  (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .map((c) => c.join(" "))
    .join("\n");

describe("dataset ids", () => {
  it("sweep exits 2 naming an id the page does not have", async () => {
    const code = await runCommand([
      "sweep",
      ...URL_FLAG,
      "--ids",
      "a,zz",
      "--pick-grid",
      "0",
      "--race",
      "0",
    ]);
    expect(code).toBe(2);
    expect(stderr()).toMatch(/"zz"/);
    expect(fake.selected).toEqual([]);
  });

  it("leak exits 2 naming an id the page does not have", async () => {
    const code = await runCommand(["leak", ...URL_FLAG, "--cycles", "3", "zz"]);
    expect(code).toBe(2);
    expect(stderr()).toMatch(/"zz"/);
    expect(fake.selected).toEqual([]);
  });

  it("leak exits 2 on a page that lists no datasets", async () => {
    fake.datasets = undefined;
    const code = await runCommand(["leak", ...URL_FLAG, "--cycles", "3", "a"]);
    expect(code).toBe(2);
    expect(stderr()).toMatch(/datasets/);
    expect(fake.selected).toEqual([]);
  });
});

describe("pick-oracle per dataset", () => {
  it("keeps an earlier mismatch when a later dataset's data cannot be fetched", async () => {
    expect(await runCommand(["pick-oracle", ...URL_FLAG, "a", "b"])).toBe(1);
  });

  it("does not pass a run where a dataset's data cannot be fetched", async () => {
    fake.pickedId = 1;
    expect(await runCommand(["pick-oracle", ...URL_FLAG, "a"])).toBe(0);
    expect(await runCommand(["pick-oracle", ...URL_FLAG, "a", "b"])).toBe(2);
  });

  it("reports a dataset whose data cannot be fetched as not run", async () => {
    expect(await runCommand(["pick-oracle", ...URL_FLAG, "b"])).toBe(2);
    const lines = (
      console.log as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => /"id":"b".*"not run".*HTTP 404/.test(l))).toBe(
      true,
    );
  });
});
