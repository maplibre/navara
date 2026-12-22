// node --test scripts/eslint-boundaries.test.mjs
//
// The import boundaries the ESLint configs of web/ set, run through the
// configs themselves: a TS model (`*.model.ts`, web/eslint.config.common.mjs)
// imports only fast-check and other models, and an oracle module of
// three-testing (web/experimental/navara_three_testing/eslint.config.mjs) no
// `@navaramap/` package but its own; a disable comment in either needs its
// reason. No file is covered by two of these restrictions, since the later
// one's options would replace the earlier one's. The packages' sources read
// and compute dates with Temporal, not with `Date`.
//
// Faults planted by hand in the configs, one at a time (17, all caught):
//   the model pattern allowing any relative path, or `fast-check/…`
//                                    a model imports only fast-check and ...
//   the `import()` selector, the non-literal `import()` selector, the
//     type-position `import()` selector or the `require` selector dropped, the `/` escape for the selector dropped
//     (the selector no longer parses)
//                                    a model imports only fast-check ...;
//                                    an oracle imports no engine package
//   require-description off          a disable comment needs its reason
//   the restriction applied to every file of the package
//                                    other files keep their imports
//   the oracle block's `files` moved to another directory, its `ignores`
//     dropped, or the pattern exempting `@navaramap/three-testingx`
//                                    an oracle imports no engine package;
//                                    the oracle block covers exactly the
//                                    modules check-harness counts
//   the oracle block's `ignores` of a model dropped
//                                    a model among the oracle modules keeps
//                                    the model rules; no file is covered by
//                                    two import restrictions
//   the name of a restriction dropped, a restriction added for a directory
//     with no file yet, which a model there would also match, or the oracle
//     block's `files` written with braces
//                                    no file is covered by two import
//                                    restrictions
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MODEL_PACKAGE = join(ROOT, "web/navara_three_flood_mesh");
const TESTING_PACKAGE = join(ROOT, "web/experimental/navara_three_testing");
const { ESLint } = createRequire(join(MODEL_PACKAGE, "package.json"))("eslint");
const BOUNDARY_RULES = new Set([
  "no-restricted-imports",
  "no-restricted-syntax",
  "@eslint-community/eslint-comments/require-description",
]);

const linters = new Map();
/** The boundary findings of `lines` linted as `path` in `pkg`, as `<line> <rule>`. */
async function lint(pkg, path, lines) {
  if (!linters.has(pkg)) linters.set(pkg, new ESLint({ cwd: pkg }));
  const [result] = await linters
    .get(pkg)
    .lintText(lines.join("\n") + "\n", { filePath: join(pkg, path) });
  const fatal = result.messages.filter((m) => m.fatal);
  assert.deepEqual(fatal, [], "the fixture parses");
  return result.messages
    .filter((m) => BOUNDARY_RULES.has(m.ruleId))
    .map((m) => `${m.line} ${m.ruleId.replace(/.*\//, "")}`);
}

test("a model imports only fast-check and other models, statically or not", async () => {
  const found = await lint(MODEL_PACKAGE, "src/testing/probe.model.ts", [
    'import { run } from "../system";', // 1
    'import type { Desc } from "./desc";', // 2
    'export { Mesh } from "@navaramap/three";', // 3
    'export * from "./util";', // 4
    'import "./setup";', // 5
    'import "./setup.model.mjs";', // 6
    'import { arb } from "fast-check/lib/arbitrary";', // 7
    'const a = await import("./model");', // 8
    "const b = await import(`./${a}`);", // 9
    'const c = require("../c");', // 10
    'export type T = import("../desc").Desc;', // 11
    'export type U = typeof import("@navaramap/three");', // 12
    'import fc from "fast-check";', // 13: allowed from here on
    'export type V = import("./v.model").V;',
    'import { d } from "./d.model";',
    'import type { E } from "../e/e.model.ts";',
    'export { f } from "./f/f.model";',
    'const g = await import("./g.model");',
    '// import { h } from "../h";',
    "export const used = [run, a, b, c, fc, d, g, arb];",
    "export type Used = [Desc, E];",
  ]);
  assert.deepEqual(found, [
    "1 no-restricted-imports",
    "2 no-restricted-imports",
    "3 no-restricted-imports",
    "4 no-restricted-imports",
    "5 no-restricted-imports",
    "6 no-restricted-imports",
    "7 no-restricted-imports",
    "8 no-restricted-syntax",
    "9 no-restricted-syntax",
    "10 no-restricted-syntax",
    "11 no-restricted-syntax",
    "12 no-restricted-syntax",
  ]);
});

