import {
  BoxGeometry,
  DataTexture,
  DirectionalLight,
  FloatType,
  HalfFloatType,
  Matrix4,
  type Material,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  RGBAFormat,
  Scene,
  WebGLRenderer,
  WebGLRenderTarget,
  type WebGLRendererParameters,
} from "three";
import { afterAll, describe, expect, it } from "vitest";

import { bakeImpostor } from "./mesh/impostor";
import { terrainDepthMaterial } from "./mesh/tile/terrainExaggeration";
import { createTileGeometry } from "./mesh/tile/tileMaterial";
import { NormalCopyPass } from "./passes/NormalCopyPass";
import { PickHelper } from "./pick/pickHelper";
import { TerrainPicker } from "./pick/pickTerrain";
import { TexturizedSceneByTileCoordinates } from "./scene";
import { IDENTITY_TERRAIN_EXAGGERATION } from "./terrain/exaggeration";
import { COMPOSITE_SHADER_CASES } from "./tileTexture/compositeShaderCases";
import type { SlotPlan } from "./tileTexture/SlotPlanner";
import { TileTextureCompositor } from "./tileTexture/TileTextureCompositor";
import type { CompositeFeatures } from "./tileTexture/types";
import {
  createWebGL2Context,
  supportsReversedDepthBuffer,
} from "./utils/depthBuffer";
import { HillshadeNormalMapGenerator } from "./utils/hillshadeNormalMapGenerator";

// The ShaderMaterials Navara builds for its own work, outside any enhancer
// or descriptor, compile and link on a WebGL2 driver in each variant they
// select: drawn once through the class that owns them, in each depth mode.
// The materials of descriptors (rain, snow, sky box, SSR, …) are not here:
// they compile when their descriptor draws, with an engine. RenderTargetCopyPass
// and AllDepthCopyPass draw in passes/*.browser.test.ts.
//
// Not here: PolygonOutlineMesh, built from a NavaraPolygonMesh the engine's
// WASM returns; it draws in the descriptor sweep, with an engine.
//
// Faults planted by hand (2026-12-15), each caught on SwiftShader and on an
// Apple M2 Pro (ANGLE Metal), an undeclared identifier fails only the cases
// that compile it: in NormalCopyPass's UNPACK_NORMAL branch, its unpacking
// case; in the impostor bake's HAS_COLOR branch, the two cases with vertex
// colors; in the hillshade composite, the 4 hillshade cases; in the globe
// depth scene, its case. The bake's `vUv = uv` taken out of its HAS_UV
// guard fails only the case without texture coordinates.
// An undeclared identifier in the terrain shadow depth material's vertex
// shader (terrainExaggeration.ts, 2026-12-18) fails only its case.

/**
 * The compositor's materials, private to it: a composite is built per tile
 * from the layers it holds, and the test builds one per case the same way.
 */
type CompositorInternals = {
  getOrCreateMaterial(
    plan: SlotPlan,
    features: CompositeFeatures,
    withNormal: boolean,
  ): { material: Material };
  msaaResolveMaterial: Material;
};

/** Draws `material` on a fullscreen quad into a scratch target. */
function drawQuad(renderer: WebGLRenderer, material: Material): void {
  const target = new WebGLRenderTarget(16, 16);
  const quad = new Mesh(new PlaneGeometry(2, 2), material);
  quad.frustumCulled = false;
  renderer.setRenderTarget(target);
  renderer.render(new Scene().add(quad), new PerspectiveCamera());
  renderer.setRenderTarget(null);
  quad.geometry.dispose();
  target.dispose();
}

/** A globe depth copy as the pass writes it: R32F when reversed, RGBA8 otherwise. */
function depthCopy(mode: keyof typeof DEPTH_MODES): DataTexture {
  const reversed = mode === "reversed";
  const depth = new DataTexture(
    reversed ? new Float32Array(16 * 16 * 4) : new Uint8Array(16 * 16 * 4),
    16,
    16,
    RGBAFormat,
    reversed ? FloatType : undefined,
  );
  depth.needsUpdate = true;
  return depth;
}

const DEPTH_MODES = {
  reversed: { reversedDepthBuffer: true },
  logarithmic: { logarithmicDepthBuffer: true },
  standard: {},
} satisfies Record<string, WebGLRendererParameters>;

