import type ThreeView from "@navaramap/three";
import {
  EffectDesc,
  eastNorthUpToFixedFrame,
  type EffectConfig,
  type EffectUpdate,
  type LatLng,
  type MRTPassEffectDesc,
  type ViewContext,
} from "@navaramap/three";
import { Vector3 } from "three";

import {
  DEFAULT_UNDERWATER_FOG_OPTIONS,
  UnderwaterFog,
  type ResolvedUnderwaterFogOptions,
  type UnderwaterFogOptions,
} from "./underwaterFog";

// Optional like every Description; the constructor requires it.
export type UnderwaterFogConfig = EffectConfig & {
  underwaterFog?: UnderwaterFogOptions;
};

// An option left undefined keeps its value; only `bottomColor` may be unset,
// back to `color`.
export type UnderwaterFogUpdate = EffectUpdate & {
  underwaterFog?: Partial<UnderwaterFogOptions>;
};

// The camera leaves the water this far above the surface, so a camera
// resting on the surface does not flicker the pass.
const SURFACE_HYSTERESIS = 0.2;
// Water column assumed while the terrain under the camera is not loaded.
const DEFAULT_COLUMN = 10;

/**
 * Fog of the water between the camera and what it sees, read from the MRT
 * depth: exponential fog clipped at the water surface, with the sun's
 * in-scatter. Strengths are given per water column, from the map surface to
 * the water surface, so a shallow flood and a deep sea read the same.
 *
 * Runs before the transparent pass, and only while the camera is under the
 * water level resolved under it every frame.
 */
export class UnderwaterFogEffectDesc extends EffectDesc<
  UnderwaterFogConfig,
  UnderwaterFogUpdate,
  UnderwaterFog
> {
  static key = "underwaterFog";
  static insertBefore = ["transparent"];

  /** Options with the defaults filled in; applied to the pass every frame. */
  readonly options: ResolvedUnderwaterFogOptions;
  private mrt?: MRTPassEffectDesc;
  private underwater = false;
  private readonly cameraPosition = new Vector3();
  private readonly up = new Vector3();
  private readonly sunDirection = new Vector3();

  constructor(view: ThreeView, ctx: ViewContext, config: UnderwaterFogConfig) {
    super(view, ctx, config);
    if (!config.underwaterFog) {
      throw new Error(
        "UnderwaterFogEffectDesc: underwaterFog.waterLevel is required.",
      );
    }
    this.options = {
      ...DEFAULT_UNDERWATER_FOG_OPTIONS,
      // The defaults are shared; the options are this desc's own.
      waterStrength: DEFAULT_UNDERWATER_FOG_OPTIONS.waterStrength.clone(),
      color: DEFAULT_UNDERWATER_FOG_OPTIONS.color.clone(),
      ...config.underwaterFog,
    };
  }

  createPass(): UnderwaterFog {
    const mrt = this.find<MRTPassEffectDesc>("mrt");
    if (!mrt) throw new Error("UnderwaterFogEffectDesc: MRT pass not found.");
    this.mrt = mrt;
    return new UnderwaterFog(this.view.camera.raw, { enabled: this.visible });
  }

  onUpdateConfig(updates: UnderwaterFogUpdate): void {
    super.onUpdateConfig(updates);
    if (!updates.underwaterFog) return;
    for (const [key, value] of Object.entries(updates.underwaterFog)) {
      if (value !== undefined || key === "bottomColor") {
        Object.assign(this.options, { [key]: value });
      }
    }
  }

  update(): void {
    const fog = this._instance;
    const mrt = this.mrt;
    if (!fog || !mrt) return;
    const pos = this.view.camera.positionGeographic;
    const terrain = this.view.sampleTerrainHeight(pos);
    const level = this.resolveLevel(pos, terrain);
    this.underwater = this.isUnderwater(level, pos.height);
    fog.visible = this.visible && this.underwater;
    if (level === undefined || !this.underwater) return;

    // Kept under the camera, where the shader starts the density profile.
    const ground = Math.min(terrain ?? level - DEFAULT_COLUMN, pos.height);
    fog.apply(this.options, level - pos.height, ground - pos.height);

    const camera = this.view.camera.raw;
    this.cameraPosition.setFromMatrixPosition(camera.matrixWorld);
    this.up
      .setFromMatrixColumn(eastNorthUpToFixedFrame(this.cameraPosition), 2)
      .transformDirection(camera.matrixWorldInverse);
    fog.setUpDirection(this.up);
    this.sunDirection
      .copy(this.view.atmosphere.sunDirection)
      .transformDirection(camera.matrixWorldInverse);
    fog.setSunDirection(this.sunDirection);
    fog.setDepthBuffer(mrt.depthBuffer);
  }

  /** The water level under the camera; none where it is at or under the terrain. */
  private resolveLevel(
    pos: LatLng,
    terrain: number | undefined,
  ): number | undefined {
    const source = this.options.waterLevel;
    const level = typeof source === "number" ? source : source(pos);
    return terrain !== undefined && level !== undefined && level <= terrain
      ? undefined
      : level;
  }

  private isUnderwater(level: number | undefined, height: number): boolean {
    if (level === undefined) return false;
    if (!this.underwater) return height < level;
    return height <= level + SURFACE_HYSTERESIS;
  }
}
