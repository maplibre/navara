/**
 * Slim TileMesh fragment-shader fragments.
 *
 * The TileMesh main pass used to unroll an N-slot texture loop per fragment
 * (`generateMixOverlaidTexturesMacro`). That cost N TMU fetches × screen
 * pixels every frame, plus another N iterations for `generateHillshadeNormal`.
 *
 * After the refactor, TileTextureCompositor bakes all N source textures into
 * a per-tile MRT atlas (color + attr + normal) only when something is dirty.
 * The main pass then samples each atlas once per fragment, and reads the
 * shininess/specular/emissive/effect/etc. of a texel a vector layer won from
 * the row of the tile's settings texture that the attr atlas names.
 *
 * Each function returns a snippet that's spliced into a chunk via the
 * existing `createReplacer` machinery in mesh/tile.ts.
 */

import {
  DEFAULT_LAYER_SETTINGS,
  LAYER_FLAG_SPECULAR,
  LAYER_FLAG_WATER,
  MAX_VECTOR_WAVES,
} from "../../tileTexture/layerSettings";

export type TileShaderFeatures = {
  /** Atlas has a hillshade normal that should override the default normal. */
  hasHillshade: boolean;
  /** Some draped vector layer is water → emit the water surface. */
  hasWater: boolean;
  /**
   * Quantized-mesh watermask is present (source requested `requestWaterMask`),
   * which also makes the ocean a water surface.
   */
  hasWatermask: boolean;
};

const hasWaterSurface = (features: TileShaderFeatures) =>
  features.hasWater || features.hasWatermask;

/**
 * Goes after `#include <common>` in the fragment shader. Declares the three
 * atlas samplers and the settings of the vector layers. Adds varying for the
 * original UV.
 */
export function generateTileCommonInjection(): string {
  return `
  uniform sampler2D uColorAtlas;
  uniform sampler2D uAttrAtlas;
  uniform sampler2D uNormalAtlas;
  // Child-quadrant bitmask to draw (0 = whole tile); bit i covers the child
  // at (i % 2 east, i / 2 south). Tile UV has v = 0 at the south edge.
  uniform int uFillQuadrants;

  // One row per vector layer in full float precision (LayerSettingsTable).
  uniform highp sampler2D uLayerSettings;
  // The watermask's water body color; a = 1 when the terrain layer sets one.
  uniform vec4 uWaterMaskColor;
  uniform float uWaterMaskExaggeration;

  uniform float uHillshadeExaggeration;
  uniform float uPickable;
  uniform float uIor;

  varying vec2 vOrigUv;
  varying vec3 vPosition;
  `;
}

/**
 * Goes before the water chunk. `nvrWaterWaves` holds the watermask's waves and
 * then the vector layers' (`LayerSettingsTable.waves`). Without a water layer
 * the watermask's are the only ones, which saves uploading the others per tile.
 */
export const generateTileWaterDefines = (
  hasWater: boolean,
): string => `#define NVR_WATER_WAVES_COUNT ${hasWater ? MAX_VECTOR_WAVES + 1 : 1}
#define TILE_WATERMASK_WAVES 0`;

/**
 * Goes in place of `#include <map_fragment>`. Reads the color and attr atlas
 * textures once and, where a vector layer won the texel, reads that layer's
 * settings row. Picking suppresses the raster contribution by masking colour
 * where no vector layer won.
 */
