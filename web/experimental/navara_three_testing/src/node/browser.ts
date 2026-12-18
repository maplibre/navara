// reference: none, launches the browser and replays the network; it computes no expected value.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Browser, BrowserContext, LaunchOptions, Page } from "playwright";

import { wasmBuildOf, type WasmBuild } from "../wasmBuild.js";

import {
  installBench,
  type BenchApi,
  type BenchInitOptions,
} from "./harness.js";

/** Flags a headless Chrome needs to render WebGL on the GPU. */
export const GPU_ARGS: readonly string[] = [
  // ANGLE's default GL backend on macOS falls back to software in headless.
  ...(process.platform === "darwin" ? ["--use-angle=metal"] : []),
  "--enable-gpu",
  "--ignore-gpu-blocklist",
];

/** Lets frames run as fast as the GPU allows, for timing. */
export const UNCAPPED_FRAME_RATE_ARGS: readonly string[] = [
  "--disable-gpu-vsync",
  "--disable-frame-rate-limit",
];

export type LaunchBrowserOptions = {
  headless?: boolean;
  /** A Playwright channel, e.g. `"chrome"` for the system Google Chrome. */
  channel?: string;
  executablePath?: string;
  uncappedFrameRate?: boolean;
  args?: string[];
};

/**
 * Launches Chromium with {@link GPU_ARGS}. Without `channel` or
 * `executablePath`, falls back to the system Google Chrome when Playwright's
 * own browser is not installed.
 */
export async function launchBrowser(
  options: LaunchBrowserOptions = {},
): Promise<Browser> {
  const { chromium } = await import("playwright");
  const launch: LaunchOptions = {
    headless: options.headless ?? true,
    channel: options.channel,
    executablePath: options.executablePath,
    args: [
      ...GPU_ARGS,
      ...(options.uncappedFrameRate ? UNCAPPED_FRAME_RATE_ARGS : []),
      ...(options.args ?? []),
    ],
  };
  try {
    return await chromium.launch(launch);
  } catch (e) {
    if (
      options.channel ||
      options.executablePath ||
      !/Executable doesn't exist/.test(String(e))
    ) {
      throw e;
    }
    console.warn(
      'navara-testing: Playwright\'s Chromium is not installed; using the system Google Chrome (channel "chrome")',
    );
    return chromium.launch({ ...launch, channel: "chrome" });
  }
}

export type NetCacheOptions = {
  dir: string;
  /**
   * `record` fetches misses and stores the 2xx responses (a failure is
   * passed on, not replayed); `replay` answers misses 404 so a run cannot
   * silently reach the network.
   */
  mode?: "record" | "replay";
  /** Requests served live; default: localhost, data: and blob: URLs. */
  passthrough?: (url: string) => boolean;
};

export type NetCacheStats = {
  hit: number;
  miss: number;
  bytes: number;
  local: number;
  missed: string[];
  /** Misses fetched but not stored: `<status|failure> <url>`. */
  notStored: string[];
};

const isLocal = (url: string) =>
  /^(https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]|data:|blob:)/.test(url);

/**
 * Serves external requests from `dir`, keyed by method and URL, so every
 * variant and repetition sees identical bytes. Only 2xx responses are
 * stored: a 5xx, a 429 or a network error passes through and is fetched
 * again next time instead of replaying as the same failure.
 */
export async function routeNetCache(
  context: Pick<BrowserContext, "route">,
  options: NetCacheOptions,
): Promise<NetCacheStats> {
  const { dir, mode = "record", passthrough = isLocal } = options;
  mkdirSync(dir, { recursive: true });
  const stats: NetCacheStats = {
    hit: 0,
    miss: 0,
    bytes: 0,
    local: 0,
    missed: [],
    notStored: [],
  };
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = req.url();
    if (passthrough(url)) {
      stats.local++;
      return route.continue();
    }
    const key = createHash("sha1")
      .update(`${req.method()} ${url}`)
      .digest("hex");
    const file = path.join(dir, key);
    if (existsSync(file)) {
      const meta = JSON.parse(readFileSync(`${file}.json`, "utf8"));
      const body = readFileSync(file);
      stats.hit++;
      stats.bytes += body.length;
      return route.fulfill({
        status: meta.status,
        headers: meta.headers,
        body,
      });
    }
    stats.miss++;
    stats.missed.push(url);
    if (mode === "replay") return route.fulfill({ status: 404, body: "" });
    try {
      const res = await route.fetch();
      const body = await res.body();
      const headers = res.headers();
      // The body is stored decoded.
      delete headers["content-encoding"];
      delete headers["content-length"];
      headers["access-control-allow-origin"] = "*";
      if (res.ok()) {
        writeFileSync(file, body);
        writeFileSync(
          `${file}.json`,
          JSON.stringify({ url, status: res.status(), headers }),
        );
      } else {
        stats.notStored.push(`${res.status()} ${url}`);
      }
      stats.bytes += body.length;
      return route.fulfill({ status: res.status(), headers, body });
    } catch (e) {
      stats.notStored.push(`${String(e).slice(0, 100)} ${url}`);
      return route.abort();
    }
  });
  return stats;
}

