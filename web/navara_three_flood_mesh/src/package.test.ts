// @vitest-environment node
/**
 * The package as npm publishes it: what `pnpm pack` puts in the tarball, and
 * that its Node entries work with only its declared dependencies installed.
 * It checks the built `dist/`, which CI builds (`pnpm build`) before it runs
 * the tests; locally, run `pnpm build` in this package first.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseAst } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(
  readFileSync(join(packageDir, "package.json"), "utf8"),
) as { name: string; dependencies: Record<string, string> };

const run = (command: string, args: string[], cwd: string) =>
  spawnSync(command, args, { cwd, encoding: "utf8" });

/**
 * Packs the package into `dir` as `pnpm publish` does, and unpacks the
 * tarball to `<dir>/package`; returns the packed paths.
 */
const pack = (dir: string): string[] => {
  const packed = run(
    "pnpm",
    ["pack", "--json", "--pack-destination", dir],
    packageDir,
  );
  if (packed.status !== 0)
    throw new Error(`pnpm pack failed: ${packed.stderr}`);
  const { filename, files } = JSON.parse(packed.stdout) as {
    filename: string;
    files: { path: string }[];
  };
  const unpacked = run("tar", ["-xzf", resolve(dir, filename), "-C", dir], dir);
  if (unpacked.status !== 0) throw new Error(`tar failed: ${unpacked.stderr}`);
  return files.map(({ path }) => path);
};

/** The modules a script names in `import`, `export … from` or `import()`. */
const importsOf = (code: string): string[] => {
  const found: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const { type, source } = node as { type?: string; source?: unknown };
    if (
      type === "ImportDeclaration" ||
      type === "ImportExpression" ||
      type === "ExportAllDeclaration" ||
      (type === "ExportNamedDeclaration" && source)
    ) {
      const { value } = (source ?? {}) as { value?: unknown };
      found.push(typeof value === "string" ? value : "<computed>");
    }
    Object.values(node).forEach(visit);
  };
  visit(parseAst(code));
  return found;
};

let files: string[];
let project: string;
let installed: string;

beforeAll(() => {
  if (!existsSync(join(packageDir, "dist/convert.js"))) {
    throw new Error("dist/ is missing: run `pnpm build` in this package.");
  }
  project = mkdtempSync(join(tmpdir(), "navara-flood-pack-"));
  files = pack(project);
  installed = join(project, "node_modules", manifest.name);
  mkdirSync(dirname(installed), { recursive: true });
  renameSync(join(project, "package"), installed);
});

afterAll(() => rmSync(project, { recursive: true, force: true }));

describe("the packed files", () => {
  it("hold the entries, their types, the worker and the skill", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "dist/index.js",
        "dist/index.d.ts",
        "dist/convert.js",
        "dist/convert.d.ts",
        "dist/cli.js",
        "skills/navara-flood-mesh/SKILL.md",
      ]),
    );
    expect(files.filter((path) => /^dist\/assets\/.*\.js$/.test(path))).toEqual(
      [expect.stringMatching(/loadWorker/)],
    );
  });

  it("hold no test, test stub or model", () => {
    expect(
      files.filter((path) => /\.test\.ts$|^src\/(testing|model)\//.test(path)),
    ).toEqual([]);
  });

  it("start the command with a shebang", () => {
    expect(readFileSync(join(packageDir, "dist/cli.js"), "utf8")).toMatch(
      /^#!\/usr\/bin\/env node\n/,
    );
  });

  it("make the worker import nothing, since a bundler copies it alone", () => {
    const [worker] = files.filter((path) => path.startsWith("dist/assets/"));
    const imports = importsOf(readFileSync(join(installed, worker), "utf8"));
    expect(imports).toEqual([]);
  });

  it("let the parser find imports, so that an empty list means none", () => {
    expect(
      importsOf(
        readFileSync(join(installed, "dist/convert.js"), "utf8"),
      ).filter((name) => name === "zarrita"),
    ).toEqual(["zarrita"]);
  });
});

/**
 * The tarball's files installed alone, beside the declared dependencies and
 * nothing else: no `three`, no `@navaramap/three`, no devDependency.
 */
describe("installed with its dependencies only", () => {
  beforeAll(() => {
    for (const name of Object.keys(manifest.dependencies)) {
      const link = join(project, "node_modules", name);
      mkdirSync(dirname(link), { recursive: true });
      // The directory holding the dependency's package.json, which some
      // packages leave out of their exports.
      const root = realpathSync(join(packageDir, "node_modules", name));
      symlinkSync(root, link, "dir");
    }
  });

  const node = (code: string) =>
    run(process.execPath, ["--input-type=module", "-e", code], project);

  it("cannot resolve three, so that the checks below run without it", () => {
    for (const name of ["three", "@navaramap/three"]) {
      const { status } = node(`import.meta.resolve(${JSON.stringify(name)})`);
      expect({ name, status }).not.toMatchObject({ status: 0 });
    }
  });

  it("imports the convert entry in Node", () => {
    const { status, stderr } = node(
      `const convert = await import("${manifest.name}/convert");
      if (typeof convert.convertRasters !== "function") process.exit(3);`,
    );
    expect({ status, stderr }).toMatchObject({ status: 0 });
  });

  it("runs the command", () => {
    const { status, stdout, stderr } = run(
      process.execPath,
      [join(installed, "dist/cli.js"), "--help"],
      project,
    );
    expect({ status, stderr }).toMatchObject({ status: 0 });
    expect(stdout).toContain("Usage: navara-flood-zarr");
  });

  it("type-checks the convert entry's declarations", () => {
    writeFileSync(
      join(project, "check.ts"),
      `import * as convert from "${manifest.name}/convert";
      export const config: convert.ConvertConfig = {
        type: "polygons",
        input: "flood.czml",
        output: "flood.zarr",
      };
      export const entry: typeof convert = convert;\n`,
    );
    writeFileSync(
      join(project, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          module: "esnext",
          moduleResolution: "bundler",
          target: "esnext",
          types: [],
        },
        files: ["check.ts"],
      }),
    );
    writeFileSync(
      join(project, "package.json"),
      JSON.stringify({ type: "module" }),
    );
    const tsc = join(
      dirname(
        createRequire(import.meta.url).resolve("typescript/package.json"),
      ),
      "bin/tsc",
    );
    const { status, stdout, stderr } = run(
      process.execPath,
      [tsc, "-p", project],
      project,
    );
    expect({ status, stdout, stderr }).toMatchObject({ status: 0 });
  });
});
