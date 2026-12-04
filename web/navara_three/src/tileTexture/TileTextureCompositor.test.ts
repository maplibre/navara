import {
  Mesh,
  BoxGeometry,
  type Material,
  MeshBasicMaterial,
  type Scene,
  Vector4,
} from "three";
import { describe, expect, it, vi } from "vitest";

import { TexturizedSceneByTileCoordinates } from "../scene";
import { createTestTileHandler } from "../test-utils/engine";

import { DRAPE_TEXELS_PER_PIXEL_UNIFORM } from "./drapeLineScale";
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

function setup() {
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
    atlasFactory: fakeFactory,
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

/** The lines of polygon rings only, which stay inside their tile (see
 * `DrapeBakedMesh`). */
function outlineMesh() {
  return Object.assign(mesh(), { drapeTileClipStart: 0 });
}

/** Lines, then the lines of polygon rings from index 12 on. */
function linesAndRingsMesh() {
  return Object.assign(mesh(), { drapeTileClipStart: 12 });
}

const emptyPlan = { rasterCount: 0, vectorCount: 0, boundary: 2, slots: [] };
const emptyGlobals = { watermask: null, colorMapTexture: null };
const featuresWith = (hasHillshade: boolean) => ({
  hasHillshade,
  hasWater: false,
  hasElevationHeatmap: false,
  hasWatermask: false,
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
    expect(compositor.atlasGpuBytes(1n)).toBe(0);

    bake(compositor, false, false);

    // color + attr, 512² RGBA8 each.
    expect(compositor.atlasGpuBytes(1n)).toBe(2 * 512 * 512 * 4);
  });

  it("adds the normal attachment while the main shader reads it, and drops it after", () => {
    const { compositor, renderer } = setup();
    const out = compositor.acquire(1n);

    bake(compositor, true, true);
    const atlas = compositor.cache.getEntry(1n)?.atlas;
    expect(atlas?.normal).not.toBeNull();
    expect(out.normal).toBe(atlas?.normal);
    expect(renderer.setRenderTarget).toHaveBeenCalledWith(atlas?.target);
    expect(compositor.atlasGpuBytes(1n)).toBe(3 * 512 * 512 * 4);

    compositor.markDirty(1n, "material");
    bake(compositor, false, false);
    expect(compositor.cache.getEntry(1n)?.atlas?.normal).toBeNull();
    expect(compositor.atlasGpuBytes(1n)).toBe(2 * 512 * 512 * 4);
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
  const fakeRT = (): unknown => ({ texture: { needsUpdate: false } });

  /** Snapshot (target, camera window, stencil) at render time — the shared
   * bake camera is reframed per render and the stencil ref is set per source,
   * so mock.calls references alone are stale. `claim` marks the stencil-claim
   * quad (no color writes); `stencilRef` is the ref the draw tests or writes,
   * or null when it draws unclipped; `meshRefs` holds it for every mesh of
   * the scene, and `ranges` the `[start, count]` each draws, or null when
   * hidden; `scissor` is the target's scissor rect, or null without one. */
  function recordRenders(renderer: ReturnType<typeof makeRenderer>) {
    const calls: {
      target: unknown;
      camera: { left: number; right: number; bottom: number; top: number };
      claim: boolean;
      stencilRef: number | null;
      meshRefs: (number | null)[];
      ranges: ([number, number] | null)[];
      scissor: number[] | null;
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
      const ref = (m: Material | undefined) =>
        m?.stencilWrite ? m.stencilRef : null;
      const target = renderer.currentTarget as {
        scissor?: { x: number; y: number; z: number; w: number };
        scissorTest?: boolean;
      } | null;
      calls.push({
        target: renderer.currentTarget,
        camera: { left, right, bottom, top },
        claim: material?.colorWrite === false,
        stencilRef: ref(material),
        meshRefs: (scene as Scene).children.map((c) =>
          ref((c as Mesh).material as Material),
        ),
        ranges: (scene as Scene).children.map((c) => {
          const { start, count } = (c as Mesh).geometry.drawRange;
          return c.visible ? [start, count] : null;
        }),
        scissor:
          target?.scissorTest && target.scissor
            ? [
                target.scissor.x,
                target.scissor.y,
                target.scissor.z,
                target.scissor.w,
              ]
            : null,
      });
    });
    return calls;
  }

  it("bakes each layer through the shared MSAA target and resolves into its render target", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", mesh(), 0);
    texturizedScenes.add(2n, "layer-b", mesh(), 1);
    const calls = recordRenders(renderer);

    const rt0 = fakeRT();
    const rt1 = fakeRT();
    compositor.renderVectorScenes(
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
      [rt0 as never, rt1 as never],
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
    expect(calls.map((c) => c.target)).toEqual([msaa, rt0, msaa, rt1]);
    expect(
      (rt0 as { texture: { needsUpdate: boolean } }).texture.needsUpdate,
    ).toBe(true);
    expect(
      (rt1 as { texture: { needsUpdate: boolean } }).texture.needsUpdate,
    ).toBe(true);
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
      [fakeRT() as never],
    );

    // Both sources framed into their halves of the MSAA target, which was
    // cleared exactly once so the second source mosaics with the first
    // instead of wiping it, then one resolve copy. autoClear restored.
    const draws = calls.filter((c) => !c.claim);
    expect(draws.length).toBe(3);
    expect(renderer.clear).toHaveBeenCalledTimes(1);
    expect(draws[0].camera).toEqual({ left: -1, right: 0, bottom: -1, top: 1 });
    expect(draws[1].camera).toEqual({ left: 0, right: 1, bottom: -1, top: 1 });
    expect(draws[0].target).toBe(draws[1].target);
    expect(renderer.autoClear).toBe(true);
  });

  it("clips an opaque layer's outlines, not its lines, to the tile of a source covering part of the target", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    // A clipped ring's outline runs along the clip edge in the buffer, which
    // lies inside the neighbouring source's frame: only the stencil keeps it
    // out. A line from the buffer reaching over the edge must be drawn.
    const outline1 = outlineMesh();
    const line1 = mesh();
    texturizedScenes.add(1n, "layer-a", outline1, 0);
    texturizedScenes.add(1n, "layer-a", line1, 0);
    texturizedScenes.add(2n, "layer-a", outlineMesh(), 0);
    texturizedScenes.add(2n, "layer-a", mesh(), 0);
    const calls = recordRenders(renderer);

    // Tile 1 fills the west half of the target, tile 2 the east half.
    compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [
            { tileHandle: 1n, uvOffset: [0, 0], uvScale: [2, 1] },
            { tileHandle: 2n, uvOffset: [-1, 0], uvScale: [2, 1] },
          ],
        },
      ],
      [fakeRT() as never],
    );

    // Each source claims its frame, draws its lines, then its outline in the
    // stencil.
    const lines = {
      claim: false,
      meshRefs: [null, null],
      ranges: [
        [0, 0],
        [0, Infinity],
      ],
    };
    const rings = (ref: number) => ({
      claim: false,
      meshRefs: [ref, null],
      ranges: [[0, Infinity], null],
    });
    expect(
      calls
        .slice(0, 6)
        .map(({ claim, stencilRef, meshRefs, ranges }) =>
          claim ? { claim, stencilRef } : { claim, meshRefs, ranges },
        ),
    ).toEqual([
      { claim: true, stencilRef: 0xff },
      lines,
      rings(0xff),
      { claim: true, stencilRef: 0xfe },
      lines,
      rings(0xfe),
    ]);
    expect(outline1.material.stencilWrite).toBe(false);
    expect(line1.material.stencilWrite).toBe(false);
    expect([outline1.visible, line1.visible]).toEqual([true, true]);
  });

  it("clips only the ring lines of an opaque mesh that draws lines too", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    const both = linesAndRingsMesh();
    texturizedScenes.add(1n, "layer-a", both, 0);
    texturizedScenes.add(2n, "layer-a", linesAndRingsMesh(), 0);
    const calls = recordRenders(renderer);

    compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [
            { tileHandle: 1n, uvOffset: [0, 0], uvScale: [2, 1] },
            { tileHandle: 2n, uvOffset: [-1, 0], uvScale: [2, 1] },
          ],
        },
      ],
      [fakeRT() as never],
    );

    // The lines draw unclipped, so a cap reaching over the tile edge from the
    // neighbour's buffer shows; the rings stay inside the tile.
    expect(
      calls
        .slice(0, 3)
        .map(({ claim, stencilRef, meshRefs, ranges }) =>
          claim ? { claim, stencilRef } : { claim, meshRefs, ranges },
        ),
    ).toEqual([
      { claim: true, stencilRef: 0xff },
      { claim: false, meshRefs: [null], ranges: [[0, 12]] },
      { claim: false, meshRefs: [0xff], ranges: [[12, Infinity]] },
    ]);
    expect([
      both.geometry.drawRange.start,
      both.geometry.drawRange.count,
    ]).toEqual([0, Infinity]);
  });

  it("draws an opaque layer without outlines unclipped", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", mesh(), 0);
    texturizedScenes.add(2n, "layer-a", mesh(), 0);
    const calls = recordRenders(renderer);

    compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [
            { tileHandle: 1n, uvOffset: [0, 0], uvScale: [2, 1] },
            { tileHandle: 2n, uvOffset: [-1, 0], uvScale: [2, 1] },
          ],
        },
      ],
      [fakeRT() as never],
    );

    expect(calls.map((c) => c.claim)).toEqual([false, false, false]);
    expect(calls.flatMap((c) => c.meshRefs)).not.toContain(0xff);
  });

  it("draws an opaque layer's outlines unclipped where the target lies inside the source's tile", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", outlineMesh(), 0);
    const calls = recordRenders(renderer);

    // The same tile, the NE quadrant of an ancestor, and the same tile again
    // through an f32 affine a hair past its edge.
    for (const [uvOffset, uvScale] of [
      [
        [0, 0],
        [1, 1],
      ],
      [
        [0.5, 0.5],
        [0.5, 0.5],
      ],
      [
        [-1e-7, 0],
        [1.0000002, 1],
      ],
    ] as [number, number][][]) {
      compositor.renderVectorScenes(
        [
          {
            layerId: "layer-a",
            sources: [{ tileHandle: 1n, uvOffset, uvScale }],
          },
        ],
        [fakeRT() as never],
      );
    }

    expect(calls.map((c) => c.stencilRef)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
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
      [fakeRT() as never],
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
      [fakeRT() as never],
    );

    // Scene render through the camera window [-1,0]×[0,1] (matches
    // ortho_camera_transform for the NW sub-tile), then the full-frame
    // resolve copy.
    expect(calls.length).toBe(2);
    expect(calls[0].camera).toEqual({ left: -1, right: 0, bottom: 0, top: 1 });
    expect(calls[1].camera).toEqual({ left: -1, right: 1, bottom: -1, top: 1 });
  });

  it("keeps the parts the display clips of a pick bake's source to its tile with the scissor, coarser first", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", outlineMesh(), 0);
    texturizedScenes.add(2n, "layer-a", linesAndRingsMesh(), 0);
    const calls = recordRenders(renderer);

    const rt = {
      texture: { needsUpdate: false },
      width: 256,
      height: 256,
      scissor: new Vector4(),
      scissorTest: false,
    };
    // Tile 2 is finer and covers the target's west half; tile 1 is a coarser
    // ancestor framing a quarter of itself.
    compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [
            { tileHandle: 2n, uvOffset: [0, 0], uvScale: [2, 1] },
            { tileHandle: 1n, uvOffset: [0.5, 0.5], uvScale: [0.5, 0.5] },
          ],
        },
      ],
      [rt as never],
      { antialias: false },
    );

    // The ancestor first and whole, then the finer tile over it: its lines
    // anywhere, as the display draws them, and its rings inside its own tile
    // only; no stencil.
    const finer = { left: -1, right: 3, bottom: -1, top: 1 };
    expect(
      calls.map(({ camera, scissor, ranges }) => ({ camera, scissor, ranges })),
    ).toEqual([
      {
        camera: { left: 0, right: 1, bottom: 0, top: 1 },
        scissor: null,
        ranges: [[0, Infinity]],
      },
      { camera: finer, scissor: null, ranges: [[0, 12]] },
      { camera: finer, scissor: [0, 0, 128, 256], ranges: [[12, Infinity]] },
    ]);
    expect(calls.flatMap((c) => c.meshRefs)).toEqual([null, null, null]);
    expect(rt.scissorTest).toBe(false);
  });

  it("draws an opaque pick source without rings once and unscissored, as the display does", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", mesh(), 0);
    const calls = recordRenders(renderer);
    const rt = {
      texture: { needsUpdate: false },
      width: 256,
      height: 256,
      scissor: new Vector4(),
      scissorTest: false,
    };

    // A line's cap drawn past the tile edge stays pickable there.
    compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [{ tileHandle: 1n, uvOffset: [0, 0], uvScale: [2, 1] }],
        },
      ],
      [rt as never],
      { antialias: false },
    );

    expect(calls.map(({ scissor, ranges }) => ({ scissor, ranges }))).toEqual([
      { scissor: null, ranges: [[0, Infinity]] },
    ]);
  });

  it("keeps a translucent pick source wholly to its tile with the scissor", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", transparentMesh(), 0);
    const calls = recordRenders(renderer);
    const rt = {
      texture: { needsUpdate: false },
      width: 256,
      height: 256,
      scissor: new Vector4(),
      scissorTest: false,
    };

    compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [{ tileHandle: 1n, uvOffset: [0, 0], uvScale: [2, 1] }],
        },
      ],
      [rt as never],
      { antialias: false },
    );

    expect(calls.map(({ scissor, ranges }) => ({ scissor, ranges }))).toEqual([
      { scissor: [0, 0, 128, 256], ranges: [[0, Infinity]] },
    ]);
  });

  it("renders pick bakes (antialias: false) straight into the slot target with the framed camera", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", transparentMesh(), 0);
    const calls = recordRenders(renderer);

    const rt = fakeRT();
    compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [
            { tileHandle: 1n, uvOffset: [0, 0.5], uvScale: [0.5, 0.5] },
          ],
        },
      ],
      [rt as never],
      { antialias: false },
    );

    // No MSAA intermediate and no resolve copy: the MSAA resolve would
    // average id-encoded colors along feature edges into ids that don't
    // exist. One direct render, camera-windowed like the pre-MSAA path, and
    // unclipped even for a transparent layer: the slot target has no stencil
    // buffer.
    expect(calls.length).toBe(1);
    expect(calls[0].target).toBe(rt);
    expect(calls[0].stencilRef).toBeNull();
    expect(calls[0].camera).toEqual({ left: -1, right: 0, bottom: 0, top: 1 });
    expect(renderer.clear).toHaveBeenCalledTimes(1);
  });

  it("clears a baked target but does not render once its source scene was removed", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    const m = mesh();
    texturizedScenes.add(1n, "layer-a", m, 0);

    const slots = [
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
    const rt = fakeRT();
    compositor.renderVectorScenes(slots, [rt as never]);
    expect(renderer.render).toHaveBeenCalledTimes(2);
    expect(renderer.clear).toHaveBeenCalledTimes(1);

    // The scene went away: the stale bake is wiped (one more clear, straight
    // on the slot target — the MSAA intermediate is not touched) and nothing
    // renders.
    texturizedScenes.removeMesh(1n, "layer-a", m);
    compositor.renderVectorScenes(slots, [rt as never]);
    expect(renderer.render).toHaveBeenCalledTimes(2);
    expect(renderer.clear).toHaveBeenCalledTimes(2);
  });

  it("skips a never-touched render target that has no slot (no GPU allocation)", () => {
    const { compositor, renderer } = setup();

    const rt = fakeRT();
    compositor.renderVectorScenes([], [rt as never]);

    // Render-targeting the RT would create its GL framebuffer; an empty slot
    // whose target was never baked must not pay that cost.
    expect(renderer.setRenderTarget).not.toHaveBeenCalledWith(rt);
    expect(renderer.render).not.toHaveBeenCalled();
    expect(renderer.clear).not.toHaveBeenCalled();
  });

  it("clears a previously-baked render target whose slot went away", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", mesh(), 0);

    const rt = fakeRT();
    compositor.renderVectorScenes(
      [
        {
          layerId: "layer-a",
          sources: [{ tileHandle: 1n, uvOffset: [0, 0], uvScale: [1, 1] }],
        },
      ],
      [rt as never],
    );
    expect(renderer.render).toHaveBeenCalledTimes(2);
    expect(renderer.clear).toHaveBeenCalledTimes(1);

    // The slot disappeared: the stale bake must be wiped so the atlas doesn't
    // composite outdated content (one more clear; no MSAA involvement).
    compositor.renderVectorScenes([], [rt as never]);
    expect(renderer.render).toHaveBeenCalledTimes(2);
    expect(renderer.clear).toHaveBeenCalledTimes(2);
  });

  it("draws the bake at the line scale it is given", () => {
    const { compositor, renderer, texturizedScenes } = setup();
    texturizedScenes.add(1n, "layer-a", mesh(), 0);
    const scales: number[] = [];
    renderer.render.mockImplementation(() => {
      scales.push(DRAPE_TEXELS_PER_PIXEL_UNIFORM.value);
    });

    const slots = [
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
    compositor.renderVectorScenes(slots, [fakeRT() as never], {
      lineTexelsPerPixel: 0.25,
    });
    compositor.renderVectorScenes(slots, [fakeRT() as never]);

    // The scene and the MSAA resolve quad of each bake.
    expect(scales).toEqual([0.25, 0.25, 1, 1]);
  });

  it("leaves a never-touched target alone while its source scene hasn't reached the cache", () => {
    const { compositor, renderer } = setup();

    // The layer stays transparent during the transition window (a coarser
    // ancestor backs the gap via the Rust scene-ready walk-up). A target that
    // was never baked holds nothing stale, so it isn't even render-targeted —
    // that would allocate its GL storage.
    const rt = fakeRT();
    compositor.renderVectorScenes(
      [
        {
          layerId: "pending",
          sources: [{ tileHandle: 99n, uvOffset: [0, 0], uvScale: [1, 1] }],
        },
      ],
      [rt as never],
    );

    expect(renderer.render).not.toHaveBeenCalled();
    expect(renderer.clear).not.toHaveBeenCalled();
    expect(renderer.setRenderTarget).not.toHaveBeenCalledWith(rt);
  });
});

describe("TileTextureCompositor.setLineZoom", () => {
  it("keeps the zoom quantized, and the last one while the view has none", () => {
    const { compositor } = setup();
    expect(compositor.lineZoom).toBeUndefined();

    compositor.setLineZoom(12.3);
    expect(compositor.lineZoom).toBe(12.5);
    compositor.setLineZoom(undefined);
    expect(compositor.lineZoom).toBe(12.5);
    compositor.setLineZoom(11.9);
    expect(compositor.lineZoom).toBe(12);
  });

  it("starts each frame's line re-bake turns", () => {
    const { compositor } = setup();
    compositor.setLineZoom(12);
    expect(compositor.lineRebakes.take(1n, 1)).toBe(false);
    expect(compositor.lineRebakes.waiting).toBe(true);
    compositor.setLineZoom(12);
    expect(compositor.lineRebakes.take(1n, 1)).toBe(true);
    expect(compositor.lineRebakes.waiting).toBe(false);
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
