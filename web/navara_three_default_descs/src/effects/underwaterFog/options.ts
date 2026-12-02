import { Color, type LatLng } from "@navaramap/three";
import { Vector3 } from "three";

/** Where the water surface is, evaluated under the camera every frame. */
export type WaterLevelSource =
  /** A level water surface at this height above the ellipsoid, in meters. */
  | number
  /** The surface height at a position; `undefined` where there is no water. */
  | ((pos: LatLng) => number | undefined);

export type UnderwaterFogOptions = {
  waterLevel: WaterLevelSource;
  /**
   * Optical depth of the whole water column crossed vertically, per channel
   * (x red, y green, z blue). Given per column, a shallow flood and a deep sea
   * read the same. More in red than in blue sinks the view into blue-green
   * with distance.
   */
  waterStrength?: Vector3;
  /**
   * How fast the water thins toward the surface, 0 or more: the density at
   * the surface is `exp(-waterFalloff)` of the one at the map surface, and 0
   * keeps it uniform.
   */
  waterFalloff?: number;
  /**
   * Share of the water column, from the map surface up, of the bottom layer,
   * within [0, 1].
   */
  bottomRatio?: number;
  /** Optical depth of the bottom layer crossed vertically; 0 for none. */
  bottomStrength?: number;
  /**
   * Colour the water scatters in. Light before tone mapping: with
   * `toneMappingExposure` at 10, a colour divided by 10 shows as given.
   */
  color?: Color;
  /**
   * Colour the bottom layer scatters in, lit like `color`: light before tone
   * mapping, dimmed by the water and the bottom layer above it. Defaults to `color`.
   */
  bottomColor?: Color;
  /** Sunlight scattered by the water, relative to the sky light; 0 disables it. */
  sunIntensity?: number;
  /**
   * Henyey-Greenstein asymmetry of the scattering, within (-1, 1). Water
   * forward-scatters: 0.7 to 0.9.
   */
  phaseG?: number;
};

export const DEFAULT_UNDERWATER_FOG_OPTIONS: Required<
  Omit<UnderwaterFogOptions, "waterLevel" | "bottomColor">
> = {
  waterStrength: new Vector3(1.5, 1.5, 1.5),
  waterFalloff: 0,
  bottomRatio: 0.04,
  bottomStrength: 0,
  color: new Color().setStyle("#2d7a86"),
  sunIntensity: 1,
  phaseG: 0.8,
};

/** Options with the defaults filled in. */
export type ResolvedUnderwaterFogOptions = UnderwaterFogOptions &
  typeof DEFAULT_UNDERWATER_FOG_OPTIONS;
