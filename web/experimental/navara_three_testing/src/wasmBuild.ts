/**
 * How a page's engine WASM was compiled, as `Core.buildKind()` reports it:
 * `dev` (the unoptimized dev profile, many times slower), `debug`
 * (optimized, with logging and the panic hook) or `release`. `unknown` when
 * the page has no view to ask or its WASM predates the report.
 */
export type WasmBuild = "release" | "debug" | "dev" | "unknown";

/** The build an engine reported; `unknown` for anything else. */
export function wasmBuildOf(reported: unknown): WasmBuild {
  return reported === "release" || reported === "debug" || reported === "dev"
    ? reported
    : "unknown";
}
