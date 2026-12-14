import { defineConfig } from "vite";

// The CLI, the one Node entry, built apart from the browser entries so that
// no chunk of theirs can pull in Node modules. Runs after the browser build,
// into the same `dist`.
export default defineConfig({
  // A dependency, resolved at run time as the WASM beside it is. three, a
  // peer the command's users need not install, is bundled: the check loads
  // the group with the viewer's loader, which packs half floats with it.
  ssr: { external: ["@navaramap/engine-api"], noExternal: ["three"] },
  build: {
    ssr: true,
    target: "node22",
    outDir: "dist",
    emptyOutDir: false,
    lib: {
      entry: { cli: "./src/bin.ts" },
      formats: ["es"],
      fileName: (_format, name) => `${name}.js`,
    },
    rollupOptions: {
      output: { chunkFileNames: "[name]-[hash].js" },
    },
  },
});