/**
 * The extension of 3D Tiles content and subtrees. A tileset requests only
 * the content it lists or its subtrees mark available, so a 404 there is
 * broken data, not a source with no data, even on a `{level}/{x}/{y}` path.
 */
const TILES_3D_EXTENSION = /\.(?:b3dm|i3dm|pnts|cmpt|glb|gltf|subtree)$/i;

/**
 * The `{z}/{x}/{y}` template of a tile URL: one whose path ends in three
 * integer segments, with an optional extension other than 3D Tiles content
 * or a subtree. The query is left out. `undefined` for any other URL.
 */
export function tileTemplate(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const { origin, pathname } = new URL(url);
  const m = /\/\d+\/\d+\/\d+((?:\.[A-Za-z0-9]+)*)$/.exec(pathname);
  if (!m || TILES_3D_EXTENSION.test(m[1])) return undefined;
  return `${origin}${pathname.slice(0, m.index)}/{z}/{x}/{y}${m[1]}`;
}

/** Responses to tile URLs, by template: how many, and how many were 404. */
export type TileResponses = Map<string, { requests: number; notFound: number }>;

/**
 * The console line Chrome logs, at the resource's URL, for a load answered
 * 404 (`... status of 404 (Not Found)`; the status text may be empty).
 */
const LOAD_404 =
  /^Failed to load resource: the server responded with a status of 404\b/;

/**
 * One line per template with a 404. A template whose every request 404'd
 * may be a wrong URL rather than missing data, so its line asks to check
 * with the user.
 */
export function tile404Lines(tiles: TileResponses): string[] {
  const lines: string[] = [];
  for (const [template, { requests, notFound }] of [...tiles].sort()) {
    if (notFound === 0) continue;
    const line = `tile-404 ${template} ${notFound} of ${requests} requests`;
    lines.push(notFound === requests ? `check with the user: ${line}` : line);
  }
  return lines;
}

export type OpenPageOptions = {
  viewport?: { width: number; height: number };
  deviceScaleFactor?: number;
  netCache?: NetCacheOptions;
  /** Installs `globalThis.__navaraBench`; `false` leaves the page untouched. */
  bench?: BenchInitOptions | false;
  /**
   * What to wait for after loading: a registered `ThreeView` (needs the
   * Vite plugin or a probe page), `window.__navaraProbe`, or nothing.
   */
  waitFor?: "view" | "probe" | "none";
  timeoutMs?: number;
  /**
   * Closes the page and throws {@link timingRefusal}'s reason when its WASM
   * build is `dev` or `unknown`: for callers that measure time.
   */
  refuseDevWasm?: boolean;
};

export type OpenedPage = {
  context: BrowserContext;
  page: Page;
  /**
   * Page errors and console errors, in order, from the first load on, except
   * the line Chrome logs for a 404 of a tile URL as `failedRequests` defines
   * it (a replay miss's included: the miss counts in `failedRequests`).
   */
  errors: string[];
  /**
   * Responses with status >= 400 and requests that failed, from the first
   * load on, as `<status|failure> <method> <url>`, except those the page
   * aborted itself (`net::ERR_ABORTED`) and 404s of tile URLs, a source with
   * no data there. A tile URL's path ends in `{z}/{x}/{y}` without the
   * extension of 3D Tiles content or a subtree (`.b3dm`, `.i3dm`, `.pnts`,
   * `.cmpt`, `.glb`, `.gltf`, `.subtree`), which a tileset requests only
   * where it exists. Under a replayed net cache, a request the cache does
   * not hold is one whatever its URL (`replay miss <method> <url>`): its 404
   * comes from the cache, not from the source.
   */
  failedRequests: string[];
  /**
   * Responses to tile URLs, as `failedRequests` defines them, by
   * `{z}/{x}/{y}` template; `close()` prints the templates with 404s
   * ({@link tile404Lines}).
   */
  tileResponses: TileResponses;
  net?: NetCacheStats;
  /** How the page's engine WASM was compiled. */
  wasm: WasmBuild;
  /** Whether the page exposed `window.__navaraProbe`. */
  probe: boolean;
  close(): Promise<void>;
};

/**
 * Why a page must not be timed, or `undefined` when it may: a dev build is
 * many times slower and reads as a regression, and an unknown one may be dev.
 */
export function timingRefusal(
  url: string,
  wasm: WasmBuild,
): string | undefined {
  if (wasm === "dev") {
    return `${url} runs a dev WASM build, many times slower than release: serve a release build (in the Navara repository, cargo make build-all) or pass --allow-dev`;
  }
  if (wasm === "unknown") {
    return `${url} does not report its WASM build (no registered view, or a WASM built before Core.buildKind): rebuild the WASM or pass --allow-dev`;
  }
  return undefined;
}

/**
 * Returns a logger that writes `navara-testing: <origin> wasm <build>,
 * probe <yes|no>` for the first page opened from an origin and again
 * whenever what that origin serves changes (a rebuild during the run).
 */
