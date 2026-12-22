import { defineConfig } from "vite";
import tsconfig from "vite-tsconfig-paths";

import { commonConfig, composePlugins, dts } from "../vite.config.common";

export default defineConfig((env) => {
  const common = commonConfig("NavaraThreePlugins", env);
  return {
    ...common,
    plugins: composePlugins(env, [
      tsconfig({ configNames: ["tsconfig.build.json"] }),
      dts({
        tsconfigPath: "./tsconfig.build.json",
        bundleTypes: true,
      }),
    ]),
    build: {
      ...common.build,
      rollupOptions: {
        ...common.build.rollupOptions,
        external: [
          "@navaramap/material-schema",
          "@navaramap/three",
          "@navaramap/three-default-descs",
          "@navaramap/three-default-plugin",
          "postprocessing",
          "temporal-polyfill/implementation",
          "three",
          "tweakpane",
        ],
      },
    },
  };
});
