/* eslint-disable @typescript-eslint/no-explicit-any */
// Every command judges a run nothing could be judged from as "not run" (exit
// 2, with its reason printed), or reports the finding it documents. One row
// per command (taken from the COMMANDS registry) and per kind of empty run;
// a row that does not apply says why. Commands run against a fake Playwright
// browser: the real openPage, net cache and bench harness, with a fake page
// whose view and probe answer in Node.
//
// Faults planted by hand, each caught by the row named:
//
// Usage checks before launch
// | Fault                                                          | Caught by                    |
// | -------------------------------------------------------------- | ---------------------------- |
// | readCases keeps the known names of --only and drops the others | ab-visual, gpu-time and pick-accuracy unknownId |
// | ab-visual accepts one variant                                  | ab-visual one                |
// | leak --cycles accepts 2                                        | leak one                     |
// | bench reads the scenario without parsing it                    | bench zero, one, notANumber  |
// | shader-sweep runs one config with --aa none                    | shader-sweep one             |
// | validateSpec accepts a spec without configs                    | shader-sweep zero            |
//
// Checks against the page
// | Fault                                                          | Caught by                    |
// | -------------------------------------------------------------- | ---------------------------- |
// | sweep races fewer than two datasets                            | sweep one                    |
// | pick-oracle checks an id only when its turn comes              | pick-oracle unknownId        |
// | shader-sweep reports the effect wait's timeout, not the key    | shader-sweep unknownId       |
// | the bench harness ignores effects added before registration    | shader-sweep unknownId       |
//
// Network replay
// | Fault                                                          | Caught by                    |
// | -------------------------------------------------------------- | ---------------------------- |
// | a replay miss on a tile URL counted as a tile 404              | ab-visual and bench offlineMiss |
//
// The rows that already exited 2 with their reason (the others) were not
// planted: they guard against the same kind of fault coming back.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { TilesetExpectations } from "../node/metadata.js";

import { COMMANDS, runCommand } from "./index.js";

/** What the fake page does when it loads. */
type PageSpec = {
  /** External URLs the page fetches while it loads. */
  requests?: string[];
  /** Keys of the effects the view holds before the page registers it. */
  effects?: string[];
  /** Ids the probe lists; without it the page exposes no probe. */
  datasets?: string[];
};

const env = vi.hoisted(() => ({
  page: {} as {
    requests?: string[];
    effects?: string[];
    datasets?: string[];
  },
  /** Datasets the probe was told to select. */
  selected: [] as string[],
}));

vi.mock("../node/browser.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../node/browser.js")>()),
  launchBrowser: async () => fakeBrowser(),
}));

// The two page helpers that wait on wall time (seconds of camera nudges) or
// take screenshots; the rest run against the fake view.
vi.mock("../node/page.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../node/page.js")>()),
  settleAtPose: async () => ({ settledMs: 0, idle: true }),
  captureAveraged: async () => {
    const [width, height] = [320, 200];
    return {
      data: new Uint8Array(width * height * 3).fill(128),
      width,
      height,
      std: new Float32Array(width * height),
    };
  },
}));

vi.mock("../node/metadata.js", () => ({
  collectTilesetExpectations: async (): Promise<TilesetExpectations> => ({
    rows: [{ row: { id: 1 }, expected: {}, uri: "a.b3dm" }],
    entities: { tile: [], content: [], group: [] },
    gltf: [],
    skipped: [],
  }),
}));

