/** A browser that has `Temporal` never downloads the polyfill. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const polyfill = vi.hoisted(() => ({ imports: 0, Temporal: {} }));
vi.mock("temporal-polyfill/implementation", () => {
  polyfill.imports++;
  return { Temporal: polyfill.Temporal };
});

beforeEach(() => {
  vi.resetModules();
  polyfill.imports = 0;
});
afterEach(() => vi.unstubAllGlobals());

it("uses the browser's Temporal without importing the polyfill", async () => {
  const native = {};
  vi.stubGlobal("Temporal", native);
  const { getTemporal, loadTemporal } = await import("./temporal");
  expect(await loadTemporal()).toBe(native);
  expect(getTemporal()).toBe(native);
  expect(polyfill.imports).toBe(0);
});

it("imports the polyfill where the browser has no Temporal, once it is loaded", async () => {
  vi.stubGlobal("Temporal", undefined);
  const { getTemporal, loadTemporal } = await import("./temporal");
  expect(polyfill.imports).toBe(0);
  expect(getTemporal).toThrow("loadTemporal() has not resolved.");
  expect(await loadTemporal()).toBe(polyfill.Temporal);
  expect(getTemporal()).toBe(polyfill.Temporal);
  expect(polyfill.imports).toBe(1);
});
