import BranchFreeTernary from "@shaders/glsl/chunks/branchFreeTernary.glsl?raw";
import SpecularParsFragment from "@shaders/glsl/chunks/spucular_pars_fragment.glsl";
import WaterParsFragment from "@shaders/glsl/chunks/water_pars_fragment.glsl";
import {
  AddOperation,
  BufferAttribute,
  BufferGeometry,
  Color,
  MeshBasicMaterial,
  MeshLambertMaterial,
  ShaderChunk,
  Vector4,
  type ColorRepresentation,
  type Texture,
} from "three";

import {
  GBUFFER_EFFECT_WRITE_BUILTIN,
  GBUFFER_NORMAL_WRITE_BASIC,
  generateTileCommonInjection,
  generateTileMapFragment,
  generateTileNormalBufferReplacement,
  generateTileNormalFragmentMaps,
  generateTileOutgoingLight,
  TILE_EMISSIVE_EFFECT_BUFFER_REPLACEMENT,
  generateTileWaterDefines,
  TILE_PICK_FRAGMENT_OVERRIDE,
  TILE_VERTEX_INJECTIONS,
} from "../../material";
import type { TileShaderFeatures } from "../../material/macro/tileShader";
import type { TerrainExaggeration } from "../../terrain/exaggeration";
import { atlasUniforms, type CompositeOutputs } from "../../tileTexture";
import { MAX_VECTOR_WAVES } from "../../tileTexture/layerSettings";
import { createReplacer } from "../../utils";
import type { WaterState, WaterWaves } from "../../water/waterState";

import { injectTerrainExaggeration } from "./terrainExaggeration";

export type TileMaterial = MeshBasicMaterial | MeshLambertMaterial;

/**
 * What a tile's program is compiled from, besides the material's class:
 * read again at each compile, as a tile's layers and geometry
 * change, and the whole of its program cache key.
 */
export type TileShaderState = {
  /** The geometry has a `normal` attribute (`USE_VERTEX_NORMAL`). */
  hasNormalAttribute: boolean;
  features: TileShaderFeatures;
};

export type TileMaterialOptions = {
  /**
   * Lambert shading with normals, water and hillshade; otherwise unlit
   * (`MeshBasicMaterial`), where `state.features` change nothing.
   */
  useNormal: boolean;
  color: ColorRepresentation;
  /** Texture slots of the tile: the length of its per-slot arrays. */
  maxTextures: number;
  envMap: Texture | null;
  /** Read only when the program has a water surface. */
  water: WaterState;
  terrainExaggeration: { value: TerrainExaggeration };
  /** The composite outputs the tile draws with. */
  outputs: CompositeOutputs;
  /** `Mesh::fill_quadrants` of the tile. */
  fillQuadrants: number;
  /** The waves of the watermask's water. */
  waterMaskWaves: () => WaterWaves;
  state: () => TileShaderState;
};

/**
 * The material a terrain tile draws with: three's basic or Lambert material
 * whose shader samples the tile's composite outputs, displaces its vertices by
 * the terrain exaggeration, and writes the tile's normal, effect and pick
 * outputs.
 */
