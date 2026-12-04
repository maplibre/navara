import type { Globe } from "@navaramap/core";
import {
  Group,
  LOD,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  WebGLRenderTarget,
  type Camera,
  type Light,
  type Object3D,
  type WebGLRenderer,
} from "three";
import { describe, expect, it, vi } from "vitest";

import { NVR_UNLIT_SCENE_DEFINE } from "../material";
import {
  GBUFFER_DEFINE_NAMES,
  USE_GBUFFER_SHADOW_DEFINE,
  resolveGBufferOptions,
} from "../material/gbufferLayout";
import { hiddenTileGroup, type Scenes } from "../scene";

import { CustomRenderPass } from "./CustomRenderPass";

const createScenes = (): Scenes => ({
  light: new Group(),
  mrt: new Scene(),
  globe: new Scene(),
  draped: new Scene(),
  opaque: new Scene(),
  transparent: new Scene(),
  skyEnvMap: new Scene(),
});

const addMesh = (scene: Scene): MeshStandardMaterial => {
  const material = new MeshStandardMaterial();
  scene.add(new Mesh(undefined, material));
  return material;
};

/**
 * A renderer whose every method is a no-op, except `render`, which reports
 * each scene it is asked to draw. Shadows are off.
 */
const createRenderer = (onRender: (scene: Object3D) => void): WebGLRenderer =>
  new Proxy(
    {
      shadowMap: { enabled: false },
      getClearColor: (color: unknown) => color,
      getClearAlpha: () => 1,
      getRenderTarget: () => null,
      render: (scene: Object3D) => onRender(scene),
    },
    {
      get: (target, key) =>
        key in target ? target[key as keyof typeof target] : () => undefined,
    },
  ) as unknown as WebGLRenderer;

const createPass = (scenes: Scenes, lit: boolean) =>
  new CustomRenderPass(
    scenes,
    new PerspectiveCamera(),
    new WebGLRenderTarget(1, 1),
    {} as Globe,
    { buffers: resolveGBufferOptions({ shadow: true }), lit },
  );

describe("renderShadowMaps", () => {
  const countMeshes = (scene: Object3D) => {
    let count = 0;
    scene.traverse((object) => {
      if (object instanceof Mesh) count++;
    });
    return count;
  };

  it("gives the casters a shadow draw and no regular draw", () => {
    const scenes = createScenes();
    addMesh(scenes.globe);
    addMesh(scenes.mrt);
    addMesh(scenes.opaque);
    const caster = scenes.mrt.children[0];
    caster.position.set(1, 2, 3);

    let regularDrawMeshes = -1;
    let shadowDrawMeshes = -1;
    const originalRender = vi.fn(
      (_lights: Light[], casters: Scene, _camera: Camera) => {
        shadowDrawMeshes = countMeshes(casters);
        expect(caster.matrixWorld.elements[12]).toBe(1);
      },
    );
    const shadowMap = { needsUpdate: false, render: originalRender };
    const renderer = {
      shadowMap,
      setRenderTarget: vi.fn(),
      render: (scene: Scene, camera: Camera) => {
        regularDrawMeshes = countMeshes(scene);
        shadowMap.render([], scene, camera);
      },
    } as unknown as WebGLRenderer;

    createPass(scenes, true)["renderShadowMaps"](renderer);

    expect(regularDrawMeshes).toBe(0);
    expect(shadowDrawMeshes).toBe(3);
    expect(shadowMap.needsUpdate).toBe(true);
    expect(shadowMap.render).toBe(originalRender);
    expect(scenes.mrt.parent).toBeNull();
  });
});