test("a disable comment needs its reason", async () => {
  const found = await lint(MODEL_PACKAGE, "src/testing/probe.model.ts", [
    "// eslint-disable-next-line no-restricted-imports", // 1
    'import { a } from "../a";',
    "// eslint-disable-next-line no-restricted-imports -- the units are the input's",
    'import { b } from "../b";',
    "export const used = [a, b];",
  ]);
  assert.deepEqual(found, ["1 require-description"]);
});

test("the engine's sources use Temporal, not the calendar of Date", async () => {
  const lines = [
    'export const a = Date.parse("2024-01-01");', // 1
    "export const b = Date.UTC(2024, 0, 1);", // 2
    "export const c = new Date(2024, 0, 1);", // 3
    'export const d = new Date("2024-01-01");', // 4
    "export const e = (x: string) => new Date(`${x}Z`);", // 5
    "export const f = (x: Date) => x.getUTCFullYear();", // 6
    "export const g = (x: Date) => x.setHours(0);", // 7
    "export const h = (x: Date) => x.toISOString();", // 8
    "export const i = (x: Date) => x.getTimezoneOffset();", // 9
    "export const j = (x: Date): Date => new Date(x.getTime());", // 10: allowed from here on
    "export const k = new Date();",
    "export const l = Date.now();",
  ];
  assert.deepEqual(
    await lint(MODEL_PACKAGE, "src/probe.ts", lines),
    [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${n} no-restricted-syntax`),
  );
  for (const path of ["src/probe.test.ts", "src/testing/probe.ts"])
    assert.deepEqual(await lint(MODEL_PACKAGE, path, lines), [], path);
});

test("other files keep their imports", async () => {
  const lines = [
    'import { run } from "../system";',
    'import { a } from "@navaramap/three";',
    'const b = await import("./b");',
    "export const used = [run, a, b];",
  ];
  assert.deepEqual(
    await lint(MODEL_PACKAGE, "src/testing/probe.ts", lines),
    [],
  );
  assert.deepEqual(
    await lint(MODEL_PACKAGE, "src/testing/probe.model.test.ts", lines),
    [],
  );
});

test("an oracle imports no engine package, in any form", async () => {
  const found = await lint(TESTING_PACKAGE, "src/node/probe.ts", [
    'import { a } from "@navaramap/three";', // 1
    'import "@navaramap/core";', // 2
    'export { x } from "@navaramap/three/sub";', // 3
    'import { u } from "@navaramap/three-testingx";', // 4
    'const m = await import("@navaramap/engine");', // 5
    'const r = require("@navaramap/engine-api");', // 6
    'export type V = typeof import("@navaramap/three");', // 7
    'import { p } from "@navaramap/three-testing";', // 8: allowed from here on
    'export type W = import("@navaramap/three-testing").Probe;',
    'import { t } from "@navaramap/three-testing/node";',
    'import { readFileSync } from "node:fs";',
    'import { resolveEntity } from "./metadata.js";',
    'const s = await import("./sibling.js");',
    "export const used = [a, u, m, r, p, t, readFileSync, resolveEntity, s];",
  ]);
  assert.deepEqual(found, [
    "1 no-restricted-imports",
    "2 no-restricted-imports",
    "3 no-restricted-imports",
    "4 no-restricted-imports",
    "5 no-restricted-syntax",
    "6 no-restricted-syntax",
    "7 no-restricted-syntax",
  ]);
});

test("a model among the oracle modules keeps the model rules", async () => {
  const found = await lint(TESTING_PACKAGE, "src/node/probe.model.ts", [
    'import { a } from "./metadata";', // 1
    'import { b } from "@navaramap/three";', // 2
    'import { c } from "@navaramap/three-testing";', // 3
    'import fc from "fast-check";',
    "export const used = [a, b, c, fc];",
  ]);
  assert.deepEqual(found, [
    "1 no-restricted-imports",
    "2 no-restricted-imports",
    "3 no-restricted-imports",
  ]);
});

test("the oracle block covers exactly the modules check-harness counts", async () => {
  const harness = readFileSync(join(ROOT, "scripts/check-harness.mjs"), "utf8");
  assert.match(
    harness,
    /^const ORACLE_DIRS = \["web\/experimental\/navara_three_testing\/src\/node"\];$/m,
    "check-harness reads the directory this block covers",
  );
  const files = execFileSync(
    "git",
    ["ls-files", "--", "web/experimental/navara_three_testing/src"],
    { cwd: ROOT, encoding: "utf8" },
  )
    .split("\n")
    .filter((f) => f.endsWith(".ts"));
  const eslint = new ESLint({ cwd: TESTING_PACKAGE });
  // check-harness's oracle modules, but for a model, which the model block
  // covers instead.
  const oracle = (f) =>
    /\/src\/node\/[^/]+\.ts$/.test(f) &&
    !f.endsWith("/index.ts") &&
    !/\.(test|spec|test-helper|model)\.ts$/.test(f);
  let oracles = 0;
  for (const f of files) {
    const config = await eslint.calculateConfigForFile(join(ROOT, f));
    const restricted = JSON.stringify(
      config.rules["no-restricted-imports"] ?? [],
    ).includes("@navaramap/(?!three-testing");
    assert.equal(restricted, oracle(f), f);
    if (oracle(f)) oracles++;
  }
  assert.ok(oracles >= 10, `${oracles} oracle modules`);
  // A test of an oracle module is not one.
  assert.deepEqual(
    await lint(TESTING_PACKAGE, "src/node/probe.test.ts", [
      'import { a } from "@navaramap/three";',
      "export const used = a;",
    ]),
    [],
  );
});

/** For each glob of `files`, a path it covers. */
const probes = (files) =>
  files.map((p) => p.replaceAll("**/", "").replaceAll("*", "probe"));

test("no file is covered by two import restrictions", async () => {
  const { RESTRICT_IMPORTS } = await import(
    pathToFileURL(join(ROOT, "web/eslint.config.common.mjs")).href
  );
  const configs = execFileSync(
    "git",
    ["ls-files", "--", "web/**/eslint.config.mjs"],
    { cwd: ROOT, encoding: "utf8" },
  )
    .split("\n")
    .filter(Boolean);
  let checked = 0;
  for (const config of configs) {
    const pkg = join(ROOT, dirname(config));
    const { default: blocks } = await import(
      pathToFileURL(join(ROOT, config)).href
    );
    const restrictions = blocks.filter((b) => b.name === RESTRICT_IMPORTS);
    if (restrictions.length < 2) continue;
    checked++;
    // The probes below read only `*` and `**/`; another glob form needs its
    // own probe before a restriction uses it.
    for (const b of restrictions)
      for (const glob of [...b.files, ...b.ignores])
        assert.match(
          glob,
          /^(?:\*\*\/|[^*{}[\]?!()+@]|\*(?!\*))+$/,
          `${config}: ${glob} uses a glob form the probes do not read`,
        );
    // The package's files, and for each two restrictions a file in the
    // directory of one named like the other's.
    const paths = new Set(
      execFileSync("git", ["ls-files", "--", "."], {
        cwd: pkg,
        encoding: "utf8",
      })
        .split("\n")
        .filter(Boolean),
    );
    for (const a of restrictions)
      for (const b of restrictions)
        for (const pa of probes(a.files))
          for (const pb of probes(b.files))
            paths.add(join(dirname(pa), basename(pb)));
    const alone = restrictions.map(
      (b) =>
        new ESLint({ cwd: pkg, overrideConfigFile: true, baseConfig: [b] }),
    );
    for (const path of paths) {
      let covering = 0;
      for (const eslint of alone) {
        const effective = await eslint.calculateConfigForFile(join(pkg, path));
        if (effective?.rules?.["no-restricted-imports"]) covering++;
      }
      assert.ok(covering < 2, `${config}: ${path} is covered by ${covering}`);
    }
  }
  assert.ok(checked >= 1, "a package with two restrictions is checked");
});
