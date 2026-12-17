import type ThreeView from "@navaramap/three";
import {
  MeshDesc,
  type MeshConfig,
  type ViewContext,
  type MeshUpdate,
} from "@navaramap/three";

import { SnowMesh, type SnowConfig } from "./snow";

type Description = {
  snow?: Partial<SnowConfig>;
};

export type SnowMeshConfig = MeshConfig & Description;

export type SnowMeshUpdate = MeshUpdate & Description;

/** What a snow mesh draws, from its `snow` options. */
export function createSnowMesh(snow?: Partial<SnowConfig>): SnowMesh {
  return new SnowMesh(snow ?? {});
}

export class SnowMeshDesc extends MeshDesc<
  SnowMeshConfig,
  SnowMeshUpdate,
  SnowMesh
> {
  private config: SnowMeshConfig;

  constructor(view: ThreeView, ctx: ViewContext, config: SnowMeshConfig) {
    super(view, ctx, config);
    this.config = config;
  }

  getPassKey(): "opaque" | "transparent" {
    return this._instance?.followCamera ? "transparent" : "opaque";
  }

  createMesh() {
    return createSnowMesh(this.config.snow);
  }

  onUpdateConfig(updates: SnowMeshUpdate): void {
    if (this.config.snow && updates.snow && this._instance) {
      Object.assign(this.config.snow, updates.snow);
      this._instance.updateConfig(updates.snow);
      this.emit("needsUpdate");
    }

    super.onUpdateConfig(updates);
  }

  update(time: number): void {
    this._instance?.update(time, this.view.camera.raw);
  }

  protected disposeMesh(): void {
    if (this._instance) {
      this._instance.dispose();
      this._instance = undefined;
    }
  }
}