/** A view with what the bench harness and the commands read. */
function fakeView(effectKeys: string[]) {
  const handlers = new Map<string, Set<(arg?: unknown) => void>>();
  let camera = { lng: 0, lat: 0, height: 1000, heading: 0, pitch: -30 };
  const effects = effectKeys.map((key) => ({
    ref: { getKey: () => key, raw: {} },
  }));
  const gl = new Proxy({} as Record<string, unknown>, {
    get: (t, k: string) => (k in t ? t[k] : () => null),
  });
  return {
    on(event: string, h: (arg?: unknown) => void) {
      handlers.set(event, (handlers.get(event) ?? new Set()).add(h));
    },
    off: (event: string, h: (arg?: unknown) => void) =>
      handlers.get(event)?.delete(h),
    getCamera: () => camera,
    setCamera(c: typeof camera) {
      camera = { ...camera, ...c };
      for (const h of handlers.get("frame") ?? []) {
        h({ totalMs: 2, updateMs: 1, renderMs: 1, rendered: true });
      }
    },
    _isIdle: true,
    _core: { buildKind: () => "release" },
    _renderFlag: { animation: false },
    _renderer: {
      info: {
        render: { calls: 1, triangles: 1 },
        memory: { geometries: 0, textures: 0 },
        programs: [],
      },
      capabilities: {},
      getContext: () => gl,
      domElement: {
        getBoundingClientRect: () => ({
          left: 0,
          top: 0,
          width: 320,
          height: 200,
        }),
      },
    },
    memoryStats: () => ({}),
    pickTerrainPosition: () => null,
    pickDepthPosition: () => null,
    addEffect: (desc: Record<string, unknown>) => ({
      ref: { getKey: () => Object.keys(desc)[0], raw: {} },
    }),
    effects,
  };
}

/** A probe page listing `datasets`; select() only records the id. */
function fakeProbe(datasets: string[]) {
  return {
    state: () => ({
      idle: true,
      errors: [],
      memory: {},
      page: {
        datasets,
        datasetUrls: datasets.map((id) => ({
          id,
          url: `http://data.test/${id}/tileset.json`,
          expect: "renders",
        })),
        features: 1,
        asset: "1.0",
        tileset: "",
        picked: "",
        loadSeq: 0,
        framedSeq: 0,
      },
    }),
    actions: {
      select: (id: string) => env.selected.push(id),
      clear: () => {},
      setMaterial: () => {},
      settle: async () => true,
    },
    gl: () => ({ textures: [], buffers: { count: 0, bytes: 0 } }),
  };
}

/**
 * A Playwright browser whose pages run `env.page` in Node: the init script
 * (the real bench harness) first, then the page registers its view, exposes
 * its probe and fetches its URLs through the context's route handler, whose
 * answers fire the page's `response` events as Playwright does.
 */
function fakeBrowser() {
  return {
    close: async () => {},
    newContext: async () => {
      const spec: PageSpec = env.page;
      let route: ((r: unknown) => Promise<unknown>) | undefined;
      let init: [(arg: unknown) => void, unknown] | undefined;
      const handlers = new Map<string, ((arg: unknown) => void)[]>();
      const emit = (event: string, arg: unknown) => {
        for (const h of handlers.get(event) ?? []) h(arg);
      };
      const response = (status: number, url: string) => ({
        status: () => status,
        url: () => url,
        request: () => ({ method: () => "GET" }),
      });
      const request = (url: string) =>
        route?.({
          request: () => ({ url: () => url, method: () => "GET" }),
          continue: async () => emit("response", response(200, url)),
          abort: async () =>
            emit("requestfailed", {
              failure: () => ({ errorText: "net::ERR_FAILED" }),
              method: () => "GET",
              url: () => url,
            }),
          fulfill: async (r: { status: number }) =>
            emit("response", response(r.status, url)),
          fetch: async () => ({
            ok: () => true,
            status: () => 200,
            body: async () => Buffer.from("tile"),
            headers: () => ({ "content-type": "image/png" }),
          }),
        });
      const page = {
        on(event: string, h: (arg: unknown) => void) {
          handlers.set(event, [...(handlers.get(event) ?? []), h]);
        },
        async goto() {
          if (init) init[0](init[1]);
          const g = globalThis as any;
          g.__navaraBench?.register(fakeView(spec.effects ?? []));
          if (spec.datasets) g.__navaraProbe = fakeProbe(spec.datasets);
          for (const url of spec.requests ?? []) await request(url);
        },
        evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) =>
          fn(arg),
        // A condition the page does not meet at once never will.
        async waitForFunction(fn: (arg: unknown) => unknown, arg: unknown) {
          const v = await fn(arg);
          if (!v) throw new Error("page.waitForFunction: Timeout exceeded.");
          return v;
        },
        waitForTimeout: async () => {},
      };
      return {
        route: async (_: string, h: typeof route) => {
          route = h;
        },
        addInitScript: async (fn: (arg: unknown) => void, arg: unknown) => {
          init = [fn, arg];
        },
        newPage: async () => page,
        newCDPSession: async () => ({
          send: async (method: string) =>
            method === "Performance.getMetrics" ? { metrics: [] } : {},
        }),
        close: async () => {},
      };
    },
  };
}

