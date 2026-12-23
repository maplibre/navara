import type ThreeView from "@navaramap/three";
import {
  initNavaraApi,
  stampRenderDefines,
  type ViewContext,
} from "@navaramap/three";
import { createShaderTarget } from "@navaramap/three-testing/shaders";
import {
  DirectionalLight,
  Mesh,
  PerspectiveCamera,
  Scene,
  WebGLRenderTarget,
  type Material,
} from "three";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { gltfFixture, type GltfFixtureOptions } from "./gltf/gltfFixture";
import { GLTFModelDesc } from "./GLTFModelDesc";
import { InstancedGltfModelMeshDesc } from "./InstancedGltfModelMeshDesc";

// The glTF descriptors, with the real MeshDesc and loader, drawn from a stub
// of the view's context.

const GREEN = [0, 255, 0, 255];
/** Green without light: the scenes here have no light that reaches it. */
const BLACK = [0, 0, 0, 255];
const BLUE = [0, 0, 255, 255];

const target = createShaderTarget("standard");
afterAll(() => target?.dispose());
beforeAll(() => initNavaraApi());

const urls: string[] = [];
afterAll(() => urls.forEach((url) => URL.revokeObjectURL(url)));
function urlOf(options: GltfFixtureOptions = {}): string {
  const url = URL.createObjectURL(new Blob([gltfFixture(options)]));
  urls.push(url);
  return url;
}

function context() {
  const scene = new Scene();
  /** The materials registered for the view's shadows, and the pickables. */
  const shadowed = new Set<Material>();
  const pickables = new Set<string>();
  const ctx = {
    scenes: { mrt: scene },
    applyShadowMaterial: (material: Material) => shadowed.add(material),
    removeShadowMaterial: (material: Material) => shadowed.delete(material),
    genGlobalBatchId: () => 1,
    registerPickableMesh: (id: string) => pickables.add(id),
    unregisterPickableMesh: (id: string) => pickables.delete(id),
    emit() {},
    on() {},
  };
  return { ctx: ctx as unknown as ViewContext, scene, shadowed, pickables };
}

/** Holds back what `url` loads until the returned function is called. */
function holdBack(url: string): () => void {
  const fetch = globalThis.fetch;
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const requested = input instanceof Request ? input.url : String(input);
    if (requested === url) await released;
    return fetch(input, init);
  });
  return release;
}
afterEach(() => vi.restoreAllMocks());

/** Long enough for a load that is no longer held back to end. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

/** What the two descriptors share, whose event maps differ. */
type Loading = {
  on(event: "load", listener: () => void): void;
  on(event: "error", listener: (error: unknown) => void): void;
  onCreate(): void;
};

function loaded(desc: Loading): Promise<void> {
  return new Promise((resolve, reject) => {
    desc.on("load", resolve);
    desc.on("error", reject);
  });
}

function animationReady(desc: GLTFModelDesc): Promise<void> {
  return new Promise((resolve) => desc.on("animationReady", resolve));
}

async function create<Desc extends Loading>(desc: Desc): Promise<Desc> {
  const done = loaded(desc);
  desc.onCreate();
  await done;
  return desc;
}

/**
 * Draws `scene` over blue as the view does, from 5 m before `x`, and returns
 * the middle pixel.
 */
function draw(scene: Scene, x = 0): number[] {
  if (!target) throw new Error("No WebGL2");
  const { renderer } = target;
  target.shaderErrors.length = 0;
  scene.traverse((object) => {
    const material = (object as Partial<Mesh>).material as Material | undefined;
    if (material)
      stampRenderDefines(material, { gbuffer: null, sceneLit: true });
  });
  const camera = new PerspectiveCamera(60, 1, 0.1, 100);
  camera.position.set(x, 0, 5);
  camera.updateMatrixWorld();
  const output = new WebGLRenderTarget(4, 4);
  renderer.setRenderTarget(output);
  renderer.setClearColor(0x0000ff, 1);
  renderer.render(scene, camera);
  const pixel = new Uint8Array(4);
  renderer.readRenderTargetPixels(output, 2, 2, 1, 1, pixel);
  renderer.setRenderTarget(null);
  output.dispose();
  expect(target.shaderErrors).toEqual([]);
  return [...pixel];
}