export function createTileMaterial(options: TileMaterialOptions): TileMaterial {
  const { useNormal, maxTextures, state, water, terrainExaggeration } = options;
  const m = useNormal
    ? new MeshLambertMaterial({
        stencilWrite: false,
        color: options.color,
      })
    : new MeshBasicMaterial({
        stencilWrite: false,
        color: options.color,
      });

  m.userData.uPickable = {
    value: 0,
  };

  m.userData.fillQuadrants = { value: options.fillQuadrants };

  m.userData.defines = {
    USE_UV: 1,
    USE_SELECTIVE_EFFECT: 1,
  };

  m.envMap = options.envMap;
  m.combine = AddOperation;

  // In `userData`, where the devtools count the textures a material samples.
  const atlas = atlasUniforms(options.outputs);
  Object.assign(m.userData, atlas);
  const waterWaves = waterWavesUniform(options.waterMaskWaves, options.outputs);
  ensureTileSlotUniforms(m, maxTextures);

  m.customProgramCacheKey = () => `TILE${JSON.stringify(state())}`;

  // three calls onBeforeCompile only for a program `m` has not used yet, and
  // draws any other with the uniforms of the last call. So once a program of
  // `m` reads the water uniforms, every later call attaches them.
  let attachesWater = false;

  m.onBeforeCompile = (shader) => {
    const { hasNormalAttribute, features } = state();
    shader.defines ??= {};
    Object.assign(shader.defines, m.userData.defines, {
      USE_VERTEX_NORMAL: hasNormalAttribute ? 1 : 0,
    });
    shader.uniforms.reflectivity = { value: 0 };

    shader.uniforms.uPickable = m.userData.uPickable;
    Object.assign(shader.uniforms, atlas);
    shader.uniforms.uWaterMaskColor = m.userData.waterMaskColor;
    shader.uniforms.uWaterMaskExaggeration = m.userData.waterMaskExaggeration;
    // Satisfy MRT-injected single uniform declarations (tile reads the
    // winning layer's settings instead).
    shader.uniforms.uEffectIdsMask = { value: 0 };
    shader.uniforms.uEmissiveIntensity = { value: 0 };
    const hasWaterSurface = features.hasWater || features.hasWatermask;
    attachesWater ||= useNormal && hasWaterSurface;
    if (attachesWater) {
      Object.assign(shader.uniforms, water.uniforms, {
        nvrWaterWaves: waterWaves,
      });
    }
    shader.uniforms.uHillshadeExaggeration = m.userData.hillshadeExaggeration;
    shader.uniforms.uIor = { value: 1.33333 };
    shader.uniforms.uFillQuadrants = m.userData.fillQuadrants;
    shader.uniforms.uTerrainExaggeration = terrainExaggeration;

    shader.vertexShader = injectTerrainExaggeration(
      createReplacer(shader.vertexShader),
      true,
    )
      .replace(
        "#include <common>",
        `${TILE_VERTEX_INJECTIONS.afterCommon}
#include <common>`,
      )
      .replace(
        "#include <uv_vertex>",
        `#include <uv_vertex>
        ${TILE_VERTEX_INJECTIONS.afterUvVertex}`,
      )
      .replace(
        "#include <envmap_vertex>",
        `#include <envmap_vertex>
        ${TILE_VERTEX_INJECTIONS.afterEnvmapVertex}`,
      ).source;

    shader.fragmentShader = createReplacer(shader.fragmentShader)
      .replace(
        "#include <common>",
        `
${generateTileCommonInjection()}

#include <common>
`,
      )
      .replaceWithCondition(
        "#include <lights_lambert_pars_fragment>",
        `
      #include <lights_lambert_pars_fragment>

      ${hasWaterSurface ? `${generateTileWaterDefines(features.hasWater)}\n${WaterParsFragment}` : ""}
      ${SpecularParsFragment}
      ${BranchFreeTernary}
      `,
        useNormal,
      )
      .replace("#include <map_fragment>", generateTileMapFragment())
      .replaceWithCondition(
        "#include <normal_fragment_maps>",
        generateTileNormalFragmentMaps(features),
        useNormal,
      )
      .replaceWithCondition(
        "vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;",
        `
        vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;
        ${generateTileOutgoingLight(features)}
      `,
        useNormal,
      )
      .replaceWithCondition(
        "#include <envmap_fragment>",
        createReplacer(ShaderChunk.envmap_fragment).replace(
          "outgoingLight += envColor.xyz * specularStrength * reflectivity;",
          "outgoingLight += nvr_branchFreeTernary(useSpecular || tileWater, vec3(0.0), envColor.xyz * specularStrength * tileReflectivity);",
        ).source,
        useNormal,
      )
      // Pick override is the LAST write of the fragment shader (after
      // tonemapping/colorspace/fog/dithering), so the encoded batchId
      // reaches the pick buffer bit-for-bit. See TILE_PICK_FRAGMENT_OVERRIDE.
      .replace(
        "#include <dithering_fragment>",
        `#include <dithering_fragment>
        ${TILE_PICK_FRAGMENT_OVERRIDE}`,
      )
      .replaceWithCondition(
        GBUFFER_NORMAL_WRITE_BASIC,
        generateTileNormalBufferReplacement(features),
        useNormal,
      )
      .replace(
        GBUFFER_EFFECT_WRITE_BUILTIN,
        TILE_EMISSIVE_EFFECT_BUFFER_REPLACEMENT,
      ).source;
  };

  return m;
}

/**
 * The waves a tile's water shader reads: the watermask's, then the vector
 * layers' in the order their settings index. Each upload reads the current
 * ones into one array, whose entries past the last are the watermask's, as
 * three uploads every entry the program declares.
 */
function waterWavesUniform(
  waterMaskWaves: () => WaterWaves,
  outputs: CompositeOutputs,
): { readonly value: WaterWaves[] } {
  const value = new Array<WaterWaves>(MAX_VECTOR_WAVES + 1);
  return {
    get value() {
      const maskWaves = waterMaskWaves();
      value[0] = maskWaves;
      for (let i = 0; i < MAX_VECTOR_WAVES; i++) {
        value[i + 1] = outputs.waves[i] ?? maskWaves;
      }
      return value;
    },
  };
}

