import commonConfig, { restrictImports } from "../../eslint.config.common.mjs";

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
  // An oracle cannot import the engine it checks (navara-verify
  // references/test-management.md, "Validating an oracle"); these are the
  // modules scripts/check-harness.mjs counts as oracles.
  restrictImports({
    files: ["src/node/*.ts"],
    ignores: [
      "src/node/index.ts",
      "src/node/*.test.ts",
      "src/node/*.spec.ts",
      "src/node/*.test-helper.ts",
      // A model here keeps the model block's rules, which are stricter.
      "src/node/*.model.ts",
    ],
    restricted: "^@navaramap/(?!three-testing(?:/|$))",
    message:
      "An oracle computes its expectation without the engine it checks: import only @navaramap/three-testing.",
  }),
];
