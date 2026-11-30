import type ThreeView from "@navaramap/three";
import {
  Effect,
  EffectDesc,
  type EffectConfig,
  type EffectUpdate,
  type MRTPassEffectDesc,
  type ViewContext,
} from "@navaramap/three";
import { Vector3 } from "three";

import {
  DEFAULT_UNDERWATER_FOG_OPTIONS,
  UnderwaterFogPostEffect,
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
// Water column assumed while the terrain under the camera is not loaded, or
// the view has no terrain.
const DEFAULT_COLUMN = 10;

// Copies the options given, leaving one passed as undefined alone.
const assignGiven = (
  target: ResolvedUnderwaterFogOptions,
  given: Partial<UnderwaterFogOptions>,
): void => {
  for (const [key, value] of Object.entries(given)) {
    if (value !== undefined) Object.assign(target, { [key]: value });
  }
};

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
  Effect<UnderwaterFogPostEffect>
> {
  static key = "underwaterFog";
  static insertBefore = ["transparent"];

  /** Options with the defaults filled in; applied to the pass every frame. */
  readonly options: ResolvedUnderwaterFogOptions;
  private underwater = false;
  private readonly cameraPosition = new Vector3();
  private readonly up = new Vector3();
  private readonly sunDirection = new Vector3();

  constructor(view: ThreeView, ctx: ViewContext, config: UnderwaterFogConfig) {
    super(view, ctx, config);
    const given = config.underwaterFog;
    if (given?.waterLevel === undefined) {
      throw new Error(
        "UnderwaterFogEffectDesc: underwaterFog.waterLevel is required.",
      );
    }
    this.options = {
      ...DEFAULT_UNDERWATER_FOG_OPTIONS,
      // The defaults are shared; the options are this desc's own.
      waterStrength: DEFAULT_UNDERWATER_FOG_OPTIONS.waterStrength.clone(),
      color: DEFAULT_UNDERWATER_FOG_OPTIONS.color.clone(),
      waterLevel: given.waterLevel,
    };
    assignGiven(this.options, given);
  }

  createPass(): Effect<UnderwaterFogPostEffect> {
    const mrt = this.find<MRTPassEffectDesc>("mrt");
    if (!mrt) throw new Error("UnderwaterFogEffectDesc: MRT pass not found.");
    const camera = this.view.camera.raw;
    return new Effect(camera, new UnderwaterFogPostEffect(camera, mrt), {
      enabled: this.visible,
    });
  }

  onUpdateConfig(updates: UnderwaterFogUpdate): void {
    super.onUpdateConfig(updates);
    const given = updates.underwaterFog;
    if (!given) return;
    assignGiven(this.options, given);
    if ("bottomColor" in given) this.options.bottomColor = given.bottomColor;
  }

  update(): void {
    const fog = this._instance;
    if (!fog) return;
    const pos = this.view.camera.positionGeographic;
    const source = this.options.waterLevel;
    const found = typeof source === "number" ? source : source(pos);
    // Sampled once the camera can be under the level; the terrain may still
    // rule the water out, where the level is at or under it.
    const terrain =
      found !== undefined && pos.height <= found + SURFACE_HYSTERESIS
        ? this.view.sampleTerrainHeight(pos)
        : undefined;
    const level =
      terrain !== undefined && found !== undefined && found <= terrain
        ? undefined
        : found;
    this.underwater = this.isUnderwater(level, pos.height);
    const visible = this.visible && this.underwater;
    // Assigned on change only: the setter emits on every assignment.
    if (fog.visible !== visible) fog.visible = visible;
    if (level === undefined || !this.underwater) return;

    // Kept under the camera, where the shader starts the density profile.
    const ground = Math.min(terrain ?? level - DEFAULT_COLUMN, pos.height);
    const effect = fog.rawEffect;
    effect.setWaterColumn(
      this.options,
      level - pos.height,
      ground - pos.height,
    );

    const camera = this.view.camera.raw;
    const up = this.view.atmosphere.ellipsoid.getSurfaceNormal(
      this.cameraPosition.setFromMatrixPosition(camera.matrixWorld),
      this.up,
    );
    const sun = this.view.atmosphere.sunDirection;
    const daylight = Math.max(up.dot(sun), 0);
    effect.setUpDirection(up.transformDirection(camera.matrixWorldInverse));
    effect.setSun(
      this.sunDirection.copy(sun).transformDirection(camera.matrixWorldInverse),
      daylight,
    );
  }

  private isUnderwater(level: number | undefined, height: number): boolean {
    if (level === undefined) return false;
    if (!this.underwater) return height < level;
    return height <= level + SURFACE_HYSTERESIS;
  }
}