const DIR = mkdtempSync(path.join(tmpdir(), "navara-testing-nothing-"));
const file = (name: string, json: unknown) => {
  const f = path.join(DIR, name);
  writeFileSync(f, JSON.stringify(json));
  return f;
};
const out = (name: string) => path.join(DIR, name);
afterAll(() => rmSync(DIR, { recursive: true }));

const URL_FLAG = ["--url", "http://localhost:1/x.html"];
const EMPTY_CASES = file("empty-cases.json", []);
const CASES = file("cases.json", [
  { name: "one", path: "/x.html", minMs: 0, shots: 1 },
]);
const pose = (lng: number) => ({
  lng,
  lat: 35,
  height: 1000,
  heading: 0,
  pitch: -30,
});
const PATH = file("path.json", {
  keyframes: [{ pose: pose(139) }, { frames: 3, pose: pose(139.1) }],
});
const TILE_CACHED = "https://tiles.test/dem/3/1/1.png";
const TILE_MISSED = "https://tiles.test/dem/3/1/2.png";
const AB = [
  "--cases",
  CASES,
  "--variants",
  "a=1,b=2",
  "--out",
  out("ab"),
  "--cache",
  out("ab-cache"),
];
const BENCH = [
  ...URL_FLAG,
  "--scenario",
  PATH,
  "--out",
  out("bench.json"),
  "--cache",
  out("bench-cache"),
];
const SWEEP_SPEC = file("sweep-spec.json", {
  reference: "a",
  configs: [
    { name: "a", set: {} },
    { name: "b", set: {} },
  ],
});
const SHADER = ["--configs", SWEEP_SPEC, "--out", out("shader")];

type Kind = "zero" | "one" | "unknownId" | "notANumber" | "offlineMiss";
const KINDS: Kind[] = ["zero", "one", "unknownId", "notANumber", "offlineMiss"];

type Row =
  | {
      argv: string[];
      page?: PageSpec;
      /** Printed on stdout or stderr: the reason, or the finding. */
      says: RegExp;
      exit?: 1 | 2;
      /** Run first with the fault absent; it must exit 0. */
      control?: { argv: string[]; page?: PageSpec };
    }
  | { na: string };

const NO_OFFLINE =
  "has no --offline: it keeps no network cache, so no request is replayed";

