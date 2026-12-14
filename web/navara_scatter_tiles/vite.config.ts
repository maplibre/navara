import { defineConfig } from "vite";

import { dts } from "../vite.config.common";

// A Node package: the library and the CLI, built for Node. The WASM module
// stays in `wasm/`, next to `dist/`, and is read from there at run time.
export default defineConfig({
  plugins: [dts({ bundleTypes: true, tsconfigPath: "./tsconfig.build.json" })],
  build: {
    ssr: true,
    target: "node22",
    outDir: "dist",
    lib: {
      entry: { index: "./src/index.ts", cli: "./src/cli.ts" },
      formats: ["es"],
      fileName: (_format, name) => `${name}.js`,
    },
    rollupOptions: {
      external: [/\/wasm\//],
      output: { chunkFileNames: "[name]-[hash].js" },
    },
  },
});
