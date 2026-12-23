import {
  Color,
  Mesh,
  BoxGeometry,
  LinearFilter,
  type Material,
  MeshBasicMaterial,
  NoColorSpace,
  type Scene,
  Texture,
  Vector2,
  Vector4,
  type WebGLRenderTarget,
} from "three";
import { describe, expect, it, vi } from "vitest";

import { FEATURE_RENDER_ORDER, STROKE_RENDER_ORDER } from "../renderOrder";
import { TexturizedSceneByTileCoordinates } from "../scene";
import { createTestTileHandler } from "../test-utils/engine";
import type { TextureOptions } from "../textures";

import { DRAPE_TEXELS_PER_PIXEL_UNIFORM } from "./drapeLineScale";
import { DEFAULT_LAYER_SETTINGS } from "./layerSettings";
import { planSlots } from "./SlotPlanner";
import {
  atlasUniforms,
  DRAPE_BAKE_SAMPLES,
  defaultAtlasFactory,
  TileTextureCompositor,
} from "./TileTextureCompositor";
import type { AtlasFactory, CompositeAtlas } from "./types";

// Minimal renderer mock — only the methods the compositor touches need to
// exist. We track `render` so tests can assert which scenes were drawn, and
// the current render target so they can assert where each draw landed.
function makeRenderer() {
  const renderer = {
    autoClear: true,
    currentTarget: null as unknown,
    getRenderTarget: vi.fn(() => renderer.currentTarget),
    setRenderTarget: vi.fn((t: unknown) => {
      renderer.currentTarget = t;
    }),
    getClearColor: vi.fn().mockImplementation((c) => c),
    getClearAlpha: vi.fn().mockReturnValue(1),
    setClearColor: vi.fn(),
    clear: vi.fn(),
    render: vi.fn(),
  };
  return renderer;
}

function makeFakeAtlas(withNormal: boolean): CompositeAtlas {
  const tex = (n: string) =>
    ({ name: n, needsUpdate: false }) as unknown as CompositeAtlas["color"];
  return {
    target: { dispose: vi.fn() } as unknown as CompositeAtlas["target"],
    color: tex("color"),
    attr: tex("attr"),
    normal: withNormal ? tex("normal") : null,
    dispose: vi.fn(),
  };
}

const fakeFactory: AtlasFactory = (_size, withNormal) =>
  makeFakeAtlas(withNormal);

/** The view's texture options, which set a vector or color bake target's
 * sampler. */
const textureOptions: TextureOptions = {
  maxAnisotropy: 4,
  minFilter: LinearFilter,
  magFilter: LinearFilter,
  useMipmaps: false,
  maxTextures: 8,
};

/** A compositor with bake targets and atlases `size` texels across. */
function setup({
  size,
  atlasFactory = fakeFactory,
}: { size?: number; atlasFactory?: AtlasFactory } = {}) {
  const renderer = makeRenderer();
  const texturizedScenes = new TexturizedSceneByTileCoordinates(
    renderer as unknown as ConstructorParameters<
      typeof TexturizedSceneByTileCoordinates
    >[0],
  );
  const compositor = new TileTextureCompositor({
    renderer: renderer as unknown as ConstructorParameters<
      typeof TileTextureCompositor
    >[0]["renderer"],
    texturizedSceneByTileCoordinates: texturizedScenes,
    mercatorY: createTestTileHandler().mercatorY,
    atlasFactory,
    size,
  });
  return { compositor, renderer, texturizedScenes };
}

function mesh() {
  return new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
}

/** A mesh whose layer asked for `transparent` (see `DrapeBakedMesh`). */
function transparentMesh() {
  return Object.assign(mesh(), { drapeTransparent: true });
}

/** A line mesh drawing a dash pattern (see `DrapeBakedMesh`). */
function dashedMesh() {
  return Object.assign(mesh(), { drapeDashed: true });
}

/** A named mesh: a stroke of polygon rings, drawn at the stroke render order
 * (`event/feature.ts`), or anything else, a fill or a line, at the feature
 * order. */
function namedMesh(name: string, stroke: boolean) {
  return Object.assign(mesh(), {
    name,
    renderOrder: stroke ? STROKE_RENDER_ORDER : FEATURE_RENDER_ORDER,
  });
}

const emptyPlan = { rasterCount: 0, vectorCount: 0, slots: [] };
const emptyGlobals = { watermask: null, colorMapTexture: null };
/** Features of a tile with no slot; with a watermask, it still takes an
 * atlas. */
const featuresWith = (hasHillshade: boolean, hasWatermask = true) => ({
  hasHillshade,
  hasElevationHeatmap: false,
  hasWatermask,
});

describe("TileTextureCompositor.acquire/release", () => {
  it("acquire returns CompositeOutputs and dedupes by handle", () => {
    const { compositor } = setup();
    const out = compositor.acquire(1n);
    // Re-acquire returns same outputs (cache dedupes).
    expect(compositor.acquire(1n)).toBe(out);
  });

  it("release pools the atlas once refCount drops to zero", () => {
    const { compositor } = setup();
    compositor.acquire(1n);
    compositor.acquire(1n);
    compositor.runCompositePassIfDirty(
      1n,
      emptyPlan,
      emptyGlobals,
      featuresWith(false),
      false,
    );
    const atlas = compositor.cache.getEntry(1n)?.atlas;
    if (!atlas) throw new Error("expected a baked atlas");

    compositor.release(1n);
    expect(atlas.dispose).not.toHaveBeenCalled();
    expect(compositor.cache.pooledCount).toBe(0);
    compositor.release(1n);
    // The entry is gone but its atlas goes to the reuse pool, not dispose.
    expect(compositor.cache.getEntry(1n)).toBeUndefined();
    expect(atlas.dispose).not.toHaveBeenCalled();
    expect(compositor.cache.pooledCount).toBe(1);
  });
});