const TABLE: Record<string, Record<Kind, Row>> = {
  "ab-visual": {
    zero: {
      argv: ["--cases", EMPTY_CASES, ...AB.slice(2)],
      says: /no cases in/,
    },
    one: {
      argv: ["--cases", CASES, "--variants", "a=1", "--out", out("ab")],
      says: /--variants needs at least two variants/,
    },
    unknownId: { argv: [...AB, "--only", "one,zz"], says: /"zz" not in/ },
    notANumber: {
      argv: [...AB, "--repeats", "x"],
      says: /--repeats must be an integer/,
    },
    offlineMiss: {
      control: { argv: AB, page: { requests: [TILE_CACHED] } },
      argv: [...AB, "--offline"],
      page: { requests: [TILE_CACHED, TILE_MISSED] },
      says: /not run: .*replay miss GET https:\/\/tiles\.test\/dem\/3\/1\/2\.png/,
    },
  },
  "gpu-time": {
    zero: {
      argv: ["--cases", EMPTY_CASES, "--variants", "a=1"],
      says: /no cases in/,
    },
    one: {
      na: "each run is measured alone; one variant still gives its frame cost, and variants are only set against the first in the summary",
    },
    unknownId: {
      argv: ["--cases", CASES, "--variants", "a=1", "--only", "one,zz"],
      says: /"zz" not in/,
    },
    notANumber: {
      argv: ["--cases", CASES, "--variants", "a=1", "--frames", "x"],
      says: /--frames must be an integer/,
    },
    offlineMiss: { na: NO_OFFLINE },
  },
  "pick-accuracy": {
    zero: {
      argv: ["--cases", EMPTY_CASES, "--variants", "a=1"],
      says: /no cases in/,
    },
    one: {
      na: "each case and variant is judged alone against the analytic ellipsoid; no pick on it is already not run",
    },
    unknownId: {
      argv: ["--cases", CASES, "--variants", "a=1", "--only", "one,zz"],
      says: /"zz" not in/,
    },
    notANumber: {
      na: "takes no numeric option: its 9x7 grid and timeouts are fixed",
    },
    offlineMiss: { na: NO_OFFLINE },
  },
  "shader-sweep": {
    zero: {
      argv: [
        ...URL_FLAG,
        "--configs",
        file("no-configs.json", { reference: "a", configs: [] }),
        "--out",
        out("shader"),
      ],
      says: /lists no configs/,
    },
    one: {
      argv: [
        ...URL_FLAG,
        "--configs",
        file("one-config.json", {
          reference: "a",
          configs: [{ name: "a", set: {} }],
        }),
        "--out",
        out("shader"),
        "--aa",
        "none",
      ],
      says: /one config has nothing to score it against/,
    },
    unknownId: {
      argv: [...URL_FLAG, ...SHADER, "--effect", "clouds"],
      page: { effects: ["fog"] },
      says: /no effect whose desc has the key "clouds".*fog/,
    },
    notANumber: {
      argv: [...URL_FLAG, ...SHADER, "--scale", "abc"],
      says: /--scale must be a positive number/,
    },
    offlineMiss: { na: NO_OFFLINE },
  },
  sweep: {
    zero: { argv: URL_FLAG, page: { datasets: [] }, says: /no datasets/ },
    one: {
      argv: [...URL_FLAG, "--ids", "a", "--pick-grid", "0"],
      page: { datasets: ["a", "b"] },
      says: /--race needs two datasets/,
    },
    unknownId: {
      argv: [...URL_FLAG, "--ids", "zz"],
      page: { datasets: ["a", "b"] },
      says: /"zz" not in the page's datasets/,
    },
    notANumber: {
      argv: [...URL_FLAG, "--race", "x"],
      says: /--race must be an integer/,
    },
    offlineMiss: { na: NO_OFFLINE },
  },
  "pick-oracle": {
    zero: { argv: URL_FLAG, says: /missing <dataset id>/ },
    one: {
      na: "each dataset is judged alone against its own decoded data; no comparison spans two datasets",
    },
    unknownId: {
      argv: [...URL_FLAG, "a", "zz"],
      page: { datasets: ["a"] },
      says: /dataset "zz" is not in the page's datasetUrls/,
    },
    notANumber: {
      argv: [...URL_FLAG, "--grid", "7x", "a"],
      says: /--grid must be <cols>x<rows>/,
    },
    offlineMiss: { na: NO_OFFLINE },
  },
  leak: {
    zero: { argv: URL_FLAG, says: /missing <dataset id>/ },
    one: {
      argv: [...URL_FLAG, "--cycles", "2", "a"],
      says: /--cycles must be an integer >= 3/,
    },
    unknownId: {
      argv: [...URL_FLAG, "--cycles", "3", "zz"],
      page: { datasets: ["a"] },
      says: /"zz" not in the page's datasets/,
    },
    notANumber: {
      argv: [...URL_FLAG, "--cycles", "x", "a"],
      says: /--cycles must be an integer/,
    },
    offlineMiss: { na: NO_OFFLINE },
  },
  bench: {
    zero: {
      argv: [
        ...URL_FLAG,
        "--out",
        out("bench.json"),
        "--scenario",
        file("no-keyframes.json", { keyframes: [] }),
      ],
      says: /needs at least two keyframes, not 0/,
    },
    one: {
      argv: [
        ...URL_FLAG,
        "--out",
        out("bench.json"),
        "--scenario",
        file("one-keyframe.json", { keyframes: [{ pose: pose(139) }] }),
      ],
      says: /needs at least two keyframes, not 1/,
    },
    unknownId: {
      na: "takes no dataset or case id: the page and the camera path are given whole",
    },
    // bench has no numeric option; the number is the scenario's.
    notANumber: {
      argv: [
        ...URL_FLAG,
        "--out",
        out("bench.json"),
        "--scenario",
        file("frames-x.json", {
          keyframes: [{ pose: pose(139) }, { frames: "x", pose: pose(140) }],
        }),
      ],
      says: /keyframes\[1\]\.frames must be an integer >= 0, not "x"/,
    },
    offlineMiss: {
      control: { argv: BENCH, page: { requests: [TILE_CACHED] } },
      argv: [...BENCH, "--offline"],
      page: { requests: [TILE_CACHED, TILE_MISSED] },
      says: /"notRun":\["1 failed request \(first: replay miss GET https:\/\/tiles\.test\/dem\/3\/1\/2\.png\)"\]/,
    },
  },
};

