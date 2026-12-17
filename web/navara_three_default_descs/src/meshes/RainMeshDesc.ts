import type ThreeView from "@navaramap/three";
import {
  MeshDesc,
  type MeshConfig,
  type ViewContext,
  type MeshUpdate,
} from "@navaramap/three";

import { DefaultRainConfig, RainMesh, type RainConfig } from "./rain";

type Description = {
  rain?: Partial<RainConfig>;
};

export type RainMeshConfig = MeshConfig & Description;

export type RainMeshUpdate = MeshUpdate & Description;

/** What a rain mesh draws, from its `rain` options with the defaults filled in. */
export function createRainMesh(rain?: Partial<RainConfig>): RainMesh {
  const rainConfig: Partial<RainConfig> = {
    particleCount: rain?.particleCount ?? DefaultRainConfig.particleCount,
    speed: rain?.speed ?? DefaultRainConfig.speed,
    color: rain?.color ?? DefaultRainConfig.color,
    areaWidth: rain?.areaWidth ?? DefaultRainConfig.areaWidth,
    areaHeight: rain?.areaHeight ?? DefaultRainConfig.areaHeight,
    width: rain?.width ?? DefaultRainConfig.width,
    height: rain?.height ?? DefaultRainConfig.height,
    radius: rain?.radius ?? DefaultRainConfig.radius,
    opacity: rain?.opacity ?? DefaultRainConfig.opacity,
    alphaMax: rain?.alphaMax ?? DefaultRainConfig.alphaMax,
    alphaMin: rain?.alphaMin ?? DefaultRainConfig.alphaMin,
    followCamera: rain?.followCamera ?? DefaultRainConfig.followCamera,
    maxHeight: rain?.maxHeight ?? DefaultRainConfig.maxHeight,
    baseFov: rain?.baseFov ?? DefaultRainConfig.baseFov,
  };

  return new RainMesh(rainConfig);
}

export class RainMeshDesc extends MeshDesc<
  RainMeshConfig,
  RainMeshUpdate,
  RainMesh
> {
  private config: RainMeshConfig;

  constructor(view: ThreeView, ctx: ViewContext, config: RainMeshConfig) {
    super(view, ctx, config);
    this.config = config;
  }

  getPassKey(): "opaque" | "transparent" {
    return this._instance?.followCamera ? "transparent" : "opaque";
  }

  createMesh() {
    return createRainMesh(this.config.rain);
  }

  onUpdateConfig(updates: RainMeshUpdate): void {
    if (this.config.rain && updates.rain && this._instance) {
      Object.assign(this.config.rain, updates.rain);
      this._instance.updateConfig(updates.rain);
      this.emit("needsUpdate");
    }

    super.onUpdateConfig(updates);
  }

  update(time: number): void {
    if (this._instance) {
      this._instance.update(time, this.view.camera.raw);
    }
  }

  protected disposeMesh(): void {
    if (this._instance) {
      this._instance.dispose();
      this._instance = undefined;
    }
  }

  getRainMesh(): RainMesh | undefined {
    return this._instance;
  }
}
