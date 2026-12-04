import type { Plugin } from "vite";

export type NavaraTestingOptions = {
  /**
   * Merged over the options of every `new ThreeView(options)`, e.g.
   * `{ reversedDepthBuffer: false }` to serve the B side of an A/B.
   */
  viewOptions?: Record<string, unknown>;
};

// The `ThreeView` module, in its TypeScript source and in the published build.
const VIEW_MARKER = '"navara-canvas"';
const INIT_HOOK = /this\._initialized\s*=\s*(?:true|!0)\s*;/;
const CTOR = /constructor\((\w+)(?:\s*:\s*[\w.]+)?\s*=\s*\{\}\)\s*\{/y;
const REGISTER = "globalThis.__navaraBench?.register(this);";

/**
 * Rewrites the module that defines `ThreeView` so that `init()` calls
 * `globalThis.__navaraBench?.register(this)` and, with `viewOptions`, the
 * constructor merges them over its options. Returns `null` for any other
 * module; throws when the module is `ThreeView`'s but an anchor is missing.
 */
export function injectBenchHook(
  code: string,
  viewOptions?: Record<string, unknown>,
): string | null {
  if (
    !code.includes(VIEW_MARKER) ||
    !code.includes("_initialized") ||
    // Already rewritten while pre-bundling.
    code.includes(REGISTER)
  ) {
    return null;
  }
  const hook = INIT_HOOK.exec(code);
  if (!hook) {
    throw new Error(
      "@navaramap/three-testing: ThreeView.init() anchor `this._initialized = true` not found",
    );
  }
  const at = hook.index + hook[0].length;
  const out = `${code.slice(0, at)} ${REGISTER}${code.slice(at)}`;
  if (viewOptions && Object.keys(viewOptions).length) {
    // ThreeView's constructor is the last one before its canvas setup.
    const marker = code.indexOf(VIEW_MARKER);
    const start = code.lastIndexOf("constructor(", marker);
    CTOR.lastIndex = start;
    const ctor = start < 0 ? null : CTOR.exec(code);
    if (!ctor || ctor.index !== start) {
      throw new Error(
        "@navaramap/three-testing: ThreeView constructor anchor `constructor(options = {}) {` not found",
      );
    }
    const name = ctor[1];
    const end = ctor.index + ctor[0].length;
    if (end > at)
      throw new Error(
        "@navaramap/three-testing: ThreeView constructor follows init()",
      );
    return `${out.slice(0, end)} ${name} = { ...${name}, ...${JSON.stringify(viewOptions)} };${out.slice(end)}`;
  }
  return out;
}

/**
 * Vite plugin for pages under test: registers every `ThreeView` with
 * `globalThis.__navaraBench` (installed by the Node tools' init script) and
 * optionally overrides its constructor options. Works on the in-repo source
 * and on `@navaramap/three` from `node_modules`, pre-bundled or not.
 */
export function navaraTesting(options: NavaraTestingOptions = {}): Plugin {
  const transform = (code: string) => {
    const out = injectBenchHook(code, options.viewOptions);
    return out === null ? null : { code: out, map: null };
  };
  return {
    name: "navara-testing",
    enforce: "pre",
    config: () => ({
      optimizeDeps: {
        rolldownOptions: {
          plugins: [
            {
              name: "navara-testing:deps",
              transform: (code) => transform(code),
            },
          ],
        },
      },
    }),
    transform: (code) => transform(code),
  };
}
