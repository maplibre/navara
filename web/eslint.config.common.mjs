import eslintComments from "@eslint-community/eslint-plugin-eslint-comments";
import { globalIgnores } from "eslint/config";
import reearthConfig from "eslint-config-reearth";

/** The name of each config `restrictImports` returns. */
export const RESTRICT_IMPORTS = "navara/restrict-imports";

/**
 * A config that keeps `files` from importing a module whose specifier
 * `restricted` (a regular expression source) matches, statically, by
 * re-export, by `import()` (in a type too) or by `require`, and that rejects a disable
 * comment in them without its reason (`-- <why>`). On a file two of these
 * configs cover, the later one's options replace the earlier one's, so their
 * `files` must not overlap.
 */
export const restrictImports = ({ files, ignores = [], restricted, message }) => {
  // `/` cannot be written inside an esquery regular expression.
  const selectorRegex = restricted.replaceAll("/", "\\u002F");
  return {
    name: RESTRICT_IMPORTS,
    files,
    ignores,
    plugins: { "@eslint-community/eslint-comments": eslintComments },
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ regex: restricted, message }] },
      ],
      "no-restricted-syntax": [
        "error",
        { selector: "ImportExpression[source.type!='Literal']", message },
        { selector: `ImportExpression[source.value=/${selectorRegex}/]`, message },
        // `import("…")` in a type, which no-restricted-imports does not read.
        { selector: `TSImportType[source.value=/${selectorRegex}/]`, message },
        {
          selector: `CallExpression[callee.name='require'][arguments.0.value=/${selectorRegex}/]`,
          message,
        },
      ],
      "@eslint-community/eslint-comments/require-description": "error",
    },
  };
};

const TEMPORAL =
  "Calendar math, time zones and date strings use Temporal (temporal-polyfill). A `Date` only crosses the public API or a dependency's: `new Date(ms)`, `date.getTime()`.";

/** @type { import("eslint").Linter.Config[] } */
export default [
  ...reearthConfig("navara_three"),
  {
    rules: {
      "import/no-extraneous-dependencies": "off",
      // The prefer-top-level fixer (enabled by eslint-config-reearth 0.4.0)
      // interacts badly with @typescript-eslint/consistent-type-imports and
      // moves value imports into `import type` statements, breaking runtime
      // code. Keep the repo's inline `type` specifier style instead.
      "import/consistent-type-specifier-style": "off",
      // Disabled: the `separate-type-imports` fixer in typescript-eslint
      // 8.60-8.65 wraps a whole mixed import (values + inline type specifiers)
      // in `import type`, type-erasing runtime values. Inline `type` specifiers
      // are purely stylistic (type erasure is driven by the compiler, not this
      // rule), so rather than churn every import to satisfy it, turn it off.
      "@typescript-eslint/consistent-type-imports": "off",
      // Ref: https://github.com/eslint/eslint/issues/19134#issuecomment-2480588649
      "@typescript-eslint/no-unused-expressions": [
        "error",
        {
          allowShortCircuit: true,
        },
      ],
    },
  },
  // Before the import restrictions below, whose `no-restricted-syntax` options
  // replace these on the files they cover.
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["**/*.test.{ts,tsx}", "src/testing/**", "src/test-utils/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "MemberExpression[object.name='Date'][property.name=/^(parse|UTC)$/]",
          message: TEMPORAL,
        },
        {
          selector: "NewExpression[callee.name='Date'][arguments.length>1]",
          message: TEMPORAL,
        },
        {
          selector:
            "NewExpression[callee.name='Date'] > :matches(TemplateLiteral, Literal[raw=/^[\"']/]).arguments",
          message: TEMPORAL,
        },
        {
          selector:
            "CallExpression[callee.property.name=/^((get|set)(UTC)?(FullYear|Month|Date|Day|Hours|Minutes|Seconds|Milliseconds)|getTimezoneOffset|to(ISO|UTC|Date|Time|LocaleDate|LocaleTime)String)$/]",
          message: TEMPORAL,
        },
      ],
    },
  },
  // A model of a model-based test cannot import the code it checks
  // (navara-verify references/model-based.md).
  restrictImports({
    files: ["**/*.model.ts"],
    restricted: "^(?!fast-check$|\\.\\.?/(?:.*/)?[^/]+\\.model(?:\\.ts)?$)",
    message:
      "A model imports only fast-check and other *.model.ts files: compute it in the model.",
  }),
  globalIgnores(["dist/**/*", "dist-example/**/*", "*/public"]),
];
