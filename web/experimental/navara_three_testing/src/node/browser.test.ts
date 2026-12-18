// Faults planted by hand in browser.ts, each caught here: routeNetCache
// storing a non-2xx response, leaving a network error out of notStored, or
// fetching a miss in replay mode; wasmBuildOf (../wasmBuild.ts) passing an
// unreported value through; timingRefusal letting dev or unknown pass, or
// refusing debug; openPage ignoring refuseDevWasm, refusing without it,
// leaving a refused page's context open, or not reading the page's build;
// the header log printing every page, or not again after a rebuild;
// openPage leaving the context open when the retried load fails too;
// openPage counting a request the page aborted (net::ERR_ABORTED) as failed,
// or dropping every failed request; a tile 404 counted as failed; every
// tile response exempted (500, 403, network errors); close() printing no
// tile-404 line; the "check with the user:" prefix dropped for a template
// that only 404s; tileTemplate keeping the query, or accepting a path that
// ends in two integer segments; a replay miss on a tile URL taken for the
// source's 404 (not failed, and counted as a tile 404), or a replay miss
// checked in record mode, where a miss reaches the source; Chrome's console
// line for a tile 404 counted as a page error, or every error at a tile URL
// left out (no text check), every such line left out (no URL check), any
// line containing "404" left out, warnings counted, or the line kept for a
// tile the replayed cache does not hold; a 3D Tiles content or subtree URL
// taken for a tile URL (no extension check, a case-sensitive one, or subtree,
// glb or b3dm left out of it).
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { wasmBuildOf } from "../wasmBuild.js";

import {
  createPageHeaderLog,
  openPage,
  routeNetCache,
  tileTemplate,
  timingRefusal,
  type NetCacheOptions,
} from "./browser.js";

type Upstream = { status: number; body: string } | Error;

/** How Chrome's console line for a failed load begins. */
const LOAD_FAILED = "Failed to load resource:";

/**
 * A browser context whose requests reach `upstream`; `request(url)` returns
 * what the page got: a fulfilled status and body, or "aborted".
 */
async function cachedContext(
  options: NetCacheOptions,
  upstream: (url: string) => Upstream,
) {
  let handler: ((route: unknown) => Promise<unknown>) | undefined;
  const fetched: string[] = [];
  const context = {
    route: async (_: string, h: typeof handler) => {
      handler = h;
    },
  };
  const stats = await routeNetCache(context as never, options);
  const request = async (url: string) => {
    let got: { status: number; body: string } | string = "unanswered";
    await handler?.({
      request: () => ({ url: () => url, method: () => "GET" }),
      continue: async () => {
        got = "continued";
      },
      abort: async () => {
        got = "aborted";
      },
      fulfill: async (r: { status: number; body: Buffer | string }) => {
        got = { status: r.status, body: String(r.body) };
      },
      fetch: async () => {
        fetched.push(url);
        const u = upstream(url);
        if (u instanceof Error) throw u;
        return {
          ok: () => u.status >= 200 && u.status < 300,
          status: () => u.status,
          body: async () => Buffer.from(u.body),
          headers: () => ({ "content-type": "text/plain" }),
        };
      },
    });
    return got;
  };
  return { stats, request, fetched };
}

describe("routeNetCache", () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = mkdtempSync(path.join(tmpdir(), "netcache-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true });
  });

  it("stores a 2xx response and replays it", async () => {
    const dir = tmp();
    const ctx = await cachedContext({ dir }, () => ({
      status: 200,
      body: "tile",
    }));
    expect(await ctx.request("https://x.test/a")).toEqual({
      status: 200,
      body: "tile",
    });
    expect(await ctx.request("https://x.test/a")).toEqual({
      status: 200,
      body: "tile",
    });
    expect(ctx.fetched).toEqual(["https://x.test/a"]);
    expect(ctx.stats).toMatchObject({ hit: 1, miss: 1, notStored: [] });
  });

  it.each([503, 429, 404])(
    "passes a %i on without storing it",
    async (status) => {
      const dir = tmp();
      let n = 0;
      const ctx = await cachedContext({ dir }, () =>
        n++ ? { status: 200, body: "tile" } : { status, body: "busy" },
      );
      expect(await ctx.request("https://x.test/a")).toEqual({
        status,
        body: "busy",
      });
      expect(readdirSync(dir)).toEqual([]);
      // Fetched again, not replayed as the same failure.
      expect(await ctx.request("https://x.test/a")).toEqual({
        status: 200,
        body: "tile",
      });
      expect(ctx.fetched).toHaveLength(2);
      expect(ctx.stats.notStored).toEqual([`${status} https://x.test/a`]);
    },
  );

  it("aborts on a network error without storing it", async () => {
    const dir = tmp();
    const ctx = await cachedContext({ dir }, () => new Error("ECONNRESET"));
    expect(await ctx.request("https://x.test/a")).toBe("aborted");
    expect(readdirSync(dir)).toEqual([]);
    expect(ctx.stats.notStored[0]).toMatch(/ECONNRESET https:\/\/x\.test\/a$/);
  });

  it("answers a miss 404 in replay mode and passes localhost through", async () => {
    const dir = tmp();
    const ctx = await cachedContext({ dir, mode: "replay" }, () => ({
      status: 200,
      body: "tile",
    }));
    expect(await ctx.request("https://x.test/a")).toEqual({
      status: 404,
      body: "",
    });
    expect(await ctx.request("http://localhost:5173/a.js")).toBe("continued");
    expect(ctx.fetched).toEqual([]);
  });
});

