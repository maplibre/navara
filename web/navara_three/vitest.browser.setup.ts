import { beforeAll, inject } from "vitest";

declare module "vitest" {
  // An interface, as module augmentation merges only interfaces.
  // eslint-disable-next-line @typescript-eslint/consistent-type-definitions
  export interface ProvidedContext {
    /** `pnpm test:gpu`: a software renderer fails the run. */
    hardwareGpu: boolean;
  }
}

// Software rasterizers Chromium falls back to when it gets no GPU.
const SOFTWARE_RENDERER = /SwiftShader|llvmpipe|softpipe|Software/i;

// Prints the WebGL2 driver each test file runs on, as rounding and so what
// a test catches differ between them, and keeps `test:gpu` from passing on
// a software fallback.
beforeAll(() => {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl) throw new Error("WebGL2 is unavailable in this browser");
  const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
  const driver = String(
    gl.getParameter(
      debugInfo ? debugInfo.UNMASKED_RENDERER_WEBGL : gl.RENDERER,
    ),
  );
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  console.info(`WebGL2 driver: ${driver}`);
  if (inject("hardwareGpu") && SOFTWARE_RENDERER.test(driver)) {
    throw new Error(
      `test:gpu runs on a software renderer (${driver}): Chrome got no GPU`,
    );
  }
});