describe("defaultAtlasFactory", () => {
  it("creates color and attr attachments, plus normal only when asked", () => {
    const factory = defaultAtlasFactory(null);

    const plain = factory(64, false);
    expect(plain.target.textures).toEqual([plain.color, plain.attr]);
    expect(plain.normal).toBeNull();

    const withNormal = factory(64, true);
    expect(withNormal.target.textures).toEqual([
      withNormal.color,
      withNormal.attr,
      withNormal.normal,
    ]);
  });
});

describe("TileTextureCompositor atlas accounting", () => {
  const bake = (
    compositor: TileTextureCompositor,
    hasHillshade: boolean,
    withNormal: boolean,
  ) =>
    compositor.runCompositePassIfDirty(
      1n,
      emptyPlan,
      emptyGlobals,
      featuresWith(hasHillshade),
      withNormal,
    );

  it("charges no bytes until the composite pass renders into the atlas", () => {
    const { compositor } = setup();
    compositor.acquire(1n);
    expect(compositor.outputsGpuBytes(1n)).toBe(0);

    bake(compositor, false, false);

    // color + attr, 512² RGBA8 each.
    expect(compositor.outputsGpuBytes(1n)).toBe(2 * 512 * 512 * 4);
  });

  it("adds the normal attachment while the main shader reads it, and drops it after", () => {
    const { compositor, renderer } = setup();
    const out = compositor.acquire(1n);

    bake(compositor, true, true);
    const atlas = compositor.cache.getEntry(1n)?.atlas;
    expect(atlas?.normal).not.toBeNull();
    expect(out.normal).toBe(atlas?.normal);
    expect(renderer.setRenderTarget).toHaveBeenCalledWith(atlas?.target);
    expect(compositor.outputsGpuBytes(1n)).toBe(3 * 512 * 512 * 4);

    compositor.markDirty(1n, "material");
    bake(compositor, false, false);
    expect(compositor.cache.getEntry(1n)?.atlas?.normal).toBeNull();
    expect(compositor.outputsGpuBytes(1n)).toBe(2 * 512 * 512 * 4);
  });

  it("keeps the atlas shape when the hillshade texture arrives after the first bake", () => {
    const { compositor } = setup();
    compositor.acquire(1n);

    // The main shader already samples normals; no hillshade layer is loaded.
    bake(compositor, false, true);
    const atlas = compositor.cache.getEntry(1n)?.atlas;
    expect(atlas?.normal).not.toBeNull();

    compositor.markDirty(1n, "hillshade");
    bake(compositor, true, true);
    expect(compositor.cache.getEntry(1n)?.atlas).toBe(atlas);
  });

  it("takes no atlas for a tile with no slot and no watermask, and gives back the one it holds", () => {
    const { compositor, renderer } = setup();
    const out = compositor.acquire(1n);
    const empty = () =>
      compositor.runCompositePassIfDirty(
        1n,
        emptyPlan,
        emptyGlobals,
        featuresWith(false, false),
        false,
      );

    expect(empty()).toBe(true);
    expect(compositor.outputsGpuBytes(1n)).toBe(0);
    expect(out.color).toBeNull();
    expect(renderer.render).not.toHaveBeenCalled();
    expect(compositor.cache.isDirty(1n)).toBe(false);

    compositor.markDirty(1n, "watermask");
    bake(compositor, false, false);
    expect(compositor.outputsGpuBytes(1n)).toBe(2 * 512 * 512 * 4);

    compositor.markDirty(1n, "watermask");
    expect(empty()).toBe(true);
    expect(compositor.outputsGpuBytes(1n)).toBe(0);
    expect(compositor.cache.pooledCount).toBe(1);
  });

  it("keeps material uniforms on the live atlas across a swap", () => {
    const { compositor } = setup();
    const uniforms = atlasUniforms(compositor.acquire(1n));
    expect(uniforms.uNormalAtlas.value).toBeNull();

    bake(compositor, true, true);

    const atlas = compositor.cache.getEntry(1n)?.atlas;
    expect(uniforms.uColorAtlas.value).toBe(atlas?.color);
    expect(uniforms.uAttrAtlas.value).toBe(atlas?.attr);
    expect(uniforms.uNormalAtlas.value).toBe(atlas?.normal);
  });
});

