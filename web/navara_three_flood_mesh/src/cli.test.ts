// @vitest-environment node
/**
 * The `navara-flood-zarr` command end to end, on a 3 × 3-cell CSV flood of
 * three steps over the ellipsoid, so that nothing is fetched.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import FileSystemStore from "@zarrita/storage/fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClosableStore, main } from "./cli";
import { sampleTimeSeriesFlood } from "./sample";
import { loadTimeSeriesFlood } from "./series";

// Moving a finished conversion into place fails while this is set.
const moving = vi.hoisted(() => ({ fails: false }));

// The optional peer dependencies, as if they were not installed.
vi.mock("sharp", () => {
  throw new Error("Cannot find package 'sharp'");
});
vi.mock("h5wasm", () => {
  throw new Error("Cannot find package 'h5wasm'");
});

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (moving.fails && /\.partial-\w+$/.test(String(from))) {
      throw new Error("rename failed");
    }
    fs.renameSync(from, to);
  };
  return { ...fs, default: { ...fs, renameSync }, renameSync };
});

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const builtCli = join(packageDir, "dist/cli.js");

type Run = { code: number; stdout: string; stderr: string };

/** Runs the command in this process from `cwd`, capturing what it prints. */
const runCli = async (args: string[], cwd: string): Promise<Run> => {
  const printed = { stdout: [] as unknown[], stderr: [] as unknown[] };
  const log = vi
    .spyOn(console, "log")
    .mockImplementation((...data) => printed.stdout.push(...data));
  const error = vi
    .spyOn(console, "error")
    .mockImplementation((...data) => printed.stderr.push(...data));
  const warn = vi
    .spyOn(console, "warn")
    .mockImplementation((...data) => printed.stderr.push(...data));
  const before = process.cwd();
  process.chdir(cwd);
  try {
    const code = await main(args);
    return {
      code,
      stdout: printed.stdout.join("\n"),
      stderr: printed.stderr.join("\n"),
    };
  } finally {
    process.chdir(before);
    log.mockRestore();
    error.mockRestore();
    warn.mockRestore();
  }
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "navara-flood-zarr-"));
  for (const minutes of [0, 10, 20]) {
    const rows = ["lng,lat,level"];
    for (let j = 0; j < 3; j++) {
      for (let i = 0; i < 3; i++) {
        rows.push(
          `${139.0005 + i * 0.001},${35.0005 + j * 0.001},${10 + minutes / 10}`,
        );
      }
    }
    writeFileSync(join(dir, `flood_${minutes}m.csv`), rows.join("\n"));
  }
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const BASE = {
  type: "rasters",
  inputs: ["flood_*m.csv"],
  output: "out/flood.zarr",
  center: ["lng", "lat"],
  level: "level",
  timePattern: "_(\\d+)m\\.csv$",
  timeUnit: "minutes",
  epoch: "2026-01-01T00:00:00Z",
  datum: "ellipsoid",
};

const writeConfig = (config: object, name = "flood.json") => {
  writeFileSync(join(dir, name), JSON.stringify(config));
  return join(dir, name);
};

const output = () => join(dir, "out/flood.zarr");

/** What `out/` holds besides the group: partial or set-aside directories. */
const leftovers = () =>
  existsSync(join(dir, "out"))
    ? readdirSync(join(dir, "out")).filter((name) => name !== "flood.zarr")
    : [];

const framesOf = async (path: string) =>
  (await loadTimeSeriesFlood({ store: new FileSystemStore(path) })).times
    .length;

