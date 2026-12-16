import { fileURLToPath } from "node:url";

import { playwright } from "@vitest/browser-playwright";
import { mergeConfig } from "vite";
import { defineConfig } from "vitest/config";

import viteConfig from "./vite.config";

// Tests that need a real WebGL2 context (`*.browser.test.ts`), run in
// Chromium by `pnpm test:browser`, which the repository's `pnpm test` (and
// so `cargo make test`) runs after the unit tests. Without
// NAVARA_TEST_GPU, headless Chromium draws with SwiftShader; with it, the
// installed Chrome draws on the machine's GPU (ANGLE Metal on macOS),
// whose rounding can differ: a test may catch a fault on one and not the
// other.
// A separate file: scripts/mutants.mjs skips a package whose vite.config.ts
// enables browser mode.
/** A workspace package's sources, by a path relative to this file. */
const source = (relative: string) =>
  fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig((env) => {
  // The unit tests' settings (jsdom, the exclusion of these files) stay out.
  const { test: _unit, ...base } = viteConfig(env);
  return mergeConfig(base, {
    resolve: {
      // A test that boots ThreeView with DefaultPlugin runs them from
      // source, as the example dev server does: the descriptors then share
      // the test's `@navaramap/three` module (one ThreeView class, one
      // three), their stack frames name their source files, and the worker
      // runs as it does in development (its built output fixes the mode
      // at build time).
      alias: {
        "@navaramap/three": source("./src"),
        "@navaramap/three-default-plugin": source(
          "../navara_three_default_plugin/src",
        ),
        "@navaramap/three-default-descs": source(
          "../navara_three_default_descs/src",
        ),
        "@navaramap/worker": source("../navara_worker/src"),
        "@navaramap/font": source("../navara_font/src"),
      },
    },
    // Pre-bundled up front: a dependency found mid-run reloads the page and
    // reruns the tests.
    optimizeDeps: {
      include: [
        "three",
        "postprocessing",
        "@takram/three-geospatial/shaders",
        // Imported on first use by the descriptor sweep: the glTF loader's
        // Draco decoder and the splat renderer.
        "draco3d/draco_decoder_nodejs.js",
        "@navaramap/three-default-descs > @sparkjsdev/spark",
      ],
    },
    test: {
      include: ["src/**/*.browser.test.ts"],
      setupFiles: ["./vitest.browser.setup.ts"],
      provide: { hardwareGpu: !!process.env.NAVARA_TEST_GPU },
      // Vitest hides a passing test's logs by default, and with them the
      // driver the setup file prints.
      silent: false,
      // SwiftShader compiles on the CPU, so a case slows with the machine's
      // load (up to 43 s at a load average of 21, past the default 15 s), as
      // when `cargo make test` runs the Rust tests beside it.
      testTimeout: 120_000,
      exclude: ["**/node_modules/**"],
      browser: {
        enabled: true,
        provider: playwright(
          process.env.NAVARA_TEST_GPU
            ? {
                launchOptions: {
                  channel: "chrome",
                  args: [
                    ...(process.platform === "darwin"
                      ? ["--use-angle=metal"]
                      : []),
                    "--enable-gpu",
                    "--ignore-gpu-blocklist",
                  ],
                },
              }
            : {},
        ),
        headless: true,
        instances: [{ browser: "chromium" }],
      },
    },
  });
});