/** A renderer in `mode` collecting shader logs, or null when the context cannot draw it. */
function createRenderer(
  mode: WebGLRendererParameters,
): { renderer: WebGLRenderer; errors: string[]; links: () => number } | null {
  const canvas = document.createElement("canvas");
  const context = createWebGL2Context(canvas, {
    antialias: false,
    stencil: true,
  });
  if (!context) return null;
  if (mode.reversedDepthBuffer && !supportsReversedDepthBuffer(context)) {
    return null;
  }
  // Counted at the context: three's own program list shrinks again when a
  // case disposes what it drew.
  let links = 0;
  const linkProgram = context.linkProgram.bind(context);
  context.linkProgram = (program) => {
    links++;
    linkProgram(program);
  };
  const renderer = new WebGLRenderer({ ...mode, canvas, context });
  renderer.setSize(16, 16, false);
  const errors: string[] = [];
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl, program, vs, fs) => {
    errors.push(
      [
        gl.getProgramInfoLog(program),
        gl.getShaderInfoLog(vs),
        gl.getShaderInfoLog(fs),
      ]
        .filter(Boolean)
        .join("\n")
        .trim(),
    );
  };
  return { renderer, errors, links: () => links };
}

type Case = {
  name: string;
  draw: (renderer: WebGLRenderer, mode: keyof typeof DEPTH_MODES) => void;
};