describe("navara-flood-zarr", () => {
  it("converts a JSON configuration into a Zarr group of every step", async () => {
    const run = await runCli([writeConfig(BASE)], dir);
    expect(run).toMatchObject({ code: 0 });
    expect(await framesOf(output())).toBe(3);
    expect(leftovers()).toEqual([]);
  });

  it("converts a module configuration with a properties callback", async () => {
    writeFileSync(
      join(dir, "flood.mjs"),
      `export default { ...${JSON.stringify(BASE)},
        properties: (row) => ({ double: Number(row.level) * 2 }) };`,
    );
    const run = await runCli([join(dir, "flood.mjs")], dir);
    expect(run).toMatchObject({ code: 0 });
    const series = await loadTimeSeriesFlood({
      store: new FileSystemStore(output()),
    });
    expect(Object.keys(series.properties)).toContain("double");
  });

  it("passes renamed properties as names of their sources, which must exist", async () => {
    // A rename stores the source column under its new name.
    const renamed = await runCli(
      [writeConfig({ ...BASE, properties: { height: "level" } })],
      dir,
    );
    expect(renamed).toMatchObject({ code: 0 });
    const series = await loadTimeSeriesFlood({
      store: new FileSystemStore(output()),
    });
    expect(Object.keys(series.properties)).toContain("height");
    // A source no file has is refused as a missing column, not skipped.
    const misspelled = await runCli(
      [
        writeConfig({
          ...BASE,
          output: "out/other.zarr",
          properties: { height: { source: "levl", precision: 0.01 } },
        }),
      ],
      dir,
    );
    expect(misspelled.code).not.toBe(0);
    expect(misspelled.stderr).toMatch(/has no header naming .*levl/);
  });

  it("resolves the configuration from the working directory and its paths from the file", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "navara-flood-zarr-cwd-"));
    try {
      const run = await runCli(
        [relative(elsewhere, writeConfig(BASE))],
        elsewhere,
      );
      expect(run).toMatchObject({ code: 0 });
      expect(await framesOf(output())).toBe(3);
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("reads a configuration whose extension is .JSON in capitals as JSON", async () => {
    const run = await runCli([writeConfig(BASE, "FLOOD.JSON")], dir);
    expect(run).toMatchObject({ code: 0 });
    expect(await framesOf(output())).toBe(3);
  });

  it("replaces an existing Zarr group only once the conversion succeeds", async () => {
    mkdirSync(output(), { recursive: true });
    writeFileSync(join(output(), "zarr.json"), "{}");
    writeFileSync(join(output(), "old.txt"), "old");

    const failed = await runCli(
      [writeConfig({ ...BASE, epoch: "not a date" })],
      dir,
    );
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain('epoch "not a date" is not a date such as');
    expect(readFileSync(join(output(), "old.txt"), "utf8")).toBe("old");
    expect(leftovers()).toEqual([]);

    const run = await runCli([writeConfig(BASE)], dir);
    expect(run).toMatchObject({ code: 0 });
    expect(existsSync(join(output(), "old.txt"))).toBe(false);
    expect(await framesOf(output())).toBe(3);
    expect(leftovers()).toEqual([]);
  });

  it("keeps the existing Zarr group when the new one cannot be moved into place", async () => {
    mkdirSync(output(), { recursive: true });
    writeFileSync(join(output(), "zarr.json"), "{}");
    writeFileSync(join(output(), "old.txt"), "old");
    moving.fails = true;
    try {
      const run = await runCli([writeConfig(BASE)], dir);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("rename failed");
    } finally {
      moving.fails = false;
    }
    expect(readFileSync(join(output(), "old.txt"), "utf8")).toBe("old");
    expect(leftovers()).toEqual([]);
  });

  it("refuses and keeps an existing directory that is not a Zarr group", async () => {
    mkdirSync(output(), { recursive: true });
    writeFileSync(join(output(), "notes.txt"), "keep");
    const run = await runCli([writeConfig(BASE)], dir);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("is not a Zarr group");
    expect(readFileSync(join(output(), "notes.txt"), "utf8")).toBe("keep");
    expect(leftovers()).toEqual([]);
  });

  it.each([
    [{ intervall: "30m" }, '"intervall"', '"interval"'],
    [{ maxlevelerror: 0.05 }, '"maxlevelerror"', '"maxLevelError"'],
    [
      { properties: { speed: { source: "level", precison: 0.01 } } },
      '"precison"',
      '"precision"',
    ],
    [
      {
        terrain: {
          type: "raster-dem",
          url: "https://example.com/{z}/{x}/{y}.png",
          elevationDecoder: "terrarium",
          maxzoom: 14,
        },
      },
      '"maxzoom"',
      '"maxZoom"',
    ],
    [
      {
        terrain: {
          type: "raster-dem",
          url: "https://example.com/{z}/{x}/{y}.png",
          elevationDecoder: {
            r_scaler: 1,
            g_scaler: 1,
            b_scaler: 1,
            offset: 0,
            max_offset: 0,
            min_offset: 0,
            boundary: 0,
            epsilon: 0,
            r_scale: 1,
          },
        },
      },
      '"r_scale"',
      '"r_scaler"',
    ],
  ])(
    "rejects the unknown key of %j, suggesting the nearest valid one",
    async (extra, key, suggestion) => {
      const run = await runCli([writeConfig({ ...BASE, ...extra })], dir);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain(key);
      expect(run.stderr).toContain(suggestion);
      expect(existsSync(join(dir, "out"))).toBe(false);
    },
  );

  describe("with a sea level", () => {
    // One cell whose ground is below the sea level: the sea.
    const LNG = 139.0005;
    const LAT = 35.0005;
    const SEA = {
      ...BASE,
      inputs: ["sea_*m.csv"],
      ground: "ground",
      timePattern: "_(\\d+)m\\.csv$",
      seaLevel: 1,
    };
    beforeEach(() => {
      const rows = ["lng,lat,level,ground"];
      for (const lat of [LAT, LAT + 0.001]) {
        for (const lng of [LNG, LNG + 0.001]) rows.push(`${lng},${lat},2,-5`);
      }
      writeFileSync(join(dir, "sea_0m.csv"), rows.join("\n"));
    });

    const depth = async () =>
      sampleTimeSeriesFlood(
        await loadTimeSeriesFlood({ store: new FileSystemStore(output()) }),
        { lng: LNG, lat: LAT },
        0,
      )?.properties.depth;

    it("stores no depth on the sea by default", async () => {
      const run = await runCli([writeConfig(SEA)], dir);
      expect(run).toMatchObject({ code: 0 });
      expect(run.stderr).toContain("taken as the sea");
      expect(await depth()).toBeUndefined();
    });

    it("notes a group with a ground but no depth, naming seaLevel and seaDepth", async () => {
      // Water only at sea, whose depth seaDepth leaves out by default.
      const run = await runCli([writeConfig(SEA)], dir);
      expect(run.code).toBe(0);
      expect(run.stderr).toMatch(
        /^notice: the group has a ground height but no depth/m,
      );
      expect(run.stderr).toMatch(/^ {2}cause: likely the config$/m);
      expect(run.stderr).toMatch(
        /^ {2}try: every wet cell's ground lies below "seaLevel"/m,
      );
      expect(run.stderr).toMatch(
        /^ {2}try: to color the sea by depth, set "seaDepth": "surface"/m,
      );
      expect(run.stderr).not.toMatch(/^error:/m);
      const checked = await runCli(["check", output()], dir);
      expect(checked.code).toBe(0);
      expect(checked.stderr).toMatch(
        /^notice: the group has a ground height but no depth/m,
      );
    });

    /** The depth stored inside the cells' square. */
    const depthInside = async () =>
      sampleTimeSeriesFlood(
        await loadTimeSeriesFlood({ store: new FileSystemStore(output()) }),
        { lng: LNG + 0.0005, lat: LAT + 0.0005 },
        0,
      )?.properties.depth;

    /**
     * Writes a configuration of each type, with `extra`, whose water lies at
     * sea, and returns its path.
     */
    const SEA_CONFIGS = {
      rasters: (extra: object) => writeConfig({ ...SEA, ...extra }),
      mesh: (extra: object) =>
        writeConfig({
          type: "mesh",
          inputs: ["sea_*m.csv"],
          output: "out/flood.zarr",
          position: ["lng", "lat"],
          level: "level",
          ground: "ground",
          maxEdge: 500,
          resolution: 20,
          timePattern: "_(\\d+)m\\.csv$",
          timeUnit: "minutes",
          epoch: "2026-01-01T00:00:00Z",
          datum: "ellipsoid",
          seaLevel: 1,
          ...extra,
        }),
      polygons: (extra: object) => {
        writeFileSync(
          join(dir, "flood.czml"),
          JSON.stringify([
            { id: "document", version: "1.0" },
            {
              id: "a",
              availability: "2024-01-01T00:00:00Z/2024-01-01T01:00:00Z",
              polygon: {
                positions: {
                  cartographicDegrees: [
                    [0, 0],
                    [1, 0],
                    [1, 1],
                    [0, 1],
                    [0, 0],
                  ].flatMap(([dx, dy]) => [
                    LNG + dx * 0.001,
                    LAT + dy * 0.001,
                    2,
                  ]),
                },
              },
            },
          ]),
        );
        // A module, for the terrain sampler: ground 5 m below the sea level.
        const path = join(dir, "flood.mjs");
        writeFileSync(
          path,
          `export default {
            type: "polygons",
            input: "flood.czml",
            output: "out/flood.zarr",
            terrain: (positions) => positions.map(() => ({ height: -5 })),
            seaLevel: 1,
            ...${JSON.stringify(extra)},
          };`,
        );
        return path;
      },
    };

    it.each(Object.keys(SEA_CONFIGS) as (keyof typeof SEA_CONFIGS)[])(
      "passes the seaDepth of a %s configuration to its converter",
      async (type) => {
        const run = await runCli(
          [SEA_CONFIGS[type]({ seaDepth: "surface" })],
          dir,
        );
        expect(run).toMatchObject({ code: 0 });
        expect(await depthInside()).toBeCloseTo(1, 2);
      },
    );

    it.each([
      [
        "mesh",
        {
          type: "mesh",
          inputs: ["flood_*m.csv"],
          output: "out/flood.zarr",
          position: ["lng", "lat"],
          level: "level",
          maxEdge: 500,
          resolution: 50,
          timePattern: "_(\\d+)m\\.csv$",
          timeUnit: "minutes",
          epoch: "2026-01-01T00:00:00Z",
          datum: "ellipsoid",
        },
      ],
      [
        "polygons",
        { type: "polygons", input: "flood.czml", output: "out/flood.zarr" },
      ],
    ])(
      "passes the sea level of a %s configuration to its converter",
      async (_, config) => {
        writeFileSync(
          join(dir, "flood.czml"),
          JSON.stringify([
            { id: "document", version: "1.0" },
            {
              id: "a",
              availability: "2024-01-01T00:00:00Z/2024-01-01T01:00:00Z",
              polygon: {
                positions: {
                  cartographicDegrees: [
                    139, 35, 2, 139.001, 35, 2, 139.001, 35.001, 2, 139, 35.001,
                    2, 139, 35, 2,
                  ],
                },
              },
            },
          ]),
        );
        // Neither has the ground the depth on land counts from.
        const run = await runCli(
          [writeConfig({ ...config, seaLevel: 1 })],
          dir,
        );
        expect(run.code).toBe(1);
        expect(run.stderr).toContain("seaLevel needs the ground height");
      },
    );
  });

  it("names an unknown key far from every valid one without a suggestion", async () => {
    const run = await runCli([writeConfig({ ...BASE, zzzzzzzz: 1 })], dir);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain('"zzzzzzzz"');
    expect(run.stderr).not.toContain("did you mean");
  });

  it.each([
    [{ ...BASE, output: undefined }, '"output"'],
    [{ type: "polygons", output: "out/flood.zarr" }, '"input"'],
    [{ ...BASE, inputs: undefined }, '"inputs"'],
    [
      { type: "mesh", input: "mesh.nc", output: "out/flood.zarr" },
      '"resolution"',
    ],
    [{ ...BASE, output: 5 }, '"output" must be a path'],
  ])("names the missing key of %j", async (config, key) => {
    const run = await runCli([writeConfig(config)], dir);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(key);
    expect(run.stderr).not.toContain("must be of type string");
  });

  it("lists the known datums for an unknown datum name", async () => {
    const run = await runCli([writeConfig({ ...BASE, datum: "egm2009" })], dir);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain('"egm2008"');
    expect(run.stderr).toContain('"ellipsoid"');
    expect(run.stderr).not.toContain("Cannot find module");
  });

  it("names the file of a configuration that is not valid JSON", async () => {
    writeFileSync(join(dir, "broken.json"), '{ "type": ');
    const run = await runCli([join(dir, "broken.json")], dir);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("broken.json");
  });

  it("fails on an error of the check, keeping the existing group, and writes it with --warn-only", async () => {
    mkdirSync(output(), { recursive: true });
    writeFileSync(join(output(), "zarr.json"), "{}");
    writeFileSync(join(output(), "old.txt"), "old");
    // A ground 37 m above every level, as for levels on another datum.
    for (const minutes of [0, 10, 20]) {
      const rows = ["lng,lat,level,ground"];
      for (let j = 0; j < 3; j++) {
        for (let i = 0; i < 3; i++) {
          rows.push(
            `${139.0005 + i * 0.001},${35.0005 + j * 0.001},${10 + minutes / 10},47`,
          );
        }
      }
      writeFileSync(join(dir, `high_${minutes}m.csv`), rows.join("\n"));
    }
    const config = writeConfig({
      ...BASE,
      inputs: ["high_*m.csv"],
      ground: "ground",
    });
    const run = await runCli([config], dir);
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(
      /^error: the water lies more than 0.5 m below the ground/m,
    );
    expect(run.stderr).toMatch(
      /^ {2}try: the source's ground and levels count from different zeros/m,
    );
    expect(run.stderr).toContain(
      "The check found 1 error; the group was not written. Fix it, or pass --warn-only to write it anyway.",
    );
    expect(readFileSync(join(output(), "old.txt"), "utf8")).toBe("old");
    expect(leftovers()).toEqual([]);

    const warned = await runCli(["--warn-only", config], dir);
    expect(warned.code).toBe(0);
    expect(warned.stderr).toMatch(
      /^warning: the water lies more than 0.5 m below the ground/m,
    );
    expect(existsSync(join(output(), "old.txt"))).toBe(false);
    expect(leftovers()).toEqual([]);

    // The same check on the group written.
    const checked = await runCli(["check", output()], dir);
    expect(checked.code).toBe(1);
    expect(checked.stderr).toContain(
      "The check found 1 error. Fix it, or pass --warn-only to accept it.",
    );
    const accepted = await runCli(["check", "--warn-only", output()], dir);
    expect(accepted.code).toBe(0);
  });

  it("checks the group against both device profiles by default", async () => {
    const run = await runCli([writeConfig(BASE)], dir);
    expect(run.code).toBe(0);
    expect(run.stderr).toMatch(
      /^check: desktop: 1 of 8192 texture rows, 4 of 2048 layers, /m,
    );
    expect(run.stderr).toMatch(
      /^check: mobile: 1 of 4096 texture rows, 4 of 256 layers, /m,
    );
  });

  it("checks a profile --profile names twice once", async () => {
    const run = await runCli(
      ["--profile=mobile,mobile", writeConfig(BASE)],
      dir,
    );
    expect(run.code).toBe(0);
    expect(run.stderr.match(/^check: mobile: /gm)).toHaveLength(1);
  });

  it("checks only the profiles --profile names", async () => {
    const run = await runCli(["--profile=mobile", writeConfig(BASE)], dir);
    expect(run.code).toBe(0);
    expect(run.stderr).toMatch(/^check: mobile: /m);
    expect(run.stderr).not.toMatch(/^check: desktop: /m);
    const checked = await runCli(["check", output(), "--profile=desktop"], dir);
    expect(checked.code).toBe(0);
    expect(checked.stderr).toMatch(/^check: desktop: /m);
    expect(checked.stderr).not.toMatch(/^check: mobile: /m);
  });

  it.each([
    [
      ["--profile=tablet"],
      'Unknown profile "tablet"; --profile takes desktop, mobile.',
    ],
    [["--profile="], "--profile needs desktop, mobile."],
    [["--profile=,mobile"], "--profile needs desktop, mobile."],
    [
      ["--profile", "mobile"],
      '--profile takes its names after "=", such as --profile=mobile.',
    ],
    [["check"], "check needs a group directory or URL."],
    [["check", "a", "b"], "check takes one group; remove b."],
    [["--warn-only"], "Give a configuration file."],
  ])("refuses %j", async (args, message) => {
    const run = await runCli(args, dir);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(message);
  });

  it("prints the usage for --help after a subcommand or a file", async () => {
    for (const args of [
      ["check", "--help"],
      [writeConfig(BASE), "-h"],
    ]) {
      const run = await runCli(args, dir);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain("Usage: navara-flood-zarr");
    }
    expect(existsSync(join(dir, "out"))).toBe(false);
  });

  it("prints the package version for --version", async () => {
    const { version } = JSON.parse(
      readFileSync(join(packageDir, "package.json"), "utf8"),
    ) as { version: string };
    const run = await runCli(["--version"], dir);
    expect(run.code).toBe(0);
    expect(run.stdout.trim()).toBe(version);
  });

  it("refuses an unknown option", async () => {
    const run = await runCli(["--verbose"], dir);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("Unknown option --verbose");
  });

  it("refuses arguments after the configuration", async () => {
    const run = await runCli([writeConfig(BASE), "extra"], dir);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("extra");
    expect(existsSync(join(dir, "out"))).toBe(false);
  });
});

