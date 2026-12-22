import path from "node:path";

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
export default defineConfig((env) => {
  // The unit tests' settings (jsdom, the exclusion of these files) stay out.
  const { test: _unit, ...base } = viteConfig(env);
  return mergeConfig(base, {
    resolve: {
      // A test that draws with @navaramap/three-testing's helpers gets them
      // from source, on this package's source: a second copy of
      // @navaramap/three would patch three's ShaderLib a second time.
      alias: [
        {
          find: /^@navaramap\/three$/,
          replacement: path.resolve(import.meta.dirname, "src/index.ts"),
        },
        {
          find: /^@navaramap\/three-testing\/shaders$/,
          replacement: path.resolve(
            import.meta.dirname,
            "../experimental/navara_three_testing/src/shaderCases.ts",
          ),
        },
      ],
    },
    // Pre-bundled up front: a dependency found mid-run reloads the page and
    // reruns the tests.
    optimizeDeps: {
      include: [
        "three",
        "three/addons/libs/meshopt_decoder.module.js",
        "three/addons/loaders/GLTFLoader.js",
        "three-stdlib",
        "postprocessing",
        "@takram/three-atmosphere",
        "@takram/three-geospatial",
        "@takram/three-geospatial/shaders",
        "astronomy-engine",
        "lodash-es",
        "stats.js",
        "tiny-invariant",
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