export function generateTileMapFragment(): string {
  const defaults = DEFAULT_LAYER_SETTINGS;
  return `
  // The color atlas is linear-filtered for display, but the pick pass reads
  // encoded batch ids out of atlasColor: interpolating id colors at feature
  // edges decodes to batch ids that don't exist (a thin draped polyline is
  // almost all edge pixels). Snap to the texel center (nearest sampling)
  // while picking.
  if (uFillQuadrants != 0) {
    int nvr_quadrant = (vOrigUv.x >= 0.5 ? 1 : 0) + (vOrigUv.y >= 0.5 ? 0 : 2);
    if ((uFillQuadrants & (1 << nvr_quadrant)) == 0) discard;
  }
  vec2 nvr_atlasUv = vOrigUv;
  if (uPickable > 0.) {
    vec2 nvr_atlasSize = vec2(textureSize(uColorAtlas, 0));
    nvr_atlasUv = (floor(vOrigUv * nvr_atlasSize) + 0.5) / nvr_atlasSize;
  }
  vec4 atlasColor = texture2D(uColorAtlas, nvr_atlasUv);
  vec4 atlasAttr  = texture2D(uAttrAtlas,  nvr_atlasUv);

  // attr.r and attr.b are the low and high byte of (settings row + 1), 0 where
  // a raster layer or none won.
  int settingsRow = int(round(atlasAttr.r * 255.0))
    + int(round(atlasAttr.b * 255.0)) * 256 - 1;
  bool isTexturizedLayer = settingsRow >= 0;

  // Picking: only vector (texturized) layers carry a pickable entity.
  // Masking by the winner's kind zeroes raster contribution and leaves the
  // vector mesh's own pick-shader output (composited into atlasColor via the
  // per-layer RT path) untouched. We snapshot the masked colour BEFORE the diffuse
  // merge so the final gl_FragColor override (after dithering_fragment)
  // can write the encoded batchId straight through, bypassing envmap,
  // tonemapping, colorspace, and fog — all of which would corrupt the ID.
  if (uPickable > 0. && !isTexturizedLayer) {
    atlasColor.rgb = vec3(0.0);
  }
  vec3 nvr_pickColor = atlasColor.rgb;

  // atlasColor is premultiplied: the composite pass accumulates with
  //   acc = mix(acc, vec4(rgb, 1.0), alpha)
  // which gives acc.rgb = rgb*alpha + prev*(1-alpha) and acc.a tracks total
  // coverage. The "over" operator for a premultiplied source is
  //   out = src.rgb + dst * (1 - src.a)
  // — this preserves the globe's base colour where no layer wrote (atlas.a=0)
  // and matches the legacy per-slot mix(diffuse, color, alpha) semantics
  // exactly (verified algebraically for 1 and 2 stacked layers).

  // Water no vector layer owns is the watermask's; a vector layer over the sea
  // is water only through its own flag. Must not depend on tileWater: on iOS
  // the unlit path lost the WebGL context when it read a layer's water flag.
  bool watermaskWater = atlasAttr.g > 0.5 && !isTexturizedLayer;

  float tileReflectivity = float(${defaults.reflectivity});
  float tileRoughness = float(${defaults.roughness});
  float tileShininess = float(${defaults.shininess});
  float tileSpecularStrength = float(${defaults.specularStrength});
  bool useSpecular = false;
  bool tileWater = watermaskWater;
  float tileWaveExaggeration = uWaterMaskExaggeration;
  int tileWaves = 0;
  vec3 tileEmissiveColor = vec3(0.0);
  float tileEmissiveIntensity = 0.0;
  float tileEffectIdsMask = 0.0;
  if (isTexturizedLayer) {
    int row = min(settingsRow, textureSize(uLayerSettings, 0).y - 1);
    vec4 settings0 = texelFetch(uLayerSettings, ivec2(0, row), 0);
    vec4 settings1 = texelFetch(uLayerSettings, ivec2(1, row), 0);
    vec4 settings2 = texelFetch(uLayerSettings, ivec2(2, row), 0);
    tileReflectivity = settings0.x;
    tileRoughness = settings0.y;
    tileShininess = settings0.z;
    tileSpecularStrength = settings0.w;
    tileEmissiveColor = settings1.rgb;
    tileEmissiveIntensity = settings1.a;
    int flags = int(settings2.x);
    tileWater = (flags & ${LAYER_FLAG_WATER}) != 0;
    useSpecular = !tileWater && (flags & ${LAYER_FLAG_SPECULAR}) != 0;
    tileWaveExaggeration = settings2.y;
    // An out-of-range uniform array index hangs the iOS GPU.
    tileWaves = clamp(int(settings2.z), 0, ${MAX_VECTOR_WAVES});
    tileEffectIdsMask = settings2.w;
  }

  diffuseColor.rgb = atlasColor.rgb + diffuseColor.rgb * (1.0 - atlasColor.a);
  diffuseColor.rgb = mix(diffuseColor.rgb, uWaterMaskColor.rgb, watermaskWater ? uWaterMaskColor.a : 0.0);
  `;
}

/**
 * Goes in place of `#include <normal_fragment_maps>`. When the atlas carries
 * a hillshade normal, transform it tangent→view via TBN like the legacy
 * unrolled loop did, but with a single normal-atlas read. Then optionally
 * compute water/specular contribution.
 */