describe("TileTextureCompositor.renderVectorScenes", () => {
  /** Snapshot (target, camera window, stencil) at render time — the shared
   * bake camera is reframed per render and the stencil ref is set per source,
   * so mock.calls references alone are stale. `claim` marks the stencil-claim
   * quad (no color writes); `stencilRef` is the ref the draw tests or writes,
   * or null when it draws unclipped; `scissor` is the target's scissor rect,
   * or null without one. */
  function recordRenders(renderer: ReturnType<typeof makeRenderer>) {
    const calls: {
      target: unknown;
      camera: { left: number; right: number; bottom: number; top: number };
      claim: boolean;
      stencilRef: number | null;
      scissor: number[] | null;
      visible: string[];
    }[] = [];
    renderer.render.mockImplementation((scene, camera) => {
      const { left, right, bottom, top } = camera as {
        left: number;
        right: number;
        bottom: number;
        top: number;
      };
      const first = (scene as Scene).children[0] as Mesh | undefined;
      const material = first?.material as Material | undefined;
      calls.push({
        target: renderer.currentTarget,
        camera: { left, right, bottom, top },
        claim: material?.colorWrite === false,
        stencilRef: material?.stencilWrite ? material.stencilRef : null,
        scissor: scissorOf(renderer.currentTarget),
        visible: (scene as Scene).children
          .filter((child) => child.visible)
          .map((child) => child.name),
      });
    });
    return calls;
  }

  /** The scissor rect of a pick target with the scissor test on, or null. */
  function scissorOf(target: unknown) {
    const t = target as { scissor?: Vector4; scissorTest?: boolean } | null;
    return t?.scissorTest && t.scissor
      ? [t.scissor.x, t.scissor.y, t.scissor.z, t.scissor.w]
      : null;
  }

  // A finer tile covering the target's west half, and a coarser ancestor
  // framing a quarter of itself, given finer first.
  const finerAndAncestor = [
    { tileHandle: 2n, uvOffset: [0, 0], uvScale: [2, 1] },
    { tileHandle: 1n, uvOffset: [0.5, 0.5], uvScale: [0.5, 0.5] },
  ] as {
    tileHandle: bigint;
    uvOffset: [number, number];
    uvScale: [number, number];
  }[];
  const finer = { left: -1, right: 3, bottom: -1, top: 1 };
  const ancestor = { left: 0, right: 1, bottom: 0, top: 1 };

  it("draws an opaque layer unclipped, the ancestor first and the finer source over it", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", mesh(), 0);
    texturizedScenes.add(2n, "layer-a", mesh(), 0);
    const calls = recordRenders(renderer);

    compositor.renderVectorScenes(
      [{ layerId: "layer-a", sources: finerAndAncestor }],
      textureOptions,
    );

    expect(
      calls.slice(0, 2).map(({ claim, stencilRef, camera }) => ({
        claim,
        stencilRef,
        camera,
      })),
    ).toEqual([
      { claim: false, stencilRef: null, camera: ancestor },
      { claim: false, stencilRef: null, camera: finer },
    ]);
  });

  it("draws an opaque pick bake unscissored, in the display's order", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", mesh(), 0);
    texturizedScenes.add(2n, "layer-a", mesh(), 0);
    const calls = recordRenders(renderer);

    compositor.renderVectorScenes(
      [{ layerId: "layer-a", sources: finerAndAncestor }],
      textureOptions,
      { antialias: false },
    );

    // A cap drawn past the finer tile's edge from its buffer is pickable.
    expect(calls.map(({ camera, scissor }) => ({ camera, scissor }))).toEqual([
      { camera: ancestor, scissor: null },
      { camera: finer, scissor: null },
    ]);
  });

  it("gives each source of a translucent pick bake its whole tile, as the display's claims do", () => {
    const { compositor, renderer, texturizedScenes } = setup({ size: 256 });
    texturizedScenes.add(1n, "layer-a", transparentMesh(), 0);
    texturizedScenes.add(2n, "layer-a", transparentMesh(), 0);
    const calls = recordRenders(renderer);
    const clears: (number[] | null)[] = [];
    renderer.clear.mockImplementation(() =>
      clears.push(scissorOf(renderer.currentTarget)),
    );

    compositor.renderVectorScenes(
      [{ layerId: "layer-a", sources: finerAndAncestor }],
      textureOptions,
      { antialias: false },
    );
    const rt = calls[0].target as { scissorTest: boolean };

    // The ancestor first; the finer source then clears its tile and draws
    // there only, so none of the ancestor's ids stay inside it.
    expect(calls.map(({ camera, scissor }) => ({ camera, scissor }))).toEqual([
      { camera: ancestor, scissor: null },
      { camera: finer, scissor: [0, 0, 128, 256] },
    ]);
    expect(clears).toEqual([null, [0, 0, 128, 256]]);
    expect(rt.scissorTest).toBe(false);
  });

  it("draws every source's fills before any source's strokes in an opaque bake and its pick", () => {
    for (const antialias of [true, false]) {
      const { compositor, renderer, texturizedScenes } = setup();
      const meshes = [
        namedMesh("ancestor fill", false),
        namedMesh("ancestor stroke", true),
        namedMesh("finer fill", false),
        namedMesh("finer stroke", true),
      ];
      texturizedScenes.add(1n, "layer-a", meshes[0], 0);
      texturizedScenes.add(1n, "layer-a", meshes[1], 0);
      texturizedScenes.add(2n, "layer-a", meshes[2], 0);
      texturizedScenes.add(2n, "layer-a", meshes[3], 0);
      // A line of the layer's line strings draws at the feature order, so it
      // stacks among the fills as it does in one source's render.
      const line = namedMesh("finer line", false);
      texturizedScenes.add(2n, "layer-a", line, 0);
      meshes.push(line);
      // A hidden feature's mesh stays out of both passes, and hidden.
      const hidden = Object.assign(namedMesh("hidden fill", false), {
        visible: false,
      });
      texturizedScenes.add(2n, "layer-a", hidden, 0);
      const calls = recordRenders(renderer);

      compositor.renderVectorScenes(
        [{ layerId: "layer-a", sources: finerAndAncestor }],
        textureOptions,
        { antialias },
      );

      // A finer source's fill drawn after the ancestor's stroke would cover
      // the part of it reaching over the finer tile; each mesh draws once.
      // The MSAA resolve's quad has no name.
      const scenes = calls.filter((c) => c.visible.some((name) => name));
      expect(
        scenes.map(({ camera, visible, stencilRef, scissor }) => ({
          camera,
          visible,
          stencilRef,
          scissor,
        })),
      ).toEqual([
        {
          camera: ancestor,
          visible: ["ancestor fill"],
          stencilRef: null,
          scissor: null,
        },
        {
          camera: finer,
          visible: ["finer fill", "finer line"],
          stencilRef: null,
          scissor: null,
        },
        {
          camera: ancestor,
          visible: ["ancestor stroke"],
          stencilRef: null,
          scissor: null,
        },
        {
          camera: finer,
          visible: ["finer stroke"],
          stencilRef: null,
          scissor: null,
        },
      ]);
      expect(meshes.every((m) => m.visible)).toBe(true);
      expect(hidden.visible).toBe(false);
    }
  });

  it("draws a single source's fills and strokes in one render, stacked by render order", () => {
    // Three resolves the multisampled bake target after each render, so a
    // source alone takes one: its render order already draws its strokes
    // over its fills, as the passes over several sources do.
    for (const antialias of [true, false]) {
      const { compositor, renderer, texturizedScenes } = setup();
      texturizedScenes.add(1n, "layer-a", namedMesh("fill", false), 0);
      texturizedScenes.add(1n, "layer-a", namedMesh("stroke", true), 0);
      const calls = recordRenders(renderer);

      compositor.renderVectorScenes(
        [
          {
            layerId: "layer-a",
            sources: [{ tileHandle: 1n, uvOffset: [0, 0], uvScale: [1, 1] }],
          },
        ],
        textureOptions,
        { antialias },
      );

      const scenes = calls.filter((c) => c.visible.some((name) => name));
      expect(scenes.map(({ visible }) => visible)).toEqual([
        ["fill", "stroke"],
      ]);
    }
  });

  it("clips a layer drawing a dash pattern as it clips a translucent one, in the display and its pick", () => {
    // Each source's copy of a line starts its dashes where its clip cut it,
    // so two copies over the same texels draw different dashes.
    const display = setup();
    display.texturizedScenes.add(1n, "layer-a", mesh(), 0);
    display.texturizedScenes.add(2n, "layer-a", dashedMesh(), 0);
    const displayCalls = recordRenders(display.renderer);
    display.compositor.renderVectorScenes(
      [{ layerId: "layer-a", sources: finerAndAncestor }],
      textureOptions,
    );
    expect(
      displayCalls.slice(0, 4).map(({ claim, stencilRef, camera }) => ({
        claim,
        stencilRef,
        camera,
      })),
    ).toEqual([
      { claim: true, stencilRef: 0xff, camera: finer },
      { claim: false, stencilRef: 0xff, camera: finer },
      { claim: true, stencilRef: 0xfe, camera: ancestor },
      { claim: false, stencilRef: 0xfe, camera: ancestor },
    ]);

    const pick = setup({ size: 256 });
    pick.texturizedScenes.add(1n, "layer-a", mesh(), 0);
    pick.texturizedScenes.add(2n, "layer-a", dashedMesh(), 0);
    const pickCalls = recordRenders(pick.renderer);
    pick.compositor.renderVectorScenes(
      [{ layerId: "layer-a", sources: finerAndAncestor }],
      textureOptions,
      { antialias: false },
    );
    expect(
      pickCalls.map(({ camera, scissor }) => ({ camera, scissor })),
    ).toEqual([
      { camera: ancestor, scissor: null },
      { camera: finer, scissor: [0, 0, 128, 256] },
    ]);
  });

  it("gives a translucent pick bake's finer source covering the whole target all of it, over nested ancestors", () => {
    const { compositor, renderer, texturizedScenes } = setup({ size: 256 });
    texturizedScenes.add(1n, "layer-a", transparentMesh(), 0);
    texturizedScenes.add(2n, "layer-a", transparentMesh(), 0);
    const calls = recordRenders(renderer);
    const clears: (number[] | null)[] = [];
    renderer.clear.mockImplementation(() =>
      clears.push(scissorOf(renderer.currentTarget)),
    );

    // Two ancestors, each holding the whole terrain tile: the display's
    // claims give every texel to the finer one.
    compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [
            { tileHandle: 2n, uvOffset: [0.5, 0.5], uvScale: [0.5, 0.5] },
            { tileHandle: 1n, uvOffset: [0.25, 0.25], uvScale: [0.25, 0.25] },
          ],
        },
      ],
      textureOptions,
      { antialias: false },
    );

    expect(calls.map(({ scissor }) => scissor)).toEqual([
      null,
      [0, 0, 256, 256],
    ]);
    expect(clears).toEqual([null, [0, 0, 256, 256]]);
  });

  it("bakes each layer through the shared MSAA target and resolves into a bake target of its own", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", mesh(), 0);
    texturizedScenes.add(2n, "layer-b", mesh(), 1);
    const calls = recordRenders(renderer);

    const [texture0, texture1] = compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [{ tileHandle: 1n, uvOffset: [0, 0], uvScale: [1, 1] }],
        },
        {
          layerId: "layer-b",
          sources: [{ tileHandle: 2n, uvOffset: [0, 0], uvScale: [1, 1] }],
        },
      ],
      textureOptions,
    );

    // Per populated slot: one scene render into the shared MSAA target plus
    // one resolve copy into the slot target; only the MSAA target is cleared
    // (the full-frame resolve overwrites the slot target).
    expect(calls.length).toBe(4);
    expect(renderer.clear).toHaveBeenCalledTimes(2);
    const msaa = calls[0].target as {
      samples?: number;
      stencilBuffer?: boolean;
    };
    expect(msaa.samples).toBe(DRAPE_BAKE_SAMPLES);
    expect(msaa.stencilBuffer).toBe(true);
    const textureOf = (target: unknown) =>
      (target as { texture: Texture }).texture;
    expect(calls.map((c) => c.target)).toEqual([
      msaa,
      calls[1].target,
      msaa,
      calls[3].target,
    ]);
    expect(textureOf(calls[1].target)).toBe(texture0);
    expect(textureOf(calls[3].target)).toBe(texture1);
    expect(texture1).not.toBe(texture0);
    // Neither target has a depth or stencil buffer: no bake material reads
    // one, and the MSAA target clips the sources.
    for (const target of [calls[1].target, calls[3].target]) {
      expect(target).toMatchObject({
        depthBuffer: false,
        stencilBuffer: false,
      });
    }
  });

  it("accumulates a layer's N:M sources into the MSAA target, clearing it once", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    // Two WM source tiles overlapping one Geographic terrain tile, both backing
    // the same layer (west half and east half).
    texturizedScenes.add(1n, "layer-a", mesh(), 0);
    texturizedScenes.add(2n, "layer-a", mesh(), 0);
    const calls = recordRenders(renderer);

    compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [
            { tileHandle: 1n, uvOffset: [0, 0], uvScale: [0.5, 1] },
            { tileHandle: 2n, uvOffset: [0.5, 0], uvScale: [0.5, 1] },
          ],
        },
      ],
      textureOptions,
    );

    // Both sources framed into their halves of the MSAA target, which was
    // cleared exactly once so the second source mosaics with the first
    // instead of wiping it, then one resolve copy. autoClear restored. An
    // opaque layer draws its overlaps unclipped: a duplicate covers an
    // identical texel.
    expect(calls.length).toBe(3);
    expect(renderer.clear).toHaveBeenCalledTimes(1);
    expect(calls[0].camera).toEqual({ left: -1, right: 0, bottom: -1, top: 1 });
    expect(calls[1].camera).toEqual({ left: 0, right: 1, bottom: -1, top: 1 });
    expect(calls[0].target).toBe(calls[1].target);
    expect(calls.map((c) => c.stencilRef)).toEqual([null, null, null]);
    expect(renderer.autoClear).toBe(true);
  });

  it("clips each source of a transparent layer to the texels it claimed in the stencil", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    const m1 = transparentMesh();
    const m2 = mesh();
    texturizedScenes.add(1n, "layer-a", m1, 0);
    texturizedScenes.add(2n, "layer-a", m2, 0);
    const calls = recordRenders(renderer);

    compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [
            { tileHandle: 1n, uvOffset: [0, 0], uvScale: [0.5, 1] },
            { tileHandle: 2n, uvOffset: [0.5, 0], uvScale: [0.5, 1] },
          ],
        },
      ],
      textureOptions,
    );

    // One transparent mesh clips the whole layer: each source claims its
    // frame with its own ref, then draws only where the stencil holds it.
    expect(
      calls.slice(0, 4).map(({ claim, stencilRef }) => ({ claim, stencilRef })),
    ).toEqual([
      { claim: true, stencilRef: 0xff },
      { claim: false, stencilRef: 0xff },
      { claim: true, stencilRef: 0xfe },
      { claim: false, stencilRef: 0xfe },
    ]);
    // The clip is lifted once the source is drawn.
    expect(m1.material.stencilWrite).toBe(false);
    expect(m2.material.stencilWrite).toBe(false);
  });

  it("draws a transparent layer's finer sources before a coarser ancestor, which fills only the rest", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", transparentMesh(), 0);
    texturizedScenes.add(2n, "layer-a", transparentMesh(), 0);
    const calls = recordRenders(renderer);

    // Tile 1 is a coarser ancestor (the terrain tile frames a quarter of it);
    // tile 2 is a finer source covering the terrain tile's west half.
    compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [
            { tileHandle: 1n, uvOffset: [0, 0], uvScale: [0.5, 0.5] },
            { tileHandle: 2n, uvOffset: [0, 0], uvScale: [2, 1] },
          ],
        },
      ],
      textureOptions,
    );

    expect(calls[1].camera).toEqual({ left: -1, right: 3, bottom: -1, top: 1 });
    expect(calls[3].camera).toEqual({ left: -1, right: 0, bottom: -1, top: 0 });
  });

  it("frames the terrain sub-rect when the source resolves to a coarser ancestor", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", mesh(), 0);
    const calls = recordRenders(renderer);

    // NW quadrant of the ancestor: uvOffset=(0,0.5), uvScale=(0.5,0.5).
    compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [
            { tileHandle: 1n, uvOffset: [0, 0.5], uvScale: [0.5, 0.5] },
          ],
        },
      ],
      textureOptions,
    );

    // Scene render through the camera window [-1,0]×[0,1] (matches
    // ortho_camera_transform for the NW sub-tile), then the full-frame
    // resolve copy.
    expect(calls.length).toBe(2);
    expect(calls[0].camera).toEqual({ left: -1, right: 0, bottom: 0, top: 1 });
    expect(calls[1].camera).toEqual({ left: -1, right: 1, bottom: -1, top: 1 });
  });

  it("renders pick bakes (antialias: false) straight into the slot target with the framed camera", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", transparentMesh(), 0);
    const calls = recordRenders(renderer);

    const [texture] = compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [
            { tileHandle: 1n, uvOffset: [0, 0.5], uvScale: [0.5, 0.5] },
          ],
        },
      ],
      textureOptions,
      { antialias: false },
    );

    // No MSAA intermediate and no resolve copy: the MSAA resolve would
    // average id-encoded colors along feature edges into ids that don't
    // exist. One direct render, camera-windowed like the pre-MSAA path, and
    // unclipped even for a transparent layer: the slot target has no stencil
    // buffer.
    expect(calls.length).toBe(1);
    expect((calls[0].target as { texture: Texture }).texture).toBe(texture);
    expect(calls[0].stencilRef).toBeNull();
    expect(calls[0].camera).toEqual({ left: -1, right: 0, bottom: 0, top: 1 });
    expect(renderer.clear).toHaveBeenCalledTimes(1);
  });

  const layerA = [
    {
      layerId: "layer-a",
      sources: [
        {
          tileHandle: 1n,
          uvOffset: [0, 0] as [number, number],
          uvScale: [1, 1] as [number, number],
        },
      ],
    },
  ];

  it("touches no target for a slot whose source scene was removed, and returns no texture for it", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    const m = mesh();
    texturizedScenes.add(1n, "layer-a", m, 0);
    compositor.renderVectorScenes(layerA, textureOptions);
    expect(renderer.render).toHaveBeenCalledTimes(2);
    expect(renderer.clear).toHaveBeenCalledTimes(1);

    // The scene went away: nothing is drawn, and the caller hides the slot,
    // so no target needs a clear.
    texturizedScenes.removeMesh(1n, "layer-a", m);
    expect(compositor.renderVectorScenes(layerA, textureOptions)).toEqual([
      null,
    ]);
    expect(renderer.render).toHaveBeenCalledTimes(2);
    expect(renderer.clear).toHaveBeenCalledTimes(1);
  });

  it("touches no target without slots (no GPU allocation)", () => {
    const { compositor, renderer } = setup();

    expect(compositor.renderVectorScenes([], textureOptions)).toEqual([]);

    // Render-targeting a target would create its GL framebuffer.
    expect(renderer.setRenderTarget.mock.calls.every(([t]) => t === null)).toBe(
      true,
    );
    expect(renderer.render).not.toHaveBeenCalled();
    expect(renderer.clear).not.toHaveBeenCalled();
    expect(compositor.fixedGpuBytes()).toBe(0);
  });

  it("bakes the next tile's slot into the target the last bake used, and grows only with the slots one bake draws", () => {
    const { compositor, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", mesh(), 0);
    texturizedScenes.add(2n, "layer-b", mesh(), 0);
    const layerB = [
      {
        ...layerA[0],
        layerId: "layer-b",
        sources: [{ ...layerA[0].sources[0], tileHandle: 2n }],
      },
    ];

    const [a] = compositor.renderVectorScenes(layerA, textureOptions);
    const [b] = compositor.renderVectorScenes(layerB, textureOptions);
    expect(b).toBe(a);

    const both = compositor.renderVectorScenes(
      [...layerA, ...layerB],
      textureOptions,
    );
    expect(both[0]).toBe(a);
    expect(both[1]).not.toBe(a);
    compositor.renderVectorScenes(layerA, textureOptions);
    // Two vector targets and the MSAA target, which stay.
    expect(compositor.fixedGpuBytes()).toBe(512 * 512 * 4 * (2 + 10));
  });

  it("draws the bake at the line scale it is given", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", mesh(), 0);
    const scales: number[] = [];
    renderer.render.mockImplementation(() => {
      scales.push(DRAPE_TEXELS_PER_PIXEL_UNIFORM.value);
    });

    compositor.renderVectorScenes(layerA, textureOptions, {
      lineTexelsPerPixel: 0.25,
    });
    compositor.renderVectorScenes(layerA, textureOptions);

    // The scene and the MSAA resolve quad of each bake.
    expect(scales).toEqual([0.25, 0.25, 1, 1]);
  });

  it("touches no target while the slot's source scene hasn't reached the cache", () => {
    const { compositor, renderer } = setup();

    // The layer stays transparent during the transition window (a coarser
    // ancestor backs the gap via the Rust scene-ready walk-up): the caller
    // hides a slot the bake returns no texture for.
    expect(
      compositor.renderVectorScenes(
        [
          {
            layerId: "pending",
            sources: [{ tileHandle: 99n, uvOffset: [0, 0], uvScale: [1, 1] }],
          },
        ],
        textureOptions,
      ),
    ).toEqual([null]);

    expect(renderer.render).not.toHaveBeenCalled();
    expect(renderer.clear).not.toHaveBeenCalled();
    expect(renderer.setRenderTarget.mock.calls.every(([t]) => t === null)).toBe(
      true,
    );
  });
});

