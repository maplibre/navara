import commonConfig from "../../eslint.config.common.mjs";

/** @type { import("eslint").Linter.Config[] } */
export default [
  ...commonConfig,
  {
    settings: {
      // The examples import this package by name, which resolves into dist/
      // (internal) only once it is built and is external before that;
      // import/order groups them the same either way.
      "import-x/internal-regex": "^@navaramap/three-testing(/|$)",
    },
  },
];
