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
  Vector2,
  Vector4,
  type ColorRepresentation,
  type Texture,
} from "three";

import {
  GBUFFER_EFFECT_WRITE_BUILTIN,
  GBUFFER_NORMAL_WRITE_BASIC,
  GBUFFER_PHONG_ROUGHNESS,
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
import type { atlasUniforms } from "../../tileTexture";
import { createReplacer } from "../../utils";
import type { WaterState, WaterWaves } from "../../water/waterState";

import { injectTerrainExaggeration } from "./terrainExaggeration";

export type TileMaterial = MeshBasicMaterial | MeshLambertMaterial;

/**
 * What a tile's program is compiled from, besides the material's class and
 * its slot count: read again at each compile, as a tile's layers and geometry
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
  /** Texture slots of the tile: the length of its per-slot uniform arrays. */
  maxTextures: number;
  /** Slots, at the end, that hold vector layers baked into textures. */
  numTexturizedVector: number;
  envMap: Texture | null;
  /** Read only when the program has a water surface. */
  water: WaterState;
  terrainExaggeration: { value: TerrainExaggeration };
  atlas: ReturnType<typeof atlasUniforms>;
  /** `Mesh::fill_quadrants` of the tile. */
  fillQuadrants: number;
  /** The waves of the watermask's water. */
  waterMaskWaves: () => WaterWaves;
  state: () => TileShaderState;
};

/**
 * The material a terrain tile draws with: three's basic or Lambert material
 * whose shader samples the tile's composite atlas through per-slot uniform
 * arrays, displaces its vertices by the terrain exaggeration, and writes the
 * tile's normal, effect and pick outputs.
 */
export function createTileMaterial(options: TileMaterialOptions): TileMaterial {
  const {
    useNormal,
    maxTextures,
    numTexturizedVector,
    state,
    water,
    terrainExaggeration,
  } = options;
  const texturizedSceneIndexFrom = maxTextures - numTexturizedVector;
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

  // Bind the compositor's atlas outputs as TileMesh-visible uniforms so the
  // slim shader can sample them.
  Object.assign(m.userData, options.atlas);
  ensureTileSlotUniforms(
    m,
    maxTextures,
    numTexturizedVector,
    options.waterMaskWaves,
  );

  m.customProgramCacheKey = () =>
    `TILE${numTexturizedVector}${JSON.stringify(state())}`;

  m.onBeforeCompile = (shader) => {
    const { hasNormalAttribute, features } = state();
    shader.defines ??= {};
    Object.assign(shader.defines, m.userData.defines, {
      USE_VERTEX_NORMAL: hasNormalAttribute ? 1 : 0,
    });
    shader.uniforms.reflectivity = { value: 0 };

    shader.uniforms.uPickable = m.userData.uPickable;
    shader.uniforms.uColorAtlas = m.userData.uColorAtlas;
    shader.uniforms.uAttrAtlas = m.userData.uAttrAtlas;
    shader.uniforms.uNormalAtlas = m.userData.uNormalAtlas;

    // Per-slot uniform arrays — indexed once per fragment by the winning
    // slot decoded from attr.a (no per-fragment loop any more).
    shader.uniforms.uColors = m.userData.colors;
    shader.uniforms.uReflectivities = m.userData.reflectivities;
    shader.uniforms.uRoughnesses = m.userData.roughnesses;
    shader.uniforms.uWaterParams = m.userData.waterParams;
    shader.uniforms.uWaterMaskColor = m.userData.waterMaskColor;
    shader.uniforms.uWaterMaskExaggeration = m.userData.waterMaskExaggeration;
    shader.uniforms.uShininesses = m.userData.shininesses;
    shader.uniforms.uSpecularStrengths = m.userData.specularStrengths;
    shader.uniforms.uSpeculars = m.userData.speculars;
    shader.uniforms.uEmissiveIntensities = m.userData.emissiveIntensities;
    shader.uniforms.uEmissiveColors = m.userData.emissiveColors;
    shader.uniforms.uEffectIdsMasks = m.userData.effectIdsMasks;
    // Satisfy MRT-injected single uniform declarations (tile uses per-slot
    // arrays + winIdx indexing instead).
    shader.uniforms.uEffectIdsMask = { value: 0 };
    shader.uniforms.uEmissiveIntensity = { value: 0 };
    const hasWaterSurface = features.hasWater || features.hasWatermask;
    if (useNormal && hasWaterSurface) {
      Object.assign(shader.uniforms, water.uniforms, {
        nvrWaterWaves: m.userData.waterWaves,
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
${generateTileCommonInjection(maxTextures)}

#include <common>
`,
      )
      .replaceWithCondition(
        "#include <lights_lambert_pars_fragment>",
        `
      #include <lights_lambert_pars_fragment>

      ${hasWaterSurface ? `${generateTileWaterDefines(features.hasWater, numTexturizedVector, texturizedSceneIndexFrom)}\n${WaterParsFragment}` : ""}
      ${SpecularParsFragment}
      ${BranchFreeTernary}
      `,
        useNormal,
      )
      .replace("#include <map_fragment>", generateTileMapFragment(maxTextures))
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
 * Gives `m` each per-slot uniform its shader and the composite read, at its
 * default, where it has none yet.
 */
export function ensureTileSlotUniforms(
  m: TileMaterial,
  maxTextures: number,
  numTexturizedVector: number,
  waterMaskWaves: () => WaterWaves,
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
  if (!m.userData.reflectivities) {
    m.userData.reflectivities = {
      value: [...new Array(maxTextures)].fill(0),
    };
  }
  if (!m.userData.roughnesses) {
    m.userData.roughnesses = {
      value: [...new Array(maxTextures)].fill(GBUFFER_PHONG_ROUGHNESS),
    };
  }
  if (!m.userData.waterParams) {
    m.userData.waterParams = {
      value: [...new Array(maxTextures)].map(() => new Vector2()),
    };
  }
  // The watermask's and then one per vector slot, which `VectorDrapeResolver`
  // binds. The shader reads a slot's entry only when that slot is water.
  if (!m.userData.waterWaves) {
    const waves = waterMaskWaves();
    m.userData.waterWaves = {
      value: new Array(numTexturizedVector + 1).fill(waves),
    };
  }
  if (!m.userData.waterMaskColor) {
    m.userData.waterMaskColor = { value: new Vector4() };
  }
  if (!m.userData.waterMaskExaggeration) {
    m.userData.waterMaskExaggeration = { value: 1 };
  }
  if (!m.userData.shininesses) {
    m.userData.shininesses = {
      value: [...new Array(maxTextures)].fill(0),
    };
  }
  if (!m.userData.specularStrengths) {
    m.userData.specularStrengths = {
      value: [...new Array(maxTextures)].fill(0),
    };
  }
  if (!m.userData.speculars) {
    m.userData.speculars = {
      value: [...new Array(maxTextures)].fill(false),
    };
  }
  if (!m.userData.emissiveIntensities) {
    m.userData.emissiveIntensities = {
      value: [...new Array(maxTextures)].fill(0),
    };
  }
  if (!m.userData.emissiveColors) {
    m.userData.emissiveColors = {
      value: [...new Array(maxTextures)].map(() => new Color()),
    };
  }
  if (!m.userData.effectIdsMasks) {
    m.userData.effectIdsMasks = {
      value: [...new Array(maxTextures)].fill(0),
    };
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