describe("TileTextureCompositor shared vector bake targets", () => {
  const layerA = [
    {
      layerId: "layer-a",
      sources: [
        {
          tileHandle: 1n,
          uvOffset: [0, 0] as [number, number],
          uvScale: [1, 1] as [number, number],
        },
      ],
    },
  ];

  it("bakes into a target with the view's sampler and no depth or stencil", () => {
    const { compositor, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", mesh(), 0);

    const [texture] = compositor.renderVectorScenes(layerA, textureOptions);

    // A vector drape is linear, sampled like a directly bound layer; the MSAA
    // target clips its sources, so the bake target needs no stencil.
    expect(texture).toMatchObject({
      colorSpace: NoColorSpace,
      minFilter: LinearFilter,
      anisotropy: 4,
      generateMipmaps: false,
    });
    // Every draw into it tests no depth (the MSAA resolve copy, a pick bake's
    // draped meshes), so it holds only the color fixedGpuBytes counts.
    const [target] = (
      compositor as unknown as { vectorBakeTargets: WebGLRenderTarget[] }
    ).vectorBakeTargets;
    expect(target.depthBuffer).toBe(false);
    expect(target.stencilBuffer).toBe(false);
  });

  it("asks for a fixed-bytes report when a bake creates a target, with the target counted, and not when it reuses one", () => {
    const { compositor, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", mesh(), 0);
    texturizedScenes.add(2n, "layer-b", mesh(), 0);
    const layerB = [
      {
        ...layerA[0],
        layerId: "layer-b",
        sources: [{ ...layerA[0].sources[0], tileHandle: 2n }],
      },
    ];
    const reported: number[] = [];
    compositor.onFixedGpuBytesChanged = () =>
      reported.push(compositor.fixedGpuBytes());

    compositor.renderVectorScenes(layerA, textureOptions);
    compositor.renderVectorScenes(layerB, textureOptions);
    compositor.renderVectorScenes([...layerA, ...layerB], textureOptions);
    compositor.renderVectorScenes(layerA, textureOptions, { antialias: false });

    // The first vector target and then the MSAA target on the first bake;
    // the second vector target on the bake of two layers; nothing on reuse.
    const target = 512 * 512 * 4;
    expect(reported).toEqual([1 * target, 11 * target, 12 * target]);
  });
});

describe("TileTextureCompositor.compositePick", () => {
  const vectorPlan = planSlots(
    [
      {
        kind: "raster",
        region: "vector",
        absSlot: 4,
        texture: new Texture(),
        uvOffset: new Vector2(0, 0),
        uvScale: new Vector2(1, 1),
        color: new Color(),
        opacity: 1,
        settings: DEFAULT_LAYER_SETTINGS,
      },
    ],
    4,
    8,
  );

  it("renders every tile into one atlas, counted as fixed memory from its first pick, which the outputs read until the pick ends", () => {
    const { compositor, renderer } = setup();
    const reported: number[] = [];
    compositor.onFixedGpuBytesChanged = () =>
      reported.push(compositor.fixedGpuBytes());
    const [a, b] = [compositor.acquire(1n), compositor.acquire(2n)];
    compositor.runCompositePassIfDirty(
      1n,
      vectorPlan,
      emptyGlobals,
      featuresWith(false, false),
      false,
    );
    const { color, attr, settings } = a;
    renderer.render.mockClear();

    compositor.compositePick(1n, vectorPlan);
    const pick = a.color;
    expect(pick).not.toBeNull();
    expect(pick).not.toBe(color);
    expect(a.attr).not.toBe(attr);
    compositor.compositePick(2n, vectorPlan);
    compositor.compositePick(1n, vectorPlan);

    expect(b.color).toBe(pick);
    expect(renderer.render).toHaveBeenCalledTimes(3);
    expect(reported).toEqual([512 * 512 * 4 * 2]);

    compositor.endPick(1n);
    compositor.endPick(2n);
    expect([a.color, a.attr, a.settings]).toEqual([color, attr, settings]);
    // The second tile was never composited for display.
    expect(b.color).toBeNull();
    expect(compositor.cache.isDirty(1n)).toBe(false);
    expect(compositor.cache.isDirty(2n)).toBe(true);
  });

  it("gives a tile without a vector layer nothing to read, and creates no atlas for it", () => {
    const { compositor, renderer } = setup();
    const outputs = compositor.acquire(1n);
    compositor.runCompositePassIfDirty(
      1n,
      emptyPlan,
      emptyGlobals,
      featuresWith(false),
      false,
    );
    const { color } = outputs;
    expect(color).not.toBeNull();
    renderer.render.mockClear();

    compositor.compositePick(1n, emptyPlan);

    expect([outputs.color, outputs.attr]).toEqual([null, null]);
    expect(renderer.render).not.toHaveBeenCalled();
    expect(compositor.fixedGpuBytes()).toBe(0);
    compositor.endPick(1n);
    expect(outputs.color).toBe(color);
  });

  it("disposes the pick atlas with the compositor", () => {
    const atlases: CompositeAtlas[] = [];
    const { compositor } = setup({
      atlasFactory: (_size, withNormal) => {
        const atlas = makeFakeAtlas(withNormal);
        atlases.push(atlas);
        return atlas;
      },
    });
    compositor.acquire(1n);
    compositor.compositePick(1n, vectorPlan);
    compositor.endPick(1n);
    compositor.release(1n);

    compositor.dispose();

    expect(atlases).toHaveLength(1);
    expect(atlases[0].dispose).toHaveBeenCalledOnce();
    expect(compositor.fixedGpuBytes()).toBe(0);
  });
});

describe("TileTextureCompositor.setLineZoom", () => {
  it("keeps the zoom quantized, and the last one while the view has none", () => {
    const { compositor } = setup();
    expect(compositor.lineZoom).toBeUndefined();

    compositor.setLineZoom(12.3, true);
    expect(compositor.lineZoom).toBe(12.5);
    compositor.setLineZoom(undefined, true);
    expect(compositor.lineZoom).toBe(12.5);
    compositor.setLineZoom(11.9, true);
    expect(compositor.lineZoom).toBe(12);
  });

  it("starts each frame's line re-bake turns", () => {
    const { compositor } = setup();
    compositor.setLineZoom(12, true);
    expect(compositor.lineRebakes.take(1n, 1)).toBe(false);
    expect(compositor.lineRebakes.waiting).toBe(true);
    compositor.setLineZoom(12, true);
    expect(compositor.lineRebakes.take(1n, 1)).toBe(true);
    expect(compositor.lineRebakes.waiting).toBe(false);
  });

  it("needs another frame while the zoom is unsettled or a tile waits for a turn", () => {
    const { compositor } = setup();
    compositor.setLineZoom(12, true);
    expect(compositor.needsLineFrame).toBe(false);

    compositor.setLineZoom(12, false);
    expect(compositor.needsLineFrame).toBe(true);

    compositor.setLineZoom(12, true);
    expect(compositor.lineRebakes.take(1n, 1)).toBe(false);
    expect(compositor.needsLineFrame).toBe(true);

    compositor.setLineZoom(12, true);
    expect(compositor.lineRebakes.take(1n, 1)).toBe(true);
    expect(compositor.needsLineFrame).toBe(false);
  });
});

describe("TileTextureCompositor.renderRasterTiles", () => {
  const fakeRT = (): unknown => ({ texture: { needsUpdate: false } });
  // A bake source texture: `configureRasterBakeSource` mutates these sampler
  // fields in place, so a plain object stands in for a three.js Texture.
  const fakeTex = (name: string): unknown => ({
    name,
    colorSpace: "",
    minFilter: 0,
    magFilter: 0,
    generateMipmaps: false,
    needsUpdate: false,
  });
  /** The texture bound to the bake quad at each render call, in draw order. */
  const trackDrawnMaps = (renderer: ReturnType<typeof makeRenderer>) => {
    const maps: unknown[] = [];
    renderer.render.mockImplementation((scene) => {
      const quad = (scene as { children: { material: { map: unknown } }[] })
        .children[0];
      maps.push(quad.material.map);
    });
    return maps;
  };

  it("paints the no-data underlay across a heatmap target before its sources", () => {
    const { compositor, renderer } = setup();
    const maps = trackDrawnMaps(renderer);
    const src = fakeTex("dem");

    compositor.renderRasterTiles(
      [
        {
          isElevationHeatmap: true,
          noDataColor: [1, 2, 3],
          sources: [
            { texture: src as never, uvOffset: [0, 0], uvScale: [1, 1] },
          ],
        },
      ],
      [fakeRT() as never],
    );

    // First draw: the 1×1 no-data texture (decoder boundary color, opaque
    // alpha) spanning the whole target; the DEM source then overwrites the
    // covered region, leaving uncovered regions decoding as no-data.
    expect(maps).toHaveLength(2);
    const underlay = maps[0] as { image: { data: Uint8Array } };
    expect(Array.from(underlay.image.data)).toEqual([1, 2, 3, 255]);
    expect(maps[1]).toBe(src);
    // The underlay is framed over the full target (identity camera window).
    const cam = renderer.render.mock.calls[0][1] as {
      left: number;
      right: number;
      bottom: number;
      top: number;
    };
    expect([cam.left, cam.right, cam.bottom, cam.top]).toEqual([-1, 1, -1, 1]);
    // Cleared once: underlay and source accumulate into the same target.
    expect(renderer.clear).toHaveBeenCalledTimes(1);
  });

  it("draws sources coarse-first so finer tiles overwrite the ancestor", () => {
    const { compositor, renderer } = setup();
    const maps = trackDrawnMaps(renderer);
    // A finer-than-terrain tile (uvScale > 1) and a coarse ancestor fallback
    // (uvScale < 1) covering the whole rect, listed fine-first: the bake must
    // reorder by ascending uvScale or the ancestor buries the finer tile.
    const fine = fakeTex("fine");
    const coarse = fakeTex("coarse");

    compositor.renderRasterTiles(
      [
        {
          isElevationHeatmap: false,
          sources: [
            { texture: fine as never, uvOffset: [0, 0], uvScale: [2, 2] },
            {
              texture: coarse as never,
              uvOffset: [0, 0],
              uvScale: [0.5, 0.5],
            },
          ],
        },
      ],
      [fakeRT() as never],
    );

    expect(maps).toEqual([coarse, fine]);
    expect(renderer.clear).toHaveBeenCalledTimes(1);
  });

  it("skips a never-touched render target that has no slot (no GPU allocation)", () => {
    const { compositor, renderer } = setup();

    const rt = fakeRT();
    compositor.renderRasterTiles([], [rt as never]);

    // Render-targeting the RT would create its GL framebuffer; an empty slot
    // whose target was never baked must not pay that cost (same invariant as
    // the vector bake — both run through the shared bake loop).
    expect(renderer.setRenderTarget).not.toHaveBeenCalledWith(rt);
    expect(renderer.render).not.toHaveBeenCalled();
    expect(renderer.clear).not.toHaveBeenCalled();
  });
});
