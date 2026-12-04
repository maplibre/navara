import { defineConfig } from "vite";

import { dts } from "../../vite.config.common";

// A Node package: the library and the CLI, built for Node. `index` itself
// imports nothing from Node.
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
      output: { chunkFileNames: "[name]-[hash].js" },
    },
  },
});
