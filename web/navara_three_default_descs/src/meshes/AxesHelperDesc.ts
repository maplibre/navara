import type ThreeView from "@navaramap/three";
import { MeshDesc, type MeshConfig, type ViewContext } from "@navaramap/three";
import { AxesHelper } from "three";

type Description = {
  axesHelper?: {
    size?: number;
  };
};

export type AxesHelperConfig = MeshConfig & Description;

export type AxesHelperUpdate = Pick<MeshConfig, "position" | "visible"> &
  Description;

/** What an axes helper draws, from its `axesHelper` options. */
export function createAxesHelper(
  axesHelper: Description["axesHelper"],
): AxesHelper {
  return new AxesHelper(axesHelper?.size ?? 5);
}

export class AxesHelperDesc extends MeshDesc<
  AxesHelperConfig,
  AxesHelperUpdate,
  AxesHelper
> {
  private config: AxesHelperConfig;

  constructor(view: ThreeView, ctx: ViewContext, config: AxesHelperConfig) {
    super(view, ctx, config);
    this.config = config;
  }

  createMesh(): AxesHelper {
    return createAxesHelper(this.config.axesHelper);
  }

  onUpdateConfig(updates: AxesHelperUpdate): void {
    if (updates.axesHelper && this._instance) {
      if (updates.axesHelper.size !== undefined) {
        // AxesHelper doesn't support dynamic size updates, would need to recreate
        this.recreate();
      }
    }

    super.onUpdateConfig(updates);
  }

  private recreate(): void {
    if (this._instance) {
      this.onDestroy();
      this.onCreate();
    }
  }

  protected disposeMesh(): void {
    if (this._instance) {
      this._instance.dispose();
      this._instance = undefined;
    }
  }
}
