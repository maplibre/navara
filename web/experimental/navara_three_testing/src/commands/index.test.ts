// Faults planted by hand, each caught here: runCommand exiting 1 for an
// exception or an unknown command; bench checking --out, sweep --url,
// pick-oracle and leak their dataset ids, and leak --cycles only after
// launching the browser (the mock counts launches); bench, gpu-time or
// shader-sweep opening a page without refuseDevWasm, or with it under
// --allow-dev; gpu-time, shader-sweep, sweep and ab-visual reading a bad
// --rounds, --frames, --converge, --scale, --race, --limit or --repeats, or
// repeated variant names, only after launching. The rest of the wiring inside each run() (pushing a row's
// verdict, charging problems to a dataset) needs a browser and is not
// covered by a planted fault.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { COMMANDS, formatHelp, runCommand } from "./index.js";

const cases = (file: string) =>
  fileURLToPath(new URL(`../../examples/cases/${file}`, import.meta.url));
const SCENARIO = cases("fuji-to-tokyo.scenario.json");
const UNUSED = path.join(tmpdir(), "navara-testing-unused");
const GPU = ["--cases", cases("gpu-cases.json"), "--variants", "a=1"];
const SHADER = [
  "--url",
  "http://localhost:1/x.html",
  "--configs",
  fileURLToPath(
    new URL(
      "../../skills/navara-shader-quality/references/clouds-sweep.json",
      import.meta.url,
    ),
  ),
  "--out",
  UNUSED,
];
const AB = [
  "--cases",
  cases("ab-cases.json"),
  "--variants",
  "a=1,b=2",
  "--out",
  UNUSED,
];

// No test reaches a real browser: a usage error must stop a command before
// it launches one, and with `launched.fake` the launch succeeds and the
// first openPage records its options and stops the command.
const launched = vi.hoisted(() => ({
  count: 0,
  fake: false,
  openOptions: [] as unknown[],
}));
vi.mock("../node/browser.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../node/browser.js")>()),
  launchBrowser: async () => {
    launched.count++;
    if (!launched.fake) throw new Error("launchBrowser called");
    return { close: async () => {} };
  },
  openPage: async (_browser: unknown, _url: string, options: unknown) => {
    launched.openOptions.push(options ?? {});
    throw new Error("openPage called");
  },
}));

describe("command help", () => {
  it.each(Object.keys(COMMANDS))(
    "%s describes every option of its usage line",
    (name) => {
      const help = formatHelp(name);
      const flags = COMMANDS[name].usage.match(/--[a-z-]+/g) ?? [];
      for (const flag of flags) expect(help).toContain(`  ${flag}`);
      expect(help).toContain("--channel");
      expect(help).toContain("Exit codes");
    },
  );

  it("lists every command without a name", () => {
    const help = formatHelp();
    for (const name of Object.keys(COMMANDS)) expect(help).toContain(name);
  });
});

describe("exit codes", () => {
  beforeEach(() => {
    launched.count = 0;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The exit code of `args`, which must not have launched a browser. */
  const exit = async (args: string[]) => {
    const code = await runCommand(args);
    expect(launched.count).toBe(0);
    return code;
  };

  it("exits 0 for help", async () => {
    expect(await exit([])).toBe(0);
    expect(await exit(["--help"])).toBe(0);
    expect(await exit(["sweep", "--help"])).toBe(0);
  });

  it("exits 2 for an unknown command", async () => {
    expect(await exit(["swep"])).toBe(2);
  });

  it.each(Object.keys(COMMANDS))(
    "%s exits 2 for an unknown option",
    async (name) => {
      expect(await exit([name, "--bogus"])).toBe(2);
    },
  );

  it.each([
    ["sweep", []],
    ["pick-oracle", ["Batched/BatchedWithBatchTable"]],
    ["pick-oracle", ["--url", "http://localhost:1/x.html"]],
    ["pick-oracle", ["--url", "http://localhost:1/x.html", "--grid", "7"]],
    ["leak", ["a"]],
    ["leak", ["--url", "http://localhost:1/x.html"]],
    ["leak", ["--url", "http://localhost:1/x.html", "--cycles", "x", "a"]],
    ["bench", ["--url", "http://localhost:1/x.html", "--scenario", SCENARIO]],
    ["sweep", ["--url", "http://localhost:1/x.html", "--pick-grid", "7by5"]],
    ["sweep", ["--url", "http://localhost:1/x.html", "--race", "x"]],
    ["sweep", ["--url", "http://localhost:1/x.html", "--limit", "0"]],
    ["gpu-time", [...GPU, "--rounds", "abc"]],
    ["gpu-time", [...GPU, "--frames", "x"]],
    ["shader-sweep", [...SHADER, "--frames", "x"]],
    ["shader-sweep", [...SHADER, "--converge", "x"]],
    ["shader-sweep", [...SHADER, "--scale", "0"]],
    ["ab-visual", [...AB, "--repeats", "1"]],
    ["ab-visual", ["--cases", cases("ab-cases.json"), "--variants", "a=1,a=2"]],
  ])("%s %j exits 2 before launching a browser", async (name, argv) => {
    expect(await exit([name, ...argv])).toBe(2);
  });
});

describe("timing commands and dev WASM builds", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "navara-testing-"));
  const sweepSpec = path.join(dir, "sweep.json");
  writeFileSync(
    sweepSpec,
    JSON.stringify({ reference: "a", configs: [{ name: "a", set: {} }] }),
  );
  beforeEach(() => {
    launched.fake = true;
    launched.openOptions = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    launched.fake = false;
    vi.restoreAllMocks();
  });
  afterAll(() => rmSync(dir, { recursive: true }));

  it.each([
    [
      "gpu-time",
      [
        "--cases",
        cases("gpu-cases.json"),
        "--variants",
        "a=1",
        "--rounds",
        "1",
      ],
    ],
    [
      "bench",
      [
        "--url",
        "http://localhost:1/x.html",
        "--scenario",
        SCENARIO,
        "--out",
        path.join(dir, "bench.json"),
      ],
    ],
    [
      "shader-sweep",
      [
        "--url",
        "http://localhost:1/x.html",
        "--configs",
        sweepSpec,
        "--out",
        path.join(dir, "sweep"),
        "--rounds",
        "1",
      ],
    ],
  ])("%s refuses a dev build unless --allow-dev", async (name, argv) => {
    expect(await runCommand([name, ...argv])).toBe(2);
    expect(launched.openOptions[0]).toMatchObject({ refuseDevWasm: true });
    launched.openOptions = [];
    expect(await runCommand([name, ...argv, "--allow-dev"])).toBe(2);
    expect(launched.openOptions[0]).toMatchObject({ refuseDevWasm: false });
  });
});
