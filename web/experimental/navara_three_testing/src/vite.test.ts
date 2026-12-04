import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { injectBenchHook } from "./vite.js";

const VIEW_SRC = path.resolve(
  import.meta.dirname,
  "../../../navara_three/src/index.ts",
);
const VIEW_DIST = path.resolve(
  import.meta.dirname,
  "../../../navara_three/dist/index.js",
);

const SOURCE_SHAPE = `
class Other { constructor(o: Opts = {}) { this.o = o; } }
export default class ThreeView extends EventHandler {
  constructor(options: Options = {}) {
    super();
    canvas.id = "navara-canvas";
  }
  async init() {
    if (this._core || this._initialized) return;
    this._initialized = true;
  }
}`;
const BUILD_SHAPE = `var a=class{constructor(e = {}) {super()}};var b=class extends c{constructor(e = {}) {
if (super(), e.canvas.id = "navara-canvas") {}
}
async init(){if(this._initialized)return;this._initialized = !0;}};`;

/** Runs the rewritten class body with a recording `__navaraBench`. */
function run(code: string) {
  const registered: unknown[] = [];
  const g = globalThis as { __navaraBench?: unknown };
  g.__navaraBench = { register: (v: unknown) => registered.push(v) };
  try {
    const self = { _initialized: false };
    const init = code.slice(
      code.indexOf("this._initialized ="),
      code.lastIndexOf("}"),
    );
    new Function(
      init.slice(0, init.indexOf(";", init.indexOf("register")) + 1),
    ).call(self);
    return { registered, self };
  } finally {
    delete g.__navaraBench;
  }
}

describe("injectBenchHook", () => {
  it("registers the view in init() and merges viewOptions in ThreeView's constructor", () => {
    for (const code of [SOURCE_SHAPE, BUILD_SHAPE]) {
      const out = injectBenchHook(code, {
        reversedDepthBuffer: false,
      }) as string;
      const { registered, self } = run(out);
      expect(registered).toEqual([self]);
      const name = code === SOURCE_SHAPE ? "options" : "e";
      const merge = `${name} = { ...${name}, ...{"reversedDepthBuffer":false} };`;
      expect(out.split(merge).length).toBe(2);
      // The other class's constructor is left alone.
      expect(out.indexOf(merge)).toBeGreaterThan(
        out.indexOf("navara-canvas") - 120,
      );
    }
  });

  it("leaves other modules and rewritten ones alone", () => {
    expect(injectBenchHook("export const x = 1;")).toBeNull();
    const once = injectBenchHook(SOURCE_SHAPE) as string;
    expect(injectBenchHook(once)).toBeNull();
  });

  it("throws when ThreeView's anchors are missing", () => {
    expect(() =>
      injectBenchHook(
        SOURCE_SHAPE.replace(
          "this._initialized = true;",
          "this._initialized = 1;",
        ),
      ),
    ).toThrow(/anchor/);
    expect(() =>
      injectBenchHook(
        SOURCE_SHAPE.replace("options: Options = {}", "options: Options"),
        { a: 1 },
      ),
    ).toThrow(/constructor/);
  });

  // What the harness's register() relies on: the view it gets has no
  // viewContext yet, and no effect yet either (addEffect needs the registries
  // init() creates with the viewContext).
  it("registers the real ThreeView before init() creates its viewContext and registries", () => {
    const out = injectBenchHook(readFileSync(VIEW_SRC, "utf8")) ?? "";
    const register = out.indexOf("globalThis.__navaraBench?.register(this);");
    const context = out.indexOf("this.viewContext = new ViewContext(");
    const registries = out.indexOf("this.registries = new Registries(");
    expect(register).toBeGreaterThan(0);
    expect(context).toBeGreaterThan(register);
    expect(registries).toBeGreaterThan(context);
  });

  it.each([
    ["source", VIEW_SRC],
    ["build", VIEW_DIST],
  ])("finds both anchors in the real @navaramap/three %s", (_kind, file) => {
    if (!existsSync(file)) return;
    const out = injectBenchHook(readFileSync(file, "utf8"), { a: 1 });
    expect(out).toContain("globalThis.__navaraBench?.register(this);");
    expect(out).toMatch(
      /constructor\((\w+)[^)]*\)\s*\{ \1 = \{ \.\.\.\1, \.\.\.\{"a":1\} \};/,
    );
  });
});
