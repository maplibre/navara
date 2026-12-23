import {
  Color,
  DataTexture,
  FloatType,
  NearestFilter,
  RGBAFormat,
} from "three";

import { GBUFFER_PHONG_ROUGHNESS } from "../material/gbufferLayout";
import type { WaterWaves } from "../water/waterState";

/**
 * How the terrain's main shader shades the texels a draped vector layer wins.
 * A raster layer has none: its texels shade with the shader's defaults.
 */
export type LayerSettings = {
  reflectivity: number;
  roughness: number;
  shininess: number;
  specularStrength: number;
  specular: boolean;
  /** Hex, sRGB. */
  emissiveColor: number;
  emissiveIntensity: number;
  effectIdsMask: number;
  /** Read only with `water`. */
  waveExaggeration: number;
  /** The waves of a water layer; undefined for any other layer. */
  water: WaterWaves | undefined;
};

export const DEFAULT_LAYER_SETTINGS: Readonly<LayerSettings> = {
  reflectivity: 0,
  roughness: GBUFFER_PHONG_ROUGHNESS,
  shininess: 0,
  specularStrength: 0,
  specular: false,
  emissiveColor: 0,
  emissiveIntensity: 0,
  effectIdsMask: 0,
  waveExaggeration: 0,
  water: undefined,
};

/** Texels per row of the settings texture (see {@link LayerSettingsTable}). */
const TEXELS_PER_ROW = 3;
const FLOATS_PER_ROW = TEXELS_PER_ROW * 4;
const MIN_ROWS = 8;

/**
 * Rows of the settings texture at most: the smallest MAX_TEXTURE_SIZE WebGL2
 * allows. The main shader reads the last row for the layers past it.
 */
export const MAX_SETTINGS_ROWS = 2048;

/** Bits of the third texel's x. */
export const LAYER_FLAG_SPECULAR = 1;
export const LAYER_FLAG_WATER = 2;

/**
 * Wave sets of one tile's vector water. The main shader reads them from a
 * uniform array whose entry 0 is the watermask's waves, so a layer's index
 * is 1 to this. Layers past it share the last one.
 */
export const MAX_VECTOR_WAVES = 8;

const _color = new Color();
let warnedTooManyWaves = false;
let warnedTooManyRows = false;

/**
 * The settings of one tile's vector layers, one row each, as the RGBA32F
 * texture its main shader reads. The composite pass writes it together with
 * the atlas, whose `attr` names the row of each texel's winner, so the two
 * always describe the same layers.
 *
 * | Texel | x | y | z | w |
 * | --- | --- | --- | --- | --- |
 * | 0 | reflectivity | roughness | shininess | specular strength |
 * | 1 | emissive r | emissive g | emissive b | emissive intensity |
 * | 2 | flags | wave exaggeration | wave index | effect ids mask |
 */
export class LayerSettingsTable {
  /** Null until a composite has a vector layer. */
  texture: DataTexture | null = null;
  /**
   * The distinct waves of the water rows, in first-use order: entry `i` is
   * wave index `i + 1`. Empty when no row is water.
   */
  readonly waves: WaterWaves[] = [];

  /** Bytes of the texture on the GPU, 0 without one. */
  get gpuBytes(): number {
    return (
      (this.texture?.image.height ?? 0) *
      FLOATS_PER_ROW *
      Float32Array.BYTES_PER_ELEMENT
    );
  }

  /** Make row `i` hold `layers[i]`, up to {@link MAX_SETTINGS_ROWS}. */
  write(layers: readonly LayerSettings[]): void {
    if (layers.length > MAX_SETTINGS_ROWS && !warnedTooManyRows) {
      warnedTooManyRows = true;
      console.warn(
        `More than ${MAX_SETTINGS_ROWS} vector layers are draped on one terrain tile; the layers past them share the settings of another layer.`,
      );
    }
    const rows = layers.slice(0, MAX_SETTINGS_ROWS);
    this.waves.length = 0;
    if (rows.length === 0) {
      this.dispose();
      return;
    }
    const texture = this.reserve(rows.length);
    const data = texture.image.data as Float32Array;
    rows.forEach((row, i) => {
      const waveIndex = row.water ? this.waveIndex(row.water) : 0;
      const flags =
        (row.specular ? LAYER_FLAG_SPECULAR : 0) |
        (row.water ? LAYER_FLAG_WATER : 0);
      _color.set(row.emissiveColor);
      data.set(
        [
          row.reflectivity,
          row.roughness,
          row.shininess,
          row.specularStrength,
          _color.r,
          _color.g,
          _color.b,
          row.emissiveIntensity,
          flags,
          row.waveExaggeration,
          waveIndex,
          row.effectIdsMask,
        ],
        i * FLOATS_PER_ROW,
      );
    });
    texture.needsUpdate = true;
  }

  dispose(): void {
    this.texture?.dispose();
    this.texture = null;
    this.waves.length = 0;
  }

  /** A texture of at least `rows` rows: the current one, or one doubled in
   * height, as a texture's storage has a fixed size. */
  private reserve(rows: number): DataTexture {
    let height = this.texture?.image.height ?? MIN_ROWS;
    if (this.texture && height >= rows) return this.texture;
    while (height < rows) height *= 2;
    this.texture?.dispose();
    this.texture = new DataTexture(
      new Float32Array(height * FLOATS_PER_ROW),
      TEXELS_PER_ROW,
      height,
      RGBAFormat,
      FloatType,
    );
    this.texture.minFilter = NearestFilter;
    this.texture.magFilter = NearestFilter;
    return this.texture;
  }

  private waveIndex(waves: WaterWaves): number {
    const known = this.waves.indexOf(waves);
    if (known >= 0) return known + 1;
    if (this.waves.length < MAX_VECTOR_WAVES) return this.waves.push(waves);
    if (!warnedTooManyWaves) {
      warnedTooManyWaves = true;
      console.warn(
        `More than ${MAX_VECTOR_WAVES} different wave conditions are draped on one terrain tile; the water layers past them share the waves of another layer.`,
      );
    }
    return MAX_VECTOR_WAVES;
  }
}
