import {
  DEPTH_MODES,
  createShaderTarget,
  drawMeshShaderCase,
  meshShaderDraws,
  type DepthModeName,
} from "@navaramap/three-testing/shaders";
import {
  DataTexture,
  Mesh,
  WebGLCubeRenderTarget,
  type WebGLRenderer,
} from "three";
import { afterAll, describe, expect, it } from "vitest";

import { defineMeshShaderCases } from "../../core";
import type { TileShaderFeatures } from "../../material/macro/tileShader";
import { IDENTITY_TERRAIN_EXAGGERATION } from "../../terrain/exaggeration";
import { tileTextureSlots } from "../../textures";
import type { CompositeOutputs } from "../../tileTexture";
import { DEFAULT_WAVE_CONDITIONS, WaterState } from "../../water/waterState";

import {
  createTileGeometry,
  createTileMaterial,
  type TileMaterial,
} from "./tileMaterial";

import { TileMesh } from ".";

// Every program a terrain tile can draw with compiles, links and draws on a
// WebGL2 driver: built without a view by createTileMaterial, which TileMesh
// builds its material with, given what the view gives it in the globe scene
// (each G-buffer layout, the view's `lit` on and off) and drawn once in each
// depth mode.
//
// Faults planted by hand (2026-12-22), each on SwiftShader, an undeclared
// identifier fails only the draws that compile it: in the hillshade block of
// generateTileNormalFragmentMaps, the 288 hillshade draws; in its wave index
// for a water layer, the 288 draws with one; in its wave index for the
// watermask alone, the 144 draws with a watermask and no water layer; in the
// settings row's branch of generateTileMapFragment, all 612 draws; under
// USE_VERTEX_NORMAL, the 288 draws with vertex normals; in the envmap_fragment
// replacement, the 288 Lambert draws with the sky's env map. A key added to
// TileShaderFeatures fails to type-check below until it is listed.
//
// A tile with vertex normals and one without never share a program: three
// keys a program by the geometry's `normal` attribute (`vertexNormals`).

/** What decides a tile's program: the material's class and its inputs. */
type TileShaderConfig = {
  /** Lambert shading (`TileMesh.shouldUseNormal`); basic otherwise. */
  useNormal: boolean;
  hasNormalAttribute: boolean;
  features: TileShaderFeatures;
  /**
   * The sky's environment map, which a tile created once the view has one
   * reflects (`USE_ENVMAP`).
   */
  envMap: boolean;
};

/**
 * Every key of {@link TileShaderFeatures}: a key the type gains fails to
 * compile here until it is listed, and so gets its cases.
 */
const FEATURE_KEYS = [
  "hasHillshade",
  "hasWater",
  "hasWatermask",
] as const satisfies readonly (keyof TileShaderFeatures)[];
type Unlisted = Exclude<
  keyof TileShaderFeatures,
  (typeof FEATURE_KEYS)[number]
>;
const everyFeatureListed: [Unlisted] extends [never] ? true : Unlisted = true;
void everyFeatureListed;

/** Each combination of the features, from none to all of them. */
const FEATURE_SETS: TileShaderFeatures[] = Array.from(
  { length: 2 ** FEATURE_KEYS.length },
  (_, bits) =>
    Object.fromEntries(
      FEATURE_KEYS.map((key, i) => [key, (bits & (1 << i)) !== 0]),
    ) as TileShaderFeatures,
);

function caseName(config: TileShaderConfig): string {
  const on = FEATURE_KEYS.filter((key) => config.features[key]);
  return [
    config.useNormal ? "lambert" : "basic",
    on.length ? on.join(" + ") : "no feature",
    config.hasNormalAttribute ? "vertex normals" : null,
    config.envMap ? "sky env map" : null,
  ]
    .filter(Boolean)
    .join(", ");
}

const OFF = FEATURE_SETS[0];

/**
 * The tile programs a view can draw, before the sky's env map. A basic
 * material compiles no feature (`shouldUseNormal` picks Lambert for a normal
 * attribute or a hillshade, and the features only reach Lambert's shader).
 */
const PROGRAMS: Omit<TileShaderConfig, "envMap">[] = [
  {
    useNormal: false,
    hasNormalAttribute: false,
    features: OFF,
  },
  ...FEATURE_SETS.flatMap((features) =>
    [false, true].map((hasNormalAttribute) => ({
      useNormal: true,
      hasNormalAttribute,
      features,
    })),
  ),
];

/** Each program, with the sky's env map and without. */
const CONFIGS: TileShaderConfig[] = PROGRAMS.flatMap((program) =>
  [false, true].map((envMap) => ({ ...program, envMap })),
);

/** One texel standing in for each of the tile's composite atlases. */
function outputsStandIn(): CompositeOutputs {
  const texel = () => {
    const texture = new DataTexture(new Uint8Array(4), 1, 1);
    texture.needsUpdate = true;
    return texture;
  };
  return {
    color: texel(),
    attr: texel(),
    normal: texel(),
    settings: null,
    waves: [],
  };
}

/** A tile of two triangles. */
function tileGeometry(hasNormalAttribute: boolean) {
  return createTileGeometry({
    position: new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]),
    uv: new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
    normals: hasNormalAttribute
      ? new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1])
      : null,
    heights: null,
    indices: new Uint32Array([0, 1, 2, 2, 1, 3]),
  });
}

// What SkyEnvMapPass gives a tile: its cube render target's texture.
const skyEnvMap = new WebGLCubeRenderTarget(1).texture;

// Its wave texture never arrives: the water samples the flat one it holds
// until then, as a view's first frames do, in every draw.
const water = new WaterState(1, () => new Promise<Uint8Array>(() => {}));

/**
 * A tile's material with `config`, sized as the view sizes it for
 * `renderer`.
 */
function tileMaterial(
  renderer: WebGLRenderer,
  config: TileShaderConfig,
): TileMaterial {
  return createTileMaterial({
    useNormal: config.useNormal,
    color: 0xffffff,
    maxTextures: tileTextureSlots(renderer.capabilities.maxTextures),
    envMap: config.envMap ? skyEnvMap : null,
    water,
    terrainExaggeration: { value: IDENTITY_TERRAIN_EXAGGERATION },
    outputs: outputsStandIn(),
    fillQuadrants: 0,
    waterMaskWaves: () => water.createWaves(DEFAULT_WAVE_CONDITIONS).waves,
    state: () => ({
      hasNormalAttribute: config.hasNormalAttribute,
      features: config.features,
    }),
  });
}

function tileShaderCases(renderer: WebGLRenderer) {
  return defineMeshShaderCases<TileShaderConfig>({
    desc: TileMesh,
    build: (config) =>
      new Mesh(
        tileGeometry(config.hasNormalAttribute),
        tileMaterial(renderer, config),
      ),
    cases: CONFIGS.map((config) => ({
      name: caseName(config),
      config,
      passKeys: ["globe"],
    })),
  });
}

describe.each(Object.keys(DEPTH_MODES) as DepthModeName[])(
  "%s depth",
  (mode) => {
    // Created while collecting, so a mode the context cannot draw skips.
    const target = createShaderTarget(mode);
    afterAll(() => target?.dispose());
    const cases = target && tileShaderCases(target.renderer);

    it.skipIf(!cases).each(cases ? meshShaderDraws(cases) : [])(
      "$name",
      async (draw) => {
        if (!target || !cases) return;
        expect(await drawMeshShaderCase(target, cases, draw)).toEqual([]);
      },
    );
  },
);
