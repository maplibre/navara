/**
 * Width in nodes of the textures a series is uploaded as; rows follow. The
 * least `MAX_TEXTURE_SIZE` WebGL 2 allows, so that the rows stay few.
 */
export const TEXTURE_WIDTH = 2048;

/** Texels of one texture layer holding `count` nodes: the rows filled up. */
export const layerSize = (count: number) =>
  TEXTURE_WIDTH * Math.ceil(count / TEXTURE_WIDTH);

/** Property textures the viewer keeps on the GPU, the ones shown included. */
export const PROPERTY_TEXTURES = 3;

/** The half-float NaN the textures mark a missing value with. */
export const HALF_NAN = 0x7e00;

/** The largest finite half float. */
export const HALF_FLOAT_MAX = 65504;

/**
 * The factor a property's values above its minimum are divided by so that
 * `span`, the range of the values, fits half floats: a power of two, which
 * scales exactly, and 1 when the values fit as they are.
 */
export const halfFloatScale = (span: number) =>
  span > HALF_FLOAT_MAX ? 2 ** Math.ceil(Math.log2(span / HALF_FLOAT_MAX)) : 1;

/** The texture sizes a GPU allows, which bound the series it can show. */
export type TextureLimits = {
  /** `MAX_TEXTURE_SIZE`: the rows of a texture. */
  maxTextureSize: number;
  /** `MAX_ARRAY_TEXTURE_LAYERS`: the frames of a series, and one more. */
  maxLayers: number;
};

/**
 * The values the viewer decodes at once: a chunk, and the chunks of one tile
 * over every frame. The writer keeps a group within it, so whatever it
 * writes loads.
 */
export const MAX_TILE_VALUES = 1 << 27;

/**
 * Cells along a group's latitude or longitude: the viewer reads each axis
 * whole, so the converters write no longer one.
 */
export const MAX_AXIS_CELLS = 2 ** 20;