describe("WASM build", () => {
  it("takes only a build the engine reports", () => {
    expect(wasmBuildOf("release")).toBe("release");
    expect(wasmBuildOf("debug")).toBe("debug");
    expect(wasmBuildOf("dev")).toBe("dev");
    expect(wasmBuildOf(undefined)).toBe("unknown");
    expect(wasmBuildOf("Release")).toBe("unknown");
  });

  it("refuses to time a dev or unknown build", () => {
    expect(timingRefusal("http://a/x", "release")).toBeUndefined();
    expect(timingRefusal("http://a/x", "debug")).toBeUndefined();
    expect(timingRefusal("http://a/x", "dev")).toMatch(
      /^http:\/\/a\/x runs a dev WASM build.*--allow-dev$/,
    );
    expect(timingRefusal("http://a/x", "unknown")).toMatch(
      /does not report its WASM build.*--allow-dev$/,
    );
  });

  it("prints a header per origin, and again when its build changes", () => {
    const lines: string[] = [];
    const log = createPageHeaderLog((l) => lines.push(l));
    log("http://localhost:5195/a.html", "release", true);
    log("http://localhost:5195/b.html", "release", true);
    log("http://localhost:5196/a.html", "dev", false);
    log("http://localhost:5195/a.html", "dev", true);
    log("http://localhost:5195/c.html", "dev", true);
    expect(lines).toEqual([
      "navara-testing: http://localhost:5195 wasm release, probe yes",
      "navara-testing: http://localhost:5196 wasm dev, probe no",
      "navara-testing: http://localhost:5195 wasm dev, probe yes",
    ]);
  });

  /** A browser whose page reports `wasm` from `Core.buildKind()`. */
  const fakeBrowser = (wasm: string | undefined) => {
    const state = { closed: 0 };
    const page = {
      on: () => {},
      goto: async () => {},
      evaluate: async () => ({ buildKind: wasm, probe: true }),
    };
    const context = {
      addInitScript: async () => {},
      newPage: async () => page,
      close: async () => {
        state.closed++;
      },
    };
    return { state, browser: { newContext: async () => context } as never };
  };

  it("refuses a dev page when asked, closing its context", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dev = fakeBrowser("dev");
    await expect(
      openPage(dev.browser, "http://localhost:1/x", {
        waitFor: "none",
        refuseDevWasm: true,
      }),
    ).rejects.toThrow(/runs a dev WASM build/);
    expect(dev.state.closed).toBe(1);

    const allowed = await openPage(dev.browser, "http://localhost:1/x", {
      waitFor: "none",
    });
    expect(allowed).toMatchObject({ wasm: "dev", probe: true });

    const release = fakeBrowser("release");
    const opened = await openPage(release.browser, "http://localhost:1/x", {
      waitFor: "none",
      refuseDevWasm: true,
    });
    expect(opened.wasm).toBe("release");
    expect(release.state.closed).toBe(0);
    vi.restoreAllMocks();
  });

  it("counts failed requests, except those the page aborted itself", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { opened, fail, respond } = await openFakePage();
    // An AbortController the engine cancels a stale tile fetch with.
    fail("net::ERR_ABORTED", "https://x/1.png");
    fail("net::ERR_CONNECTION_REFUSED", "https://x/2.png");
    respond(404, "https://x/3.png");
    expect(opened.failedRequests).toEqual([
      "net::ERR_CONNECTION_REFUSED GET https://x/2.png",
      "404 GET https://x/3.png",
    ]);
    vi.restoreAllMocks();
  });

  it("closes the context when the retried load fails too", async () => {
    const failing = fakeBrowser("release");
    const page = {
      on: () => {},
      goto: async () => {
        throw new Error("timeout");
      },
      reload: async () => {
        throw new Error("timeout again");
      },
    };
    const context = {
      addInitScript: async () => {},
      newPage: async () => page,
      close: async () => {
        failing.state.closed++;
      },
    };
    await expect(
      openPage({ newContext: async () => context } as never, "http://x/", {
        waitFor: "none",
      }),
    ).rejects.toThrow("timeout again");
    expect(failing.state.closed).toBe(1);
  });
});