const CASES: Case[] = [
  ...[false, true].map((unpack): Case => ({
    name: `NormalCopyPass${unpack ? ", unpacking the normal" : ""}`,
    draw: (renderer) => {
      const source = new WebGLRenderTarget(16, 16, { type: HalfFloatType });
      const pass = new NormalCopyPass();
      pass.unpackNormal = unpack;
      pass.setNormalTexture(source.texture);
      pass.setSize(16, 16);
      pass.render(renderer, null, null);
      pass.dispose();
      source.dispose();
    },
  })),
  {
    name: "TerrainPicker",
    draw: (renderer, mode) => {
      const depth = depthCopy(mode);
      const camera = new PerspectiveCamera();
      new TerrainPicker(mode).pick(8, 8, renderer, depth, camera);
      depth.dispose();
    },
  },
  {
    name: "PickHelper globe depth",
    draw: (renderer, mode) => {
      // Built as the view builds it; the scene is drawn before each pick.
      const depth = depthCopy(mode);
      const camera = new PerspectiveCamera();
      const helper = new PickHelper(
        document.createElement("div"),
        renderer,
        camera,
        new Map(),
        () => {},
        () => {},
        () => false,
        () => false,
        { value: depth },
        new Scene(),
      );
      const target = new WebGLRenderTarget(16, 16, {
        depthBuffer: true,
        stencilBuffer: true,
      });
      renderer.setRenderTarget(target);
      renderer.render(
        (helper as unknown as { globeDepthScene: Scene }).globeDepthScene,
        camera,
      );
      renderer.setRenderTarget(null);
      helper.dispose();
      target.dispose();
      depth.dispose();
    },
  },
  {
    name: "terrain shadow depth",
    draw: (renderer) => {
      // A tile casting a shadow, as the view draws it in a shadow map:
      // three draws it with its customDepthMaterial.
      renderer.shadowMap.enabled = true;
      const light = new DirectionalLight();
      light.castShadow = true;
      light.shadow.mapSize.set(16, 16);
      const tile = new Mesh(
        createTileGeometry({
          position: new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0]),
          uv: new Float32Array([0, 0, 1, 0, 0, 1]),
          normals: null,
          heights: new Float32Array([0, 10, 20]),
          indices: new Uint32Array([0, 1, 2]),
        }),
        new MeshBasicMaterial(),
      );
      tile.castShadow = true;
      tile.frustumCulled = false;
      tile.customDepthMaterial = terrainDepthMaterial({
        value: IDENTITY_TERRAIN_EXAGGERATION,
      });
      const scene = new Scene().add(light, light.target, tile);
      renderer.render(scene, new PerspectiveCamera());
      renderer.shadowMap.enabled = false;
      light.shadow.dispose();
      tile.geometry.dispose();
      tile.material.dispose();
      tile.customDepthMaterial.dispose();
    },
  },
  {
    name: "HillshadeNormalMapGenerator",
    draw: (renderer) => {
      const dem = new DataTexture(new Uint8Array(16 * 16 * 4), 16, 16);
      dem.needsUpdate = true;
      const target = new WebGLRenderTarget(16, 16);
      const generator = new HillshadeNormalMapGenerator(renderer);
      generator.renderToTarget(target, dem, 30, {
        rgbScaler: [6553.6, 25.6, 0.1],
        boundary: 0,
        minOffset: -10000,
        maxOffset: 10000,
        epsilon: 0,
        offset: -10000,
      });
      generator.dispose();
      target.dispose();
      dem.dispose();
    },
  },
  // Each HAS_* define of the bake material on its own and together.
  ...(
    [
      ["", { uv: true }],
      ["without texture coordinates", {}],
      ["with a map", { uv: true, map: true }],
      ["with vertex colors", { uv: true, colors: true }],
      ["with a map and vertex colors", { uv: true, map: true, colors: true }],
    ] as const
  ).map(
    ([variant, { uv, map, colors }]: readonly [
      string,
      { uv?: boolean; map?: boolean; colors?: boolean },
    ]): Case => ({
      name: `bakeImpostor ${variant}`.trim(),
      draw: (renderer) => {
        const geometry = new BoxGeometry();
        if (!uv) geometry.deleteAttribute("uv");
        const material = new MeshStandardMaterial();
        if (map) {
          material.map = new DataTexture(new Uint8Array(4), 1, 1);
          material.map.needsUpdate = true;
        }
        if (colors) {
          material.vertexColors = true;
          const count = geometry.attributes.position.count;
          geometry.setAttribute(
            "color",
            geometry.attributes.position
              .clone()
              .copyArray(new Float32Array(count * 3).fill(1)),
          );
        }
        bakeImpostor(renderer, [
          { geometry, material, matrix: new Matrix4() },
        ]).dispose();
        material.map?.dispose();
        material.dispose();
        geometry.dispose();
      },
    }),
  ),
  // The tile composite: one program per slot layout, feature set and normal
  // output, built as the compositor builds it for a tile.
  ...COMPOSITE_SHADER_CASES.flatMap(({ name, args }) =>
    [false, true].map((withNormal): Case => ({
      name: `TileTextureCompositor composite, ${name}${withNormal ? ", with normals" : ""}`,
      draw: (renderer) => {
        const [rasterCount, vectorCount, boundary, features] = args;
        const compositor = new TileTextureCompositor({
          renderer,
          texturizedSceneByTileCoordinates:
            new TexturizedSceneByTileCoordinates(renderer),
          mercatorY: (lat) => lat,
        });
        const { material } = (
          compositor as unknown as CompositorInternals
        ).getOrCreateMaterial(
          { rasterCount, vectorCount, boundary, slots: [] },
          features,
          withNormal,
        );
        drawQuad(renderer, material);
        compositor.dispose();
      },
    })),
  ),
  {
    name: "TileTextureCompositor MSAA resolve",
    draw: (renderer) => {
      const compositor = new TileTextureCompositor({
        renderer,
        texturizedSceneByTileCoordinates: new TexturizedSceneByTileCoordinates(
          renderer,
        ),
        mercatorY: (lat) => lat,
      });
      drawQuad(
        renderer,
        (compositor as unknown as CompositorInternals).msaaResolveMaterial,
      );
      compositor.dispose();
    },
  },
];

describe.each(Object.entries(DEPTH_MODES))("%s depth", (modeName, mode) => {
  const target = createRenderer(mode);
  afterAll(() => target?.renderer.dispose());

  it.skipIf(!target).each(CASES)("$name compiles", ({ draw }) => {
    if (!target) return;
    const { renderer, errors, links } = target;
    errors.length = 0;
    const before = links();
    draw(renderer, modeName as keyof typeof DEPTH_MODES);
    expect(errors.join("\n")).toBe("");
    // A case that linked nothing compiled nothing: each links a program it
    // had not drawn before.
    expect(links()).toBeGreaterThan(before);
  });
});