export function createPageHeaderLog(write: (line: string) => void) {
  const last = new Map<string, string>();
  return (url: string, wasm: WasmBuild, probe: boolean) => {
    const origin = new URL(url).origin;
    const line = `navara-testing: ${origin} wasm ${wasm}, probe ${probe ? "yes" : "no"}`;
    if (last.get(origin) === line) return;
    last.set(origin, line);
    write(line);
  };
}

const logPageHeader = createPageHeaderLog((line) => console.error(line));

/**
 * Opens `url` in a fresh context. Retries the load once: the first request
 * to a dev server with a fresh dep-optimizer cache can time out.
 */
export async function openPage(
  browser: Browser,
  url: string,
  options: OpenPageOptions = {},
): Promise<OpenedPage> {
  const {
    viewport = { width: 1280, height: 800 },
    deviceScaleFactor = 1,
    bench = {},
    waitFor = "view",
    timeoutMs = 180000,
    refuseDevWasm = false,
  } = options;
  const context = await browser.newContext({ viewport, deviceScaleFactor });
  const net = options.netCache
    ? await routeNetCache(context, options.netCache)
    : undefined;
  if (bench) await context.addInitScript(installBench, bench);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    // Chrome's line for a tile 404, which the response handler below leaves
    // out of the failed requests: the source has no data there.
    if (LOAD_404.test(m.text()) && tileTemplate(m.location().url)) return;
    errors.push(m.text().slice(0, 300));
  });
  const failedRequests: string[] = [];
  const tileResponses: TileResponses = new Map();
  // In replay mode every miss is answered 404 by the cache, so a URL among
  // the misses never reached its source.
  const replayMiss = (url: string) =>
    options.netCache?.mode === "replay" && !!net?.missed.includes(url);
  page.on("response", (r) => {
    if (replayMiss(r.url())) {
      failedRequests.push(
        `replay miss ${r.request().method()} ${r.url()}`.slice(0, 300),
      );
      return;
    }
    const template = tileTemplate(r.url());
    if (template) {
      const counts = tileResponses.get(template) ?? {
        requests: 0,
        notFound: 0,
      };
      counts.requests++;
      if (r.status() === 404) counts.notFound++;
      tileResponses.set(template, counts);
      if (r.status() === 404) return;
    }
    if (r.status() >= 400)
      failedRequests.push(
        `${r.status()} ${r.request().method()} ${r.url()}`.slice(0, 300),
      );
  });
  page.on("requestfailed", (r) => {
    const failure = r.failure()?.errorText ?? "failed";
    // The page cancelled it (an AbortController, a navigation): no response
    // went missing.
    if (failure === "net::ERR_ABORTED") return;
    failedRequests.push(`${failure} ${r.method()} ${r.url()}`.slice(0, 300));
  });
  const ready = async () => {
    if (waitFor === "view") await waitForView(page, timeoutMs);
    else if (waitFor === "probe") await waitForProbe(page, timeoutMs);
  };
  const load = async () => {
    try {
      await page.goto(url, { timeout: timeoutMs });
      await ready();
    } catch {
      await page.reload({ timeout: timeoutMs });
      await ready();
    }
    return page.evaluate(() => {
      const g = globalThis as unknown as {
        __navaraBench?: { views: { _core?: { buildKind?: () => unknown } }[] };
        __navaraProbe?: unknown;
      };
      return {
        buildKind: g.__navaraBench?.views[0]?._core?.buildKind?.(),
        probe: !!g.__navaraProbe,
      };
    });
  };
  let seen: Awaited<ReturnType<typeof load>>;
  try {
    seen = await load();
  } catch (e) {
    // The retry failed too: nothing else will close this context.
    await context.close();
    throw e;
  }
  const wasm = wasmBuildOf(seen.buildKind);
  logPageHeader(url, wasm, seen.probe);
  const refusal = refuseDevWasm ? timingRefusal(url, wasm) : undefined;
  if (refusal) {
    await context.close();
    throw new Error(refusal);
  }
  return {
    context,
    page,
    errors,
    failedRequests,
    tileResponses,
    net,
    wasm,
    probe: seen.probe,
    close: async () => {
      for (const line of tile404Lines(tileResponses)) console.error(line);
      await context.close();
    },
  };
}

type BenchWindow = { __navaraBench: BenchApi };

/** Waits until a `ThreeView` is registered and initialized. */
export async function waitForView(page: Page, timeoutMs = 120000) {
  await page.waitForFunction(
    () =>
      (globalThis as unknown as Partial<BenchWindow>).__navaraBench?.views[0]
        ?._core,
    null,
    { timeout: timeoutMs },
  );
}

/** Waits until the page exposed `window.__navaraProbe`. */
export async function waitForProbe(page: Page, timeoutMs = 120000) {
  await page.waitForFunction(
    () => (globalThis as { __navaraProbe?: unknown }).__navaraProbe,
    null,
    { timeout: timeoutMs },
  );
}
