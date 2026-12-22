import commonConfig from "../../eslint.config.common.mjs";

/** @type { import("eslint").Linter.Config[] } */
export default [
  ...commonConfig,
  // An app, which passes `Date`s to the public API as users do.
  { ignores: ["**/*.model.ts"], rules: { "no-restricted-syntax": "off" } },
];