describe.skipIf(!target)("GLTFModelDesc", () => {
  it("draws a model with the configured lit once it loads, and after its url changes", async () => {
    const { ctx, scene } = context();
    const desc = await create(
      new GLTFModelDesc({} as ThreeView, ctx, {
        id: "gltf",
        lit: false,
        gltfModel: { url: urlOf() },
      }),
    );
    expect(draw(scene)).toEqual(GREEN);

    const reloaded = loaded(desc);
    desc.onUpdateConfig({ gltfModel: { url: urlOf() } });
    await reloaded;
    expect(draw(scene)).toEqual(GREEN);

    desc.onUpdateConfig({ lit: true });
    expect(draw(scene)).toEqual(BLACK);
  });

  it("draws a model that transmits light and casts a shadow", async () => {
    const { ctx, scene } = context();
    await create(
      new GLTFModelDesc({} as ThreeView, ctx, {
        id: "gltf",
        gltfModel: {
          url: urlOf({
            material: {
              extensions: {
                KHR_materials_transmission: { transmissionFactor: 1 },
              },
            },
          }),
          castShadow: true,
        },
      }),
    );
    const sun = new DirectionalLight();
    sun.castShadow = true;
    scene.add(sun);
    if (!target) return;
    target.renderer.shadowMap.enabled = true;
    try {
      expect(() => draw(scene)).not.toThrow();
    } finally {
      target.renderer.shadowMap.enabled = false;
    }
  });

  /** Only its clip moves this model to where the camera sees it. */
  const CLIP: GltfFixtureOptions = {
    offset: 100,
    morph: { offset: -100, weight: 0 },
    clip: { weight: 1 },
  };

  it("plays the clip of the model its url changes to", async () => {
    const { ctx, scene } = context();
    const desc = new GLTFModelDesc({} as ThreeView, ctx, {
      id: "gltf",
      lit: false,
      gltfModel: {
        url: urlOf(CLIP),
        animationAutoPlay: true,
        animationActiveClip: "clip",
      },
    });
    let ready = animationReady(desc);
    desc.onCreate();
    await ready;
    expect(draw(scene)).toEqual(BLUE);
    desc.update(1000);
    desc.update(1016);
    expect(draw(scene)).toEqual(GREEN);

    ready = animationReady(desc);
    desc.onUpdateConfig({ gltfModel: { url: urlOf(CLIP) } });
    await ready;
    expect(draw(scene)).toEqual(BLUE);
    desc.update(1032);
    desc.update(1048);
    expect(draw(scene)).toEqual(GREEN);

    const still = loaded(desc);
    desc.onUpdateConfig({ gltfModel: { url: urlOf() } });
    await still;
    expect(desc.getAnimationAvailable()).toEqual([]);
  });

  it("draws a clip's first pose in the first frame after a load, which may be the only one", async () => {
    const { ctx, scene } = context();
    const desc = new GLTFModelDesc({} as ThreeView, ctx, {
      id: "gltf",
      lit: false,
      gltfModel: {
        url: urlOf(CLIP),
        animationAutoPlay: true,
        animationActiveClip: "clip",
      },
    });
    for (const time of [1000, 60_000]) {
      const ready = animationReady(desc);
      if (time === 1000) desc.onCreate();
      else desc.onUpdateConfig({ gltfModel: { url: urlOf(CLIP) } });
      await ready;
      desc.update(time);
      expect(draw(scene)).toEqual(GREEN);
      expect(desc.getAnimationCurrentState().playbackTime).toBe(0);
    }
  });

  it("prepares the clips once the listeners of load have run, though one throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ctx } = context();
    const desc = new GLTFModelDesc({} as ThreeView, ctx, {
      id: "gltf",
      gltfModel: { url: urlOf(CLIP) },
    });
    const done = loaded(desc);
    desc.on("load", () => {
      throw new Error("A listener's");
    });
    desc.onCreate();
    await done;
    await animationReady(desc);
    expect(desc.getAnimationAvailable()).toEqual(["clip"]);
  });

  it("keeps the speed and the loop set on it for the model its url changes to, and starts its clip at the beginning", async () => {
    const { ctx } = context();
    const gltfModel = { animationAutoPlay: true, animationActiveClip: "clip" };
    const desc = new GLTFModelDesc({} as ThreeView, ctx, {
      id: "gltf",
      gltfModel: { ...gltfModel, url: urlOf(CLIP) },
    });
    let ready = animationReady(desc);
    desc.onCreate();
    await ready;
    desc.setAnimationSpeed(2);
    desc.setAnimationLoop(false);
    desc.update(1000);

    ready = animationReady(desc);
    desc.onUpdateConfig({ gltfModel: { url: urlOf(CLIP) } });
    await ready;
    expect(desc.getAnimationDetails("clip")).toMatchObject({
      isLooping: false,
      timeScale: 2,
    });
    desc.update(60_000);
    desc.update(60_100);
    expect(desc.getAnimationCurrentState().playbackTime).toBeCloseTo(0.2);
  });

  it("loads a url again only after it failed to load", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ctx } = context();
    const url = urlOf();
    const desc = await create(
      new GLTFModelDesc({} as ThreeView, ctx, {
        id: "gltf",
        gltfModel: { url },
      }),
    );
    const onLoad = vi.fn();
    desc.on("load", onLoad);
    desc.onUpdateConfig({ gltfModel: { url: "" } });
    desc.onUpdateConfig({ gltfModel: { url } });
    await settle();
    expect(onLoad).not.toHaveBeenCalled();

    const missing = URL.createObjectURL(new Blob([]));
    URL.revokeObjectURL(missing);
    for (let i = 0; i < 2; i++) {
      const failed = new Promise((resolve) => desc.on("error", resolve));
      desc.onUpdateConfig({ gltfModel: { url: missing } });
      await failed;
    }
  });

  it("switches clips over the configured crossfade", async () => {
    const { ctx } = context();
    const desc = new GLTFModelDesc({} as ThreeView, ctx, {
      id: "gltf",
      gltfModel: {
        url: urlOf(CLIP),
        animationAutoPlay: true,
        animationActiveClip: "clip",
        animationCrossfadeDuration: 2,
      },
    });
    const ready = animationReady(desc);
    desc.onCreate();
    await ready;
    const crossFade = vi.spyOn(desc, "crossFadeAnimation");
    desc.onUpdateConfig({ gltfModel: { animationActiveClip: "clip" } });
    expect(crossFade).toHaveBeenCalledWith("clip", "clip", 2);
  });

  it("gives a model the shadow settings updated before it loads", async () => {
    const { ctx, scene } = context();
    const desc = new GLTFModelDesc({} as ThreeView, ctx, {
      id: "gltf",
      gltfModel: { url: urlOf() },
    });
    const mesh = () => scene.getObjectByProperty("isMesh", true);
    let done = loaded(desc);
    desc.onCreate();
    desc.onUpdateConfig({ gltfModel: { castShadow: true } });
    await done;
    expect(mesh()).toMatchObject({ castShadow: true, receiveShadow: false });

    done = loaded(desc);
    desc.onUpdateConfig({
      gltfModel: { url: urlOf(), castShadow: false, receiveShadow: true },
    });
    await done;
    expect(mesh()).toMatchObject({ castShadow: false, receiveShadow: true });
  });

  it("frees the model its url replaces", async () => {
    if (!target) return;
    const { ctx, scene, shadowed } = context();
    const model: GltfFixtureOptions = {
      skinned: true,
      texture: true,
      material: { pbrMetallicRoughness: { baseColorTexture: { index: 0 } } },
    };
    const desc = await create(
      new GLTFModelDesc({} as ThreeView, ctx, {
        id: "gltf",
        gltfModel: { url: urlOf(model), castShadow: true },
      }),
    );
    const sun = new DirectionalLight();
    sun.castShadow = true;
    scene.add(sun);
    const { shadowMap, info } = target.renderer;
    const used = () => {
      draw(scene);
      const { geometries, textures } = info.memory;
      const programs = info.programs?.length;
      return { geometries, textures, programs, shadowed: shadowed.size };
    };
    shadowMap.enabled = true;
    try {
      const before = used();
      const reloaded = loaded(desc);
      desc.onUpdateConfig({ gltfModel: { url: urlOf(model) } });
      await reloaded;
      expect(used()).toEqual(before);
    } finally {
      shadowMap.enabled = false;
    }
  });

  it("draws the last url given, whichever loads first", async () => {
    const { ctx, scene } = context();
    const slow = urlOf({ offset: 100 });
    const release = holdBack(slow);
    const desc = new GLTFModelDesc({} as ThreeView, ctx, {
      id: "gltf",
      lit: false,
      gltfModel: { url: slow },
    });
    const done = loaded(desc);
    desc.onCreate();
    desc.onUpdateConfig({ gltfModel: { url: urlOf() } });
    await done;
    release();
    await settle();
    expect(draw(scene)).toEqual(GREEN);
  });

  it("registers nothing for a model deleted while it loads", async () => {
    const { ctx, shadowed, pickables } = context();
    const url = urlOf();
    const release = holdBack(url);
    const desc = new GLTFModelDesc({} as ThreeView, ctx, {
      id: "gltf",
      pickable: true,
      gltfModel: { url },
    });
    const onLoad = vi.fn();
    desc.on("load", onLoad);
    desc.onCreate();
    desc.onDestroy();
    release();
    await settle();
    expect(onLoad).not.toHaveBeenCalled();
    expect(shadowed.size).toBe(0);
    expect(pickables.size).toBe(0);
  });
});