let printed: string[] = [];
beforeEach(() => {
  printed = [];
  env.selected = [];
  const keep = (...a: unknown[]) => {
    printed.push(
      a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "),
    );
  };
  for (const m of ["log", "error", "warn", "table"] as const) {
    vi.spyOn(console, m).mockImplementation(keep);
  }
  vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) =>
    setTimeout(() => cb(performance.now()), 0),
  );
});
afterEach(() => {
  const g = globalThis as any;
  delete g.__navaraBench;
  delete g.__navaraProbe;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ab-visual encodes its real comparison sheets, which takes seconds of CPU
// time on a machine that is also compiling.
const SLOW = { timeout: 30_000 };

const run = async (name: string, argv: string[], page: PageSpec = {}) => {
  env.page = page;
  return runCommand([name, ...argv]);
};

describe.each(Object.keys(COMMANDS))("%s", (name) => {
  it.each(KINDS)("has a row for %s", (kind) => {
    expect(TABLE[name]?.[kind]).toBeDefined();
  });

  const rows = KINDS.map((kind) => [kind, TABLE[name]?.[kind]] as const);
  const applying = rows.filter(
    (r): r is [Kind, Exclude<Row, { na: string }>] => !!r[1] && !("na" in r[1]),
  );
  const notApplying = rows.filter(
    (r): r is [Kind, { na: string }] => !!r[1] && "na" in r[1],
  );

  if (applying.length) {
    it.each(applying)("%s: exits with its reason", SLOW, async (_kind, row) => {
      const control = row.control
        ? [await run(name, row.control.argv, row.control.page), printed]
        : [0, []];
      expect(control).toEqual([0, expect.anything()]);
      printed = [];
      const code = await run(name, row.argv, row.page);
      const text = printed.join("\n");
      expect([code, text]).toEqual([
        row.exit ?? 2,
        expect.stringMatching(row.says),
      ]);
      // A usage error stops the command before it drives the page.
      expect(env.selected).toEqual([]);
    });
  }

  if (notApplying.length) {
    it.each(notApplying)("%s does not apply: %s", (_kind, row) => {
      expect(row.na.length).toBeGreaterThan(20);
    });
  }
});