export function generateTileNormalFragmentMaps(
  features: TileShaderFeatures,
): string {
  const hillshadeBlock = features.hasHillshade
    ? `
    // .a is the hillshade's opacity, 0 where no hillshade is drawn.
    vec4 atlasNormalSample = texture2D(uNormalAtlas, vOrigUv);
    if (atlasNormalSample.a > 0.0) {
      vec3 demNormal = atlasNormalSample.rgb * 2.0 - 1.0;
      demNormal = normalize(demNormal);
      demNormal.xy *= uHillshadeExaggeration;
      demNormal = normalize(demNormal);

      // Build tangent-space basis from the geometric normal (= N).
      vec3 N = normalize(vPosition);
      vec3 up = vec3(0.0, 0.0, 1.0);
      vec3 T = normalize(cross(up, N));
      if (length(T) < 0.001) T = vec3(1.0, 0.0, 0.0); // pole fallback
      vec3 B = normalize(cross(N, T));
      mat3 TBN = mat3(T, B, N);

      vec3 worldDemNormal = normalize(TBN * demNormal);
      vec3 hillshadeNormal = normalize(mat3(viewMatrix) * worldDemNormal);
      // Full opacity replaces the normal outright.
      normal = atlasNormalSample.a < 1.0
        ? normalize(mix(normal, hillshadeNormal, atlasNormalSample.a))
        : hillshadeNormal;
    }
    `
    : "";

  const specularBlock = `
    if (useSpecular) {
      specular = computeSpecular(
        vViewPosition,
        origNormal,
        tileShininess,
        tileSpecularStrength,
        uIor
      );
    }
    `;
  const waterBlock = hasWaterSurface(features)
    ? `
    // Outside the branch: the coordinate takes screen derivatives.
    NvrWaterCoord nvr_waterCoord = nvrWaterCoord(vViewPosition);
    NvrWaterSurface nvr_waterSurface;
    if (tileWater) {
      nvr_waterSurface = nvrWaterSurface(nvr_waterCoord, origNormal, tileWaveExaggeration, ${
        features.hasWater ? "tileWaves" : "TILE_WATERMASK_WAVES"
      });
    }
    `
    : "";

  return `
  #if USE_VERTEX_NORMAL
    // Keep the interpolated per-vertex normal (already in view space via three.js).
  #else
    normal = normalize(mat3(viewMatrix) * normalize(vPosition));
  #endif
  ${hillshadeBlock}
  vec3 origNormal = vec3(normal);
  vec3 specular = vec3(0.0);
  ${specularBlock}
  ${waterBlock}
  `;
}

/**
 * Goes after the `outgoingLight` declaration: water replaces the lit color
 * with what its surface lets through and reflects, other pixels add their
 * specular.
 */
export function generateTileOutgoingLight(
  features: TileShaderFeatures,
): string {
  return hasWaterSurface(features)
    ? `
    if (tileWater) {
      outgoingLight = nvrWaterShade(nvr_waterSurface, vViewPosition, origNormal, outgoingLight);
    } else {
      outgoingLight += specular;
    }
    `
    : "outgoingLight += specular;";
}

/** `normalBuffer = …` replacement for the MRT pass. */
export function generateTileNormalBufferReplacement(
  features: TileShaderFeatures,
): string {
  return hasWaterSurface(features)
    ? `
if (tileWater) {
  GBUFFER_WRITE_NORMAL(nvr_waterSurface.gbufferNormal, NVR_WATER_F0, nvr_waterSurface.gbufferRoughness)
} else {
  GBUFFER_WRITE_NORMAL(origNormal, tileReflectivity, tileRoughness)
}
`
    : `
GBUFFER_WRITE_NORMAL(origNormal, tileReflectivity, tileRoughness)
`;
}

/**
 * Effect/emissive write replacement, via the `GBUFFER_WRITE_EFFECT*` macros
 * from the pars chunk (each buffer's write is compiled out when the view
 * disables it). Only the texturized-layer pixels write effect/emissive;
 * raster pixels stay 0 so they don't perturb downstream effect-mask passes.
 */
export const TILE_EMISSIVE_EFFECT_BUFFER_REPLACEMENT = `
if (isTexturizedLayer) {
  GBUFFER_WRITE_EFFECT(tileEffectIdsMask, diffuseColor.rgb * tileEmissiveIntensity + tileEmissiveColor)
} else {
  GBUFFER_WRITE_EFFECT_ZERO
}
`;

/**
 * Final-stage pick override. Injected immediately AFTER
 * `#include <dithering_fragment>` (the last chunk in MeshLambert/Basic main()),
 * so the assignment to `gl_FragColor` is the last write of the fragment shader
 * — bypassing envmap, tonemapping, colorspace, and fog, all of which would
 * otherwise corrupt the encoded batchId.
 *
 * Draped vector meshes stay in their TileScene during the pick pass (see
 * PickHelper's TileScene guard) and render their own pick IDs into the
 * per-layer RT in pick mode. The shared pick atlas then carries those IDs
 * forward; here we write them straight through, masked so raster
 * pixels contribute batchId=0 (no entity) instead of polluting the pick
 * buffer. `nvr_pickColor` is set up by `generateTileMapFragment`.
 */
export const TILE_PICK_FRAGMENT_OVERRIDE = `
if (uPickable > 0.) {
  gl_FragColor = vec4(nvr_pickColor, 1.0);
}
`;

/** Vertex-shader injection: passes UV and world-space position through. */
export const TILE_VERTEX_INJECTIONS = {
  afterCommon: `
varying vec2 vOrigUv;
varying vec3 vPosition;
`,
  afterUvVertex: `
vOrigUv = vUv;
`,
  afterEnvmapVertex: `
vPosition = (modelMatrix * vec4(transformed, 1.0)).xyz;
`,
};
