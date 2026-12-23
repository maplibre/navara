import type { Globe } from "@navaramap/core";
import {
  Group,
  Mesh,
  MeshLambertMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  ShaderLib,
  WebGLRenderTarget,
} from "three";
import { describe, expect, it } from "vitest";

import { setupMaterialForDrape } from "../mesh/DrapedMesh";
import { CustomRenderPass } from "../passes/CustomRenderPass";
import type { Scenes } from "../scene";

import {
  computeGBufferDefines,
  resolveGBufferOptions,
  type GBufferOptions,
} from "./gbufferLayout";
import { NVR_UNLIT_SCENE_DEFINE } from "./overrideMaterialsForMRT";
import { gbufferDefinesOfPass, stampRenderDefines } from "./renderDefines";

// Every scene CustomRenderPass holds a mesh in, the one it leaves alone
// (skyEnvMap) included.
const PASS_KEYS = [
  "globe",
  "mrt",
  "draped",
  "background",
  "opaque",
  "transparent",
  "skyEnvMap",
] as const;

const LAYOUTS: GBufferOptions[] = [
  {},
  { normal: true },
  { emissive: true },
  { normal: true, selectiveEffect: true, emissive: true, shadow: true },
];

function createPass(buffers: GBufferOptions, lit: boolean) {
  const scenes: Scenes = {
    light: new Group(),
    mrt: new Scene(),
    globe: new Scene(),
    draped: new Scene(),
    opaque: new Scene(),
    transparent: new Scene(),
    background: new Scene(),
    skyEnvMap: new Scene(),
  };
  const pass = new CustomRenderPass(
    scenes,
    new PerspectiveCamera(),
    new WebGLRenderTarget(4, 4),
    { hideUnderground: true, transparent: false } as Globe,
    { buffers: resolveGBufferOptions(buffers), lit },
  );
  return { scenes, pass };
}

describe("stampRenderDefines", () => {
  // The browser tests compile a descriptor's materials with
  // stampRenderDefines, and the view draws them as CustomRenderPass stamps
  // them; this keeps the two from drifting apart.
  it.each(
    PASS_KEYS.flatMap((passKey) =>
      LAYOUTS.flatMap((layout) =>
        [true, false].flatMap((sceneLit) =>
          [true, false].map((transparent) => ({
            passKey,
            layout,
            sceneLit,
            transparent,
          })),
        ),
      ),
    ),
  )(
    "gives a material what CustomRenderPass stamps on it in $passKey (layout $layout, sceneLit $sceneLit, transparent $transparent)",
    ({ passKey, layout, sceneLit, transparent }) => {
      const { scenes, pass } = createPass(layout, sceneLit);
      const drawn = new MeshLambertMaterial({ transparent });
      scenes[passKey].add(new Mesh(new PlaneGeometry(), drawn));
      (
        pass as unknown as { stampGBufferDefines(): void }
      ).stampGBufferDefines();

      const stamped = new MeshLambertMaterial({ transparent });
      stampRenderDefines(stamped, {
        gbuffer: gbufferDefinesOfPass(
          passKey,
          computeGBufferDefines(resolveGBufferOptions(layout)),
        ),
        sceneLit,
      });

      if (passKey === "draped") {
        // As the browser tests' helper does; the pass sets it up on what
        // its draped scene holds.
        setupMaterialForDrape(stamped, { value: null }, { value: null });
      }

      expect(stamped.defines ?? {}).toEqual(drawn.defines ?? {});
      // Recompiled when, and only when, the pass changed a define.
      expect(stamped.version > 0).toBe(drawn.version > 0);
    },
  );

  it("patches ShaderLib as the view does, so its materials carry the G-buffer outputs", () => {
    stampRenderDefines(new MeshLambertMaterial(), {
      gbuffer: undefined,
      sceneLit: true,
    });
    expect(ShaderLib.basic.fragmentShader).toContain(NVR_UNLIT_SCENE_DEFINE);
    expect(ShaderLib.lambert.fragmentShader).toContain(NVR_UNLIT_SCENE_DEFINE);
  });
});