describe.skipIf(!target)("InstancedGltfModelMeshDesc", () => {
  it("draws every mesh of a skinned model from where the camera is", async () => {
    const { ctx, scene } = context();
    await create(
      new InstancedGltfModelMeshDesc({} as ThreeView, ctx, {
        id: "gltf",
        lit: false,
        gltfModels: {
          // Drawn before the skinned mesh, being nearer.
          url: urlOf({ skinned: true, twice: [50, 0, 1] }),
          children: [{}],
        },
      }),
    );
    expect(draw(scene, 0)).toEqual(GREEN);
    expect(draw(scene, 50)).toEqual(GREEN);
  });

  // standard: glTF 2.0, "Morph Targets": a mesh is drawn with its default
  // `weights` until something animates them.
  // ref: https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#morph-targets
  it("draws a model with its default morph weights before a clip plays, and after growing", async () => {
    const { ctx, scene } = context();
    const desc = await create(
      new InstancedGltfModelMeshDesc({} as ThreeView, ctx, {
        id: "gltf",
        lit: false,
        gltfModels: {
          // The camera sees the triangle only where the full weight moves it.
          url: urlOf({ offset: 100, morph: { offset: -100, weight: 1 } }),
          children: [{}],
        },
      }),
    );
    expect(draw(scene)).toEqual(GREEN);

    const before = scene.getObjectByProperty("isInstancedMesh", true);
    for (let i = 0; i < 64; i++) desc.add({ position: { x: 50, y: 0, z: 0 } });
    const grown = scene.getObjectByProperty("isInstancedMesh", true);
    expect(grown).not.toBe(before);
    expect(draw(scene)).toEqual(GREEN);

    desc.clear();
    expect(draw(scene)).toEqual(BLUE);
  });
});
