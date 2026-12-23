import type ThreeView from "@navaramap/three";
import {
  MeshDesc,
  type MeshConfig,
  type ViewContext,
  type MeshUpdate,
} from "@navaramap/three";

import { Stars, type StarsOptions } from "./stars";

type Description = {
  stars?: Partial<StarsOptions> & {
    assetsUrl?: string;
  };
};

export type StarsConfig = MeshConfig & Description;

export type StarsUpdate = MeshUpdate & Description;

export class StarsDesc extends MeshDesc<StarsConfig, StarsUpdate, Stars> {
  private config: StarsConfig;
  private _stars: Stars | null = null;

  constructor(view: ThreeView, ctx: ViewContext, config: StarsConfig) {
    super(view, ctx, config);
    this.config = config;
  }

  getPassKey(): "background" {
    return "background";
  }

  createMesh() {
    // Create a placeholder that will be replaced when the async loading completes
    const starsOptions: StarsOptions = this.config.stars ?? {};

    // Start async loading and replace when ready
    const assetsUrl = this.config.stars?.assetsUrl;

    const stars = Stars.fromUrl(assetsUrl, starsOptions);
    stars.raw.material.ellipsoid = this.view.atmosphere.ellipsoid;
    this._stars = stars;

    // The stars shader never samples the irradiance texture.
    this.view.atmosphere.onTexturesReady((t) => stars.setTextures(t), {
      transmittance: true,
      scattering: true,
      higherOrderScattering: true,
    });

    stars.on("needsUpdate", () => this.emit("needsUpdate"));

    return stars;
  }

  onUpdateConfig(updates: StarsUpdate): void {
    super.onUpdateConfig(updates);

    if (this.config.stars && updates.stars && this._stars) {
      Object.assign(this.config.stars, updates.stars);

      // Update individual properties
      if (updates.stars.pointSize !== undefined) {
        this._stars.pointSize = updates.stars.pointSize;
      }
      if (updates.stars.intensity !== undefined) {
        this._stars.intensity = updates.stars.intensity;
      }
      if (updates.stars.background !== undefined) {
        this._stars.background = updates.stars.background;
      }
    }
  }

  update(_time: number): void {
    if (this._stars) {
      // Update sun direction and rotation from atmosphere
      this._stars.updateSunDirection(this.view.atmosphere.getSunDirection());
      this._stars.setRotationFromMatrix(
        this.view.atmosphere.getRotationMatrix(),
      );
    }
  }

  protected disposeMesh(): void {
    if (this._stars) {
      // Stars class doesn't have a dispose method, but cleanup will be handled externally
      this._stars = null;
    }
    if (this._instance) {
      this._instance = undefined;
    }
  }

  getStars(): Stars | null {
    return this._stars;
  }
}