// Regression: `view.lit` was stamped on the G-buffer scenes only, so meshes
// in the forward-only scenes – the default routing - stayed lit.
describe("stampGBufferDefines", () => {
  it("stamps the scene lit default on both G-buffer and forward-only scenes", () => {
    const scenes = createScenes();
    const mrtMaterial = addMesh(scenes.mrt);
    const opaqueMaterial = addMesh(scenes.opaque);
    const transparentMaterial = addMesh(scenes.transparent);

    const pass = createPass(scenes, false);
    pass["stampGBufferDefines"]();

    for (const material of [mrtMaterial, opaqueMaterial, transparentMaterial]) {
      expect(material.defines?.[NVR_UNLIT_SCENE_DEFINE]).toBe(1);
    }
  });

  it("keeps the G-buffer defines out of the forward-only scenes", () => {
    const scenes = createScenes();
    const mrtMaterial = addMesh(scenes.mrt);
    const opaqueMaterial = addMesh(scenes.opaque);

    const pass = createPass(scenes, true);
    pass["stampGBufferDefines"]();

    expect(mrtMaterial.defines?.[USE_GBUFFER_SHADOW_DEFINE]).toBe(1);
    // Single-attachment target – the extra outputs would be undeclared.
    expect(opaqueMaterial.defines?.[USE_GBUFFER_SHADOW_DEFINE] ?? false).toBe(
      false,
    );
  });

  it("stamps the G-buffer defines when a material moves from opaque to mrt", () => {
    const scenes = createScenes();
    const material = new MeshStandardMaterial();
    const mesh = new Mesh(undefined, material);
    scenes.opaque.add(mesh);

    const pass = createPass(scenes, true);
    pass["stampGBufferDefines"]();

    // A shared "already stamped" set would leave it without the outputs.
    scenes.opaque.remove(mesh);
    scenes.mrt.add(mesh);
    pass["stampGBufferDefines"]();

    expect(material.defines?.[USE_GBUFFER_SHADOW_DEFINE]).toBe(1);
  });

  it("clears the G-buffer defines when a material moves from mrt to opaque", () => {
    const scenes = createScenes();
    const material = new MeshStandardMaterial();
    const mesh = new Mesh(undefined, material);
    scenes.mrt.add(mesh);

    const pass = createPass(scenes, true);
    pass["stampGBufferDefines"]();
    expect(material.defines?.[USE_GBUFFER_SHADOW_DEFINE]).toBe(1);

    scenes.mrt.remove(mesh);
    scenes.opaque.add(mesh);
    pass["stampGBufferDefines"]();

    expect(material.defines).not.toHaveProperty(USE_GBUFFER_SHADOW_DEFINE);

    // And back again: the cleared material is stamped afresh.
    scenes.opaque.remove(mesh);
    scenes.mrt.add(mesh);
    pass["stampGBufferDefines"]();

    expect(material.defines?.[USE_GBUFFER_SHADOW_DEFINE]).toBe(1);
  });

  it("keeps the G-buffer defines on a material shared by both scene sets", () => {
    const scenes = createScenes();
    const material = new MeshStandardMaterial();
    scenes.mrt.add(new Mesh(undefined, material));
    scenes.opaque.add(new Mesh(undefined, material));

    const pass = createPass(scenes, true);
    pass["stampGBufferDefines"]();

    expect(material.defines?.[USE_GBUFFER_SHADOW_DEFINE]).toBe(1);
  });

  it("stamps a material added inside a scene-resident group", () => {
    const scenes = createScenes();
    const group = new Group();
    scenes.mrt.add(group);
    const pass = createPass(scenes, true);
    pass["stampGBufferDefines"]();

    const added = new MeshStandardMaterial();
    group.add(new Mesh(undefined, added));
    pass["stampGBufferDefines"]();

    expect(added.defines?.[USE_GBUFFER_SHADOW_DEFINE]).toBe(1);
  });

  it("stamps a material swapped in place on a mesh already in the scene", () => {
    const scenes = createScenes();
    const mesh = new Mesh(undefined, new MeshStandardMaterial());
    scenes.mrt.add(mesh);
    const pass = createPass(scenes, true);
    pass["stampGBufferDefines"]();

    const replaced = new MeshStandardMaterial();
    mesh.material = replaced;
    pass["stampGBufferDefines"]();

    expect(replaced.defines?.[USE_GBUFFER_SHADOW_DEFINE]).toBe(1);
  });

  // user: render-cost-follows-drawn
  it("leaves the hidden tile group out and stamps every other object", () => {
    const scenes = createScenes();
    const visits = new Map<Mesh, number>();
    const countedMesh = (visible: boolean) => {
      const material = new MeshStandardMaterial();
      const mesh = new Mesh(undefined, material);
      Object.defineProperty(mesh, "material", {
        get: () => {
          visits.set(mesh, (visits.get(mesh) ?? 0) + 1);
          return material;
        },
      });
      mesh.visible = visible;
      return mesh;
    };
    const pool = hiddenTileGroup(scenes.globe);
    const pooled = Array.from({ length: 1000 }, () => countedMesh(false));
    for (const mesh of pooled) pool.add(mesh);
    const others = [countedMesh(true)];
    scenes.globe.add(others[0]);
    for (const scene of [
      scenes.globe,
      scenes.mrt,
      scenes.draped,
      scenes.opaque,
      scenes.transparent,
    ]) {
      const hidden = countedMesh(false);
      scene.add(hidden);
      others.push(hidden);
    }

    createPass(scenes, true)["stampGBufferDefines"]();

    expect(pooled.filter((mesh) => visits.has(mesh))).toEqual([]);
    expect(others.filter((mesh) => !visits.has(mesh))).toEqual([]);
  });

  it("stamps a hidden mesh that is shown before its first draw", () => {
    const scenes = createScenes();
    const material = new MeshStandardMaterial();
    const mesh = new Mesh(undefined, material);
    mesh.visible = false;
    scenes.globe.add(mesh);
    const pass = createPass(scenes, true);
    const stampedAtGlobeDraw: unknown[] = [];
    const renderer = createRenderer((scene) => {
      if (scene === scenes.globe && mesh.visible) {
        stampedAtGlobeDraw.push(material.defines?.[USE_GBUFFER_SHADOW_DEFINE]);
      }
    });
    const inputBuffer = new WebGLRenderTarget(1, 1);
    pass.render(renderer, inputBuffer, null);

    mesh.visible = true;
    pass.render(renderer, inputBuffer, null);

    expect(stampedAtGlobeDraw).toEqual([1]);
  });

  it("stamps a tile moved out of the hidden tile group before its first draw", () => {
    const scenes = createScenes();
    const material = new MeshStandardMaterial();
    const tile = new Mesh(undefined, material);
    tile.visible = false;
    hiddenTileGroup(scenes.globe).add(tile);
    const pass = createPass(scenes, true);
    const stampedAtGlobeDraw: unknown[] = [];
    const renderer = createRenderer((scene) => {
      if (scene === scenes.globe && tile.visible) {
        stampedAtGlobeDraw.push(material.defines?.[USE_GBUFFER_SHADOW_DEFINE]);
      }
    });
    const inputBuffer = new WebGLRenderTarget(1, 1);
    pass.render(renderer, inputBuffer, null);

    // What `TileMesh.setShown(true)` does during the update.
    tile.visible = true;
    scenes.globe.add(tile);
    pass.render(renderer, inputBuffer, null);

    expect(stampedAtGlobeDraw).toEqual([1]);
  });

  // A THREE.LOD shows a level inside the render (`LOD.update` in three's
  // projection), after the stamping ran.
  it("stamps a LOD level hidden at stamp time", () => {
    const scenes = createScenes();
    const near = new Mesh(undefined, new MeshStandardMaterial());
    const farMaterial = new MeshStandardMaterial();
    const lod = new LOD();
    lod.addLevel(near, 0);
    lod.addLevel(new Mesh(undefined, farMaterial), 100);
    scenes.mrt.add(lod);
    const camera = new PerspectiveCamera();
    lod.updateMatrixWorld();
    camera.updateMatrixWorld();
    lod.update(camera);
    expect(near.visible).toBe(true);

    createPass(scenes, false)["stampGBufferDefines"]();
    camera.position.set(0, 0, 1000);
    camera.updateMatrixWorld();
    lod.update(camera);

    expect(near.visible).toBe(false);
    expect(farMaterial.defines?.[USE_GBUFFER_SHADOW_DEFINE]).toBe(1);
    expect(farMaterial.defines?.[NVR_UNLIT_SCENE_DEFINE]).toBe(1);
  });

  it("clears the G-buffer defines of a hidden mesh moved to opaque, across setBuffers", () => {
    const scenes = createScenes();
    const material = new MeshStandardMaterial();
    const mesh = new Mesh(undefined, material);
    scenes.mrt.add(mesh);
    const pass = createPass(scenes, true);
    pass["stampGBufferDefines"]();

    mesh.visible = false;
    scenes.opaque.add(mesh);
    pass["stampGBufferDefines"]();
    pass.setBuffers(resolveGBufferOptions({ shadow: true, normal: true }));
    mesh.visible = true;
    pass["stampGBufferDefines"]();

    expect(
      GBUFFER_DEFINE_NAMES.filter((name) => name in (material.defines ?? {})),
    ).toEqual([]);
  });

  it("recompiles nothing when a G-buffer mesh sharing a forward mesh's material is hidden and shown", () => {
    const scenes = createScenes();
    const material = new MeshStandardMaterial();
    const gbufferMesh = new Mesh(undefined, material);
    scenes.mrt.add(gbufferMesh);
    scenes.opaque.add(new Mesh(undefined, material));
    const pass = createPass(scenes, true);
    pass["stampGBufferDefines"]();
    const version = material.version;

    for (let i = 0; i < 3; i++) {
      gbufferMesh.visible = false;
      pass["stampGBufferDefines"]();
      gbufferMesh.visible = true;
      pass["stampGBufferDefines"]();
    }

    expect(material.version).toBe(version);
  });

  // A pick render at the start of a frame draws what the update since the
  // last render showed, before this frame's stamping.
  it("has stamped a mesh shown between frames", () => {
    const scenes = createScenes();
    const material = new MeshStandardMaterial();
    const mesh = new Mesh(undefined, material);
    mesh.visible = false;
    scenes.mrt.add(mesh);
    const drapedMaterial = new MeshStandardMaterial();
    const draped = new Mesh(undefined, drapedMaterial);
    draped.visible = false;
    scenes.draped.add(draped);

    createPass(scenes, true)["stampGBufferDefines"]();
    mesh.visible = true;
    draped.visible = true;

    expect(material.defines?.[USE_GBUFFER_SHADOW_DEFINE]).toBe(1);
    expect(drapedMaterial.customProgramCacheKey()).toMatch(/_NvrDraped$/);
  });

  it("restamps every material after setLit", () => {
    const scenes = createScenes();
    const opaqueMaterial = addMesh(scenes.opaque);

    const pass = createPass(scenes, true);
    pass["stampGBufferDefines"]();
    expect(opaqueMaterial.defines?.[NVR_UNLIT_SCENE_DEFINE] ?? false).toBe(
      false,
    );

    pass.setLit(false);
    pass["stampGBufferDefines"]();
    expect(opaqueMaterial.defines?.[NVR_UNLIT_SCENE_DEFINE]).toBe(1);
  });
});

