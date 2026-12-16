import { Pass } from "postprocessing";
import type {
  PerspectiveCamera,
  Texture,
  WebGLRenderer,
  WebGLRenderTarget,
} from "three";

import {
  EffectDesc,
  type EffectConfig,
  type EffectUpdate,
} from "../../core/EffectDesc";
import type { HeatmapLayers } from "../../heatmap/HeatmapLayers";

type Description = {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  heatmap?: {};
};

export type HeatmapPassConfig = Description & EffectConfig;

export type HeatmapPassUpdate = Description & EffectUpdate;

/** Draws the view's heatmap layers over the frame (see {@link HeatmapLayers}). */
class HeatmapPass extends Pass {
  constructor(
    private readonly layers: HeatmapLayers,
    private readonly viewCamera: PerspectiveCamera,
    private readonly globeDepth: { value?: Texture | null },
  ) {
    super("HeatmapPass");
    this.needsSwap = false;
  }

  get visible() {
    return this.enabled;
  }

  set visible(v: boolean) {
    this.enabled = v;
  }

  render(renderer: WebGLRenderer, inputBuffer: WebGLRenderTarget): void {
    this.layers.render(
      renderer,
      this.viewCamera,
      inputBuffer,
      this.globeDepth.value ?? null,
      this.viewCamera.far,
    );
  }
}

/**
 * The built-in pass of heatmap layers. It runs after the G-buffer pass,
 * whose globe depth copy hides kernels behind the terrain, and before the
 * `transparent` scene, so a heatmap is drawn over every G-buffer layer
 * whatever their order in the style.
 */
export class HeatmapEffectDesc extends EffectDesc<
  HeatmapPassConfig,
  HeatmapPassUpdate,
  HeatmapPass
> {
  static key = "heatmap";
  static insertAfter = ["mrt"];
  static insertBefore = ["transparent"];

  createPass(): HeatmapPass {
    const layers = this.ctx._heatmaps;
    if (!layers)
      throw new Error("HeatmapEffectDesc: the view has no heatmap layers");
    return new HeatmapPass(
      layers,
      this.view.camera.raw as PerspectiveCamera,
      this.ctx.getGlobeDepthTextureUniform(),
    );
  }
}