describe("navara-flood-zarr without the optional peer dependencies", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks for sharp to read the EGM2008 geoid tiles", async () => {
    // A tile that only sharp would decode, so nothing is fetched.
    const fetch = vi.fn(
      async () =>
        new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
          headers: { "content-type": "image/webp" },
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const run = await runCli([writeConfig({ ...BASE, datum: "egm2008" })], dir);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("needs the sharp package");
    expect(fetch).toHaveBeenCalled();
    expect(leftovers()).toEqual([]);
  });

  it("asks for h5wasm to read a netCDF-4 file", async () => {
    const hdf5 = [0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a];
    writeFileSync(join(dir, "level_0m.nc"), new Uint8Array([...hdf5, 0, 0]));
    const run = await runCli(
      [
        writeConfig({
          ...BASE,
          inputs: ["level_*m.nc"],
          center: undefined,
          level: undefined,
          timePattern: "_(\\d+)m\\.nc$",
        }),
      ],
      dir,
    );
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("needs the h5wasm package");
  });
});

/**
 * The built command (run `pnpm build` first), interrupted while it converts: a datum whose offsets
 * never settle holds it in the conversion, after the partial directory
 * exists.
 */
describe("ClosableStore", () => {
  it("waits for the writes in flight when closed, and refuses later ones", async () => {
    const written: string[] = [];
    let release = () => {};
    const inner = {
      get: async () => undefined,
      set: (key: string) =>
        new Promise<void>((resolve) => {
          release = () => {
            written.push(key);
            resolve();
          };
        }),
    };
    const store = new ClosableStore(inner);
    const first = store.set("/a", new Uint8Array());
    let closed = false;
    const closing = store.close().then(() => (closed = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closed).toBe(false);
    release();
    await Promise.all([first, closing]);
    await expect(store.set("/b", new Uint8Array())).rejects.toThrow(
      /interrupted/,
    );
    expect({ written, closed }).toEqual({ written: ["/a"], closed: true });
  });
});

describe("navara-flood-zarr failing", () => {
  it("exits as soon as the conversion fails, though other work is pending", async () => {
    writeFileSync(
      join(dir, "flood.mjs"),
      `export default { ...${JSON.stringify(BASE)}, datum: {
        [Symbol.for("navara.flood.VerticalDatum")]: true,
        name: "failing",
        offsets() {
          setInterval(() => {}, 1000);
          throw new Error("offsets failed");
        },
      } };`,
    );
    const child = spawn(process.execPath, [builtCli, "flood.mjs"], {
      cwd: dir,
      stdio: "ignore",
    });
    const exited = new Promise<number | null>((resolve) =>
      child.on("exit", (exitCode) => resolve(exitCode)),
    );
    const timedOut = new Promise<string>((resolve) =>
      setTimeout(() => resolve("still running after 5 s"), 5000),
    );
    const result = await Promise.race([exited, timedOut]);
    child.kill("SIGKILL");
    expect({ result, leftovers: leftovers() }).toEqual({
      result: 1,
      leftovers: [],
    });
  }, 15_000);
});

describe("navara-flood-zarr interrupted", () => {
  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "removes the partial directory on %s and exits with %d",
    async (signal, code) => {
      const started = join(dir, "started");
      writeFileSync(
        join(dir, "flood.mjs"),
        `import { writeFileSync } from "node:fs";
        export default { ...${JSON.stringify(BASE)}, datum: {
          [Symbol.for("navara.flood.VerticalDatum")]: true,
          name: "never",
          offsets() {
            writeFileSync(${JSON.stringify(started)}, "");
            setInterval(() => {}, 1000);
            return new Promise(() => {});
          },
        } };`,
      );
      const child = spawn(process.execPath, [builtCli, "flood.mjs"], {
        cwd: dir,
        stdio: "ignore",
      });
      const exited = new Promise<number | null>((resolve) =>
        child.on("exit", (exitCode) => resolve(exitCode)),
      );
      while (!existsSync(started)) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(leftovers()).toHaveLength(1);
      child.kill(signal);
      expect({ code: await exited, leftovers: leftovers() }).toEqual({
        code,
        leftovers: [],
      });
    },
  );
});