/**
 * `openPage` on a fake page; `respond`, `fail` and `log` fire its response,
 * requestfailed and console events, and `request` sends a request through the context's
 * route (the net cache), which fires the response it answers.
 */
async function openFakePage(netCache?: NetCacheOptions) {
  const handlers = new Map<string, (arg: unknown) => void>();
  let route: ((r: unknown) => Promise<unknown>) | undefined;
  const page = {
    on: (event: string, handler: (arg: unknown) => void) =>
      handlers.set(event, handler),
    goto: async () => {},
    evaluate: async () => ({ buildKind: "release", probe: true }),
  };
  const context = {
    route: async (_: string, h: typeof route) => {
      route = h;
    },
    addInitScript: async () => {},
    newPage: async () => page,
    close: async () => {},
  };
  const opened = await openPage(
    { newContext: async () => context } as never,
    "http://localhost:1/x",
    { waitFor: "none", netCache },
  );
  const respond = (status: number, url: string) =>
    handlers.get("response")?.({
      status: () => status,
      url: () => url,
      request: () => ({ method: () => "GET" }),
    });
  return {
    opened,
    request: (url: string) =>
      route?.({
        request: () => ({ url: () => url, method: () => "GET" }),
        fulfill: async (r: { status: number }) => respond(r.status, url),
        fetch: async () => ({
          ok: () => false,
          status: () => 404,
          body: async () => Buffer.from(""),
          headers: () => ({}),
        }),
      }),
    respond,
    /** A console message, as Chrome logs a failed load: at the resource's URL. */
    log: (
      text: string,
      { url, type = "error" }: { url: string; type?: string },
    ) =>
      handlers.get("console")?.({
        type: () => type,
        text: () => text,
        location: () => ({ url, lineNumber: 0, columnNumber: 0 }),
      }),
    fail: (errorText: string, url: string) =>
      handlers.get("requestfailed")?.({
        failure: () => ({ errorText }),
        method: () => "GET",
        url: () => url,
      }),
  };
}