describe("globe-normal copy target", () => {
  const size = (pass: CustomRenderPass) =>
    pass.globeNormalCopyPass.texture.image as { width: number; height: number };

  it("stays 1x1 while no draped mesh exists, even across a resize", () => {
    const pass = createPass(createScenes(), true);
    pass.setSize(800, 600);

    expect(size(pass).width).toBe(1);
    expect(size(pass).height).toBe(1);
  });

  it("applies the size stored while inactive once a draped mesh appears", () => {
    const pass = createPass(createScenes(), true);
    pass.setSize(800, 600);

    pass["setGlobeNormalActive"](true);

    expect(size(pass).width).toBe(800);
    expect(size(pass).height).toBe(600);
  });

  it("shrinks back when the last draped mesh goes away", () => {
    const pass = createPass(createScenes(), true);
    pass.setSize(800, 600);
    pass["setGlobeNormalActive"](true);

    pass["setGlobeNormalActive"](false);

    expect(size(pass).width).toBe(1);
    expect(size(pass).height).toBe(1);
  });
});

// Regression: three reallocates a depth texture on resize only through its
// owning target, so an unowned one kept its old size and left the G-buffer
// framebuffer incomplete.
describe("setBuffers", () => {
  it("hands the depth texture's ownership to the rebuilt G-buffer target", () => {
    const pass = createPass(createScenes(), true);
    const depthTexture = pass.gbufferRenderTarget.depthTexture;

    pass.setBuffers(resolveGBufferOptions({ shadow: false }));

    expect(pass.gbufferRenderTarget.depthTexture).toBe(depthTexture);
    expect(depthTexture?.renderTarget).toBe(pass.gbufferRenderTarget);
  });
});
