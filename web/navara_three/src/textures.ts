// TODO: Provide an API to specify these settings for each material.
export type TextureOptions = {
  maxAnisotropy: number;
  minFilter: number;
  magFilter: number;
  useMipmaps: boolean;
  maxTextures: number;
  // Automatically tracked - which additional textures are in use
  additionalTexturesInUse?: {
    colorMapTexture?: boolean;
  };
};

// Texture units kept free for the cascaded shadow maps a tile samples.
const NUM_CASCADED_SHADOW_MAPS = 6;

/**
 * The texture slots of a terrain tile on a GPU with `maxTextureUnits`
 * fragment texture units: what the shadow maps leave, and never fewer than 2.
 */
export function tileTextureSlots(maxTextureUnits: number): number {
  return Math.max(maxTextureUnits, 8) - NUM_CASCADED_SHADOW_MAPS;
}

/**
 * The slots, at the end of a tile's `maxTextures`, that hold its vector
 * layers baked into textures: half of them, less one for the color map
 * atlas when an elevation heatmap reserves its unit.
 */
export function texturizedVectorSlots(options: TextureOptions): number {
  const additional = options.additionalTexturesInUse ?? {};
  let numAdditionalTextures = 0;
  if (additional.colorMapTexture) numAdditionalTextures++;
  return Math.floor(options.maxTextures / 2) - numAdditionalTextures;
}