describe("tile 404s", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("names the {z}/{x}/{y} template of a tile URL", () => {
    expect(tileTemplate("https://t.test/dem/14/14552/6451.png?k=1")).toBe(
      "https://t.test/dem/{z}/{x}/{y}.png",
    );
    expect(tileTemplate("https://t.test/v/3/7/2")).toBe(
      "https://t.test/v/{z}/{x}/{y}",
    );
    expect(tileTemplate("https://t.test/v/3/7/2.vector.pbf")).toBe(
      "https://t.test/v/{z}/{x}/{y}.vector.pbf",
    );
    for (const url of [
      "https://t.test/a/tileset.json",
      "https://t.test/a/7/2.png",
      "https://t.test/a/3/x/2.png",
      "https://t.test/a/3/7/2/b.glb",
    ]) {
      expect(tileTemplate(url)).toBeUndefined();
    }
  });

  it("takes no 3D Tiles content or subtree for a tile URL, on a {level}/{x}/{y} path either", () => {
    for (const ext of [
      "subtree",
      "b3dm",
      "i3dm",
      "pnts",
      "cmpt",
      "glb",
      "gltf",
      "B3DM",
    ]) {
      expect(
        tileTemplate(`https://t.test/t/content/3/2/1.${ext}`),
      ).toBeUndefined();
    }
    // An octree's {level}/{x}/{y}/{z}.
    expect(
      tileTemplate("https://t.test/t/content/3/2/1/0.glb"),
    ).toBeUndefined();
    for (const ext of ["pbf", "mvt", "png", "webp", "terrain"]) {
      expect(tileTemplate(`https://t.test/t/3/2/1.${ext}`)).toBe(
        `https://t.test/t/{z}/{x}/{y}.${ext}`,
      );
    }
  });

  it("does not count a tile 404 as a failed request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { opened, respond } = await openFakePage();
    respond(404, "https://t.test/dem/15/29104/12902.png");
    respond(200, "https://t.test/dem/14/14552/6451.png");
    expect(opened.failedRequests).toEqual([]);
  });

  it("does not count Chrome's console line for a tile 404 as a page error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { opened, respond, log } = await openFakePage();
    // Chrome logs this line after the response event, at the tile's URL.
    respond(404, "https://t.test/v/7/115/48.pbf");
    log(`${LOAD_FAILED} the server responded with a status of 404 ()`, {
      url: "https://t.test/v/7/115/48.pbf",
    });
    log(
      `${LOAD_FAILED} the server responded with a status of 404 (Not Found)`,
      {
        url: "https://t.test/dem/15/29104/12902.png",
      },
    );
    expect(opened.errors).toEqual([]);
    expect(opened.failedRequests).toEqual([]);
  });

  it("still counts an error line for a load that is no tile 404 and other errors at a tile URL, but no warning", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { opened, log } = await openFakePage();
    const lines = [
      [
        `${LOAD_FAILED} the server responded with a status of 404 ()`,
        "https://t.test/a/tileset.json",
      ],
      [
        `${LOAD_FAILED} the server responded with a status of 500 ()`,
        "https://t.test/v/7/115/48.pbf",
      ],
      [
        `${LOAD_FAILED} net::ERR_CONNECTION_RESET`,
        "https://t.test/v/7/115/49.pbf",
      ],
      ["Uncaught Error: status of 404", "https://t.test/v/7/115/50.pbf"],
    ] as const;
    for (const [text, url] of lines) log(text, { url });
    log("WebGL: too many errors, no more errors will be reported", {
      url: "https://t.test/a/tileset.json",
      type: "warning",
    });
    expect(opened.errors).toEqual(lines.map(([text]) => text));
  });

  it("fails a 404 on 3D Tiles content or a subtree and counts Chrome's line for it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { opened, respond, log } = await openFakePage();
    const line = `${LOAD_FAILED} the server responded with a status of 404 ()`;
    const urls = [
      "https://t.test/t/subtrees/3/2/1.subtree",
      "https://t.test/t/content/3/2/1.b3dm",
    ];
    for (const url of urls) {
      respond(404, url);
      log(line, { url });
    }
    expect(opened.failedRequests).toEqual(urls.map((u) => `404 GET ${u}`));
    expect(opened.errors).toEqual([line, line]);
    expect(opened.tileResponses.size).toBe(0);
  });

  it("still fails a 404 that is no tile, and a tile's other errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { opened, respond, fail } = await openFakePage();
    respond(404, "https://t.test/a/tileset.json");
    respond(500, "https://t.test/dem/15/29104/12902.png");
    respond(403, "https://t.test/dem/15/29104/12903.png");
    fail("net::ERR_CONNECTION_RESET", "https://t.test/dem/15/29104/12904.png");
    expect(opened.failedRequests).toEqual([
      "404 GET https://t.test/a/tileset.json",
      "500 GET https://t.test/dem/15/29104/12902.png",
      "403 GET https://t.test/dem/15/29104/12903.png",
      "net::ERR_CONNECTION_RESET GET https://t.test/dem/15/29104/12904.png",
    ]);
  });

  it("fails a tile the replayed cache does not hold, which is no tile 404, and leaves Chrome's line for it out of errors", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) => lines.push(line));
    const dir = mkdtempSync(path.join(tmpdir(), "netcache-"));
    try {
      const { opened, request, log } = await openFakePage({
        dir,
        mode: "replay",
      });
      await request("https://t.test/dem/15/1/1.png");
      log(`${LOAD_FAILED} the server responded with a status of 404 ()`, {
        url: "https://t.test/dem/15/1/1.png",
      });
      // Chrome's line for a tile 404 is no error, the cache's 404 included;
      // the miss itself still counts as a failed request.
      expect(opened.failedRequests).toEqual([
        "replay miss GET https://t.test/dem/15/1/1.png",
      ]);
      expect(opened.errors).toEqual([]);
      lines.length = 0;
      await opened.close();
      expect(lines).toEqual([]);

      // Recording, the miss reached the source: its 404 is the source's.
      const rec = await openFakePage({ dir, mode: "record" });
      await rec.request("https://t.test/dem/15/1/1.png");
      expect(rec.opened.failedRequests).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("reports tile 404s per template, and asks to check a template that only 404s", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) => lines.push(line));
    const { opened, respond } = await openFakePage();
    respond(404, "https://t.test/dem/15/1/1.png");
    respond(404, "https://t.test/dem/15/1/2.png");
    respond(200, "https://t.test/dem/14/1/1.png");
    respond(404, "https://t.test/typo/3/1/1.pbf");
    respond(404, "https://t.test/typo/3/1/2.pbf");
    respond(200, "https://t.test/osm/3/1/2.png");
    lines.length = 0;
    await opened.close();
    expect(lines).toEqual([
      "tile-404 https://t.test/dem/{z}/{x}/{y}.png 2 of 3 requests",
      "check with the user: tile-404 https://t.test/typo/{z}/{x}/{y}.pbf 2 of 2 requests",
    ]);
  });
});