/**
 * Gives `m` each per-slot value the composite reads, at its default, where it
 * has none yet.
 */
export function ensureTileSlotUniforms(
  m: TileMaterial,
  maxTextures: number,
): void {
  if (!m.userData.shows) {
    m.userData.shows = {
      value: [...new Array(maxTextures)].fill(0),
    };
  }
  if (!m.userData.colors) {
    m.userData.colors = {
      value: [...new Array(maxTextures)].map(() => new Color()),
    };
  }
  if (!m.userData.opacities) {
    m.userData.opacities = {
      value: [...new Array(maxTextures)].fill(1),
    };
  }
  if (!m.userData.waterMaskColor) {
    m.userData.waterMaskColor = { value: new Vector4() };
  }
  if (!m.userData.waterMaskExaggeration) {
    m.userData.waterMaskExaggeration = { value: 1 };
  }

  // Elevation Heatmap uniforms
  if (!m.userData.isElevationHeatmaps) {
    m.userData.isElevationHeatmaps = {
      value: [...new Array(maxTextures)].fill(false),
    };
  }
  // Elevation Heatmap shader-side resampling (true = bilinear, false = nearest)
  if (!m.userData.elevationHeatmapUsesBilinear) {
    m.userData.elevationHeatmapUsesBilinear = {
      value: [...new Array(maxTextures)].fill(true),
    };
  }
  // Per-slot layer IDs for colorMap atlas row lookup at composite time
  if (!m.userData.elevationHeatmapLayerIds) {
    m.userData.elevationHeatmapLayerIds = {
      value: [...new Array(maxTextures)].fill(undefined),
    };
  }
  // Per-layer elevation min/max heights for normalization
  if (!m.userData.elevationMinHeights) {
    m.userData.elevationMinHeights = {
      value: [...new Array(maxTextures)].fill(0),
    };
  }
  if (!m.userData.elevationMaxHeights) {
    m.userData.elevationMaxHeights = {
      value: [...new Array(maxTextures)].fill(1),
    };
  }
  // Per-layer logarithmic scaling (0 = off, >0 = on with boundary value)
  if (!m.userData.elevationLogBoundaries) {
    m.userData.elevationLogBoundaries = {
      value: [...new Array(maxTextures)].fill(0),
    };
  }
  // Per-layer DEM decoder parameters
  if (!m.userData.elevationRGBScalersAndBoundaries) {
    m.userData.elevationRGBScalersAndBoundaries = {
      value: Array.from({ length: maxTextures }, () => new Vector4(0, 0, 0, 0)),
    };
  }
  if (!m.userData.elevationDecoderOffsets) {
    m.userData.elevationDecoderOffsets = {
      value: Array.from({ length: maxTextures }, () => new Vector4(0, 0, 1, 0)),
    };
  }

  // Hillshade uniforms
  if (!m.userData.isHillshades) {
    m.userData.isHillshades = {
      value: [...new Array(maxTextures)].fill(false),
    };
  }
  if (!m.userData.hillshadeOffset) {
    m.userData.hillshadeOffset = {
      value: 0.0,
    };
  }
  if (!m.userData.hillshadeExaggeration) {
    m.userData.hillshadeExaggeration = {
      value: 1.0,
    };
  }
  if (!m.userData.metersPerTexel) {
    m.userData.metersPerTexel = {
      value: [...new Array(maxTextures)].fill(1.0),
    };
  }
}

/** The geometry of a tile without a skirt, from copies of its arrays. */
export function createTileGeometry(arrays: {
  position: Float32Array;
  uv: Float32Array | null;
  normals: Float32Array | null;
  /** Absent for a flat tile, whose vertices all sit at height 0. */
  heights: Float32Array | null;
  indices: Uint32Array;
}): BufferGeometry {
  const { position, uv, normals, heights, indices } = arrays;
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(position.slice(), 3));
  if (uv) {
    geometry.setAttribute("uv", new BufferAttribute(uv.slice(), 2));
  }
  if (normals) {
    geometry.setAttribute("normal", new BufferAttribute(normals.slice(), 3));
  }
  geometry.setAttribute(
    "terrainHeight",
    new BufferAttribute(
      heights ? heights.slice() : new Float32Array(position.length / 3),
      1,
    ),
  );
  geometry.setIndex(new BufferAttribute(indices.slice(), 1));
  return geometry;
}
