import { playwright } from "@vitest/browser-playwright";
import { mergeConfig } from "vite";
import { defineConfig } from "vitest/config";

import viteConfig from "./vite.config";

// The descriptors' shader cases (`*.browser.test.ts`), drawn on WebGL2 in
// Chromium by `pnpm test:browser`, which the repository's `pnpm test` runs
// after the unit tests. Without NAVARA_TEST_GPU, headless Chromium draws
// with SwiftShader; with it, the installed Chrome draws on the machine's GPU
// (ANGLE Metal on macOS). As in web/navara_three/vitest.browser.config.ts.
export default defineConfig((env) => {
  const { test: _unit, ...base } = viteConfig(env);
  return mergeConfig(base, {
    // The other workspace packages resolve to their builds, as for the unit
    // tests: one copy of each, as an application gets them.
    resolve: {
      dedupe: ["three"],
    },
    optimizeDeps: {
      include: ["three", "postprocessing", "@takram/three-geospatial/shaders"],
    },
    test: {
      include: ["src/**/*.browser.test.ts"],
      setupFiles: ["../navara_three/vitest.browser.setup.ts"],
      provide: { hardwareGpu: !!process.env.NAVARA_TEST_GPU },
      silent: false,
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
