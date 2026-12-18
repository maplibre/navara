import heatmapColorFragmentShader from "@shaders/glsl/heatmapColor.frag.glsl";
import postprocessingCommonVertexShader from "@shaders/glsl/postprocessingCommon.vert.glsl";
import {
  Color,
  CustomBlending,
  type DataTexture,
  HalfFloatType,
  LinearFilter,
  Mesh,
  OneFactor,
  OneMinusSrcAlphaFactor,
  OrthographicCamera,
  PlaneGeometry,
  RedFormat,
  RGBAFormat,
  Scene,
  ShaderMaterial,
  type Camera,
  type Texture,
  UnsignedByteType,
  Vector2,
  WebGLRenderTarget,
  type WebGLRenderer,
} from "three";

import { createHeatmapRampTexture } from "./colorRamp";

/**
 * The density target is this many times smaller than the frame on each axis,
 * as MapLibre's: kernels are smooth, so the color pass upsamples it without
 * visible loss.
 */
export const HEATMAP_DENSITY_DOWNSCALE = 4;

/** Uniforms every kernel material of a view shares, set once per frame. */
export type HeatmapFrameUniforms = {
  /** Height of the view in CSS pixels, which `radius` counts. */
  uViewportHeight: { value: number };
  uLogDepthBufFC: { value: number };
  tGlobeDepth: { value: Texture | null };
  /**
   * Distance in meters from the camera to the point it looks at, which sizes
   * every kernel's radius as MapLibre's zoom does; 0 until known.
   */
  uCenterDepth: { value: number };
};

type HeatmapLayer = {
  /** The layer's kernel meshes; a mesh leaves it when its feature is removed. */
  scene: Scene;
  colorMap: Float32Array | undefined;
  ramp: DataTexture | undefined;
  opacity: number;
  density: WebGLRenderTarget | undefined;
};

const _clearColor = new Color();
const _size = new Vector2();

/**
 * The heatmap layers of a view: each layer's kernel meshes, color ramp and
 * density target. Each frame, every layer with a shown kernel adds its
 * kernels into its density target and colors it over the frame, in layer
 * order (MapLibre's offscreen and translucent heatmap passes).
 */
export class HeatmapLayers {
  private layers = new Map<string, HeatmapLayer>();
  private floatDensity: boolean | undefined;
  private readonly colorMaterial = new ShaderMaterial({
    vertexShader: postprocessingCommonVertexShader,
    fragmentShader: heatmapColorFragmentShader,
    uniforms: {
      tDensity: { value: null },
      tColorRamp: { value: null },
      uOpacity: { value: 1 },
      tGlobeDepth: { value: null },
      uClipToGlobe: { value: false },
    },
    // The ramp is premultiplied.
    blending: CustomBlending,
    blendSrc: OneFactor,
    blendDst: OneMinusSrcAlphaFactor,
    blendSrcAlpha: OneFactor,
    blendDstAlpha: OneMinusSrcAlphaFactor,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  private readonly quad = new Mesh(new PlaneGeometry(2, 2), this.colorMaterial);
  private readonly quadScene = new Scene().add(this.quad);
  private readonly quadCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);

  readonly uniforms: HeatmapFrameUniforms = {
    uViewportHeight: { value: 1 },
    uLogDepthBufFC: { value: 1 },
    tGlobeDepth: { value: null },
    uCenterDepth: { value: 0 },
  };

  constructor(
    /** Draw order of a layer; lower draws first. */
    private readonly layerOrder: (layerId: string) => number,
    /**
     * Distance to the point the camera looks at, as zooms change it (the
     * engine's `getCameraTargetDistance`); `undefined` when none is known.
     */
    private readonly cameraTargetDistance: () => number | undefined = () =>
      undefined,
  ) {
    this.quad.frustumCulled = false;
  }

  /** The scene holding the kernel meshes of `layerId`. */
  scene(layerId: string): Scene {
    return this.layer(layerId).scene;
  }

  /** Sets the layer's color ramp; `undefined` is MapLibre's default ramp. */
  setColorMap(layerId: string, colorMap: Float32Array | undefined): void {
    const layer = this.layer(layerId);
    layer.colorMap = colorMap;
    layer.ramp?.dispose();
    layer.ramp = undefined;
  }

  /** The layer's current color ramp, `undefined` for the default one. */
  getColorMap(layerId: string): Float32Array | undefined {
    return this.layers.get(layerId)?.colorMap;
  }

  setOpacity(layerId: string, opacity: number): void {
    this.layer(layerId).opacity = opacity;
  }

  /** Releases the layer's GPU resources; its meshes are removed with their features. */
  removeLayer(layerId: string): void {
    const layer = this.layers.get(layerId);
    if (!layer) return;
    layer.ramp?.dispose();
    layer.density?.dispose();
    this.layers.delete(layerId);
  }

  /** Whether any layer has a kernel mesh to draw. */
  get hasVisibleLayers(): boolean {
    for (const layer of this.layers.values()) {
      if (isShown(layer)) return true;
    }
    return false;
  }

  /**
   * Draws every heatmap layer over `target`: adds the kernels into the
   * layer's density, then colors the density over the frame.
   */
  render(
    renderer: WebGLRenderer,
    camera: Camera,
    target: WebGLRenderTarget,
    globeDepth: Texture | null,
    far: number,
  ): void {
    const shown = [...this.layers.entries()].filter(([, layer]) =>
      isShown(layer),
    );
    if (shown.length === 0) return;
    this.uniforms.uViewportHeight.value = Math.max(
      renderer.getSize(_size).y,
      1,
    );
    // Without a distance (no settled measurement met a surface, or a zoom
    // carried the camera past it) the last one stays.
    this.uniforms.uCenterDepth.value =
      this.cameraTargetDistance() ?? this.uniforms.uCenterDepth.value;
    this.uniforms.uLogDepthBufFC.value = 2.0 / (Math.log(far + 1.0) / Math.LN2);
    this.uniforms.tGlobeDepth.value = globeDepth;
    this.colorMaterial.uniforms.tGlobeDepth.value = globeDepth;
    this.colorMaterial.uniforms.uClipToGlobe.value = globeDepth !== null;

    shown.sort(([a], [b]) => this.layerOrder(a) - this.layerOrder(b));

    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;
    const previousClearAlpha = renderer.getClearAlpha();
    renderer.getClearColor(_clearColor);
    renderer.autoClear = false;
    try {
      const width = Math.max(
        1,
        Math.floor(target.width / HEATMAP_DENSITY_DOWNSCALE),
      );
      const height = Math.max(
        1,
        Math.floor(target.height / HEATMAP_DENSITY_DOWNSCALE),
      );
      for (const [, layer] of shown) {
        const density = this.densityTarget(renderer, layer, width, height);
        renderer.setRenderTarget(density);
        renderer.setClearColor(0x000000, 0);
        renderer.clear(true, false, false);
        renderer.render(layer.scene, camera);

        layer.ramp ??= createHeatmapRampTexture(layer.colorMap);
        this.colorMaterial.uniforms.tDensity.value = density.texture;
        this.colorMaterial.uniforms.tColorRamp.value = layer.ramp;
        this.colorMaterial.uniforms.uOpacity.value = layer.opacity;
        renderer.setRenderTarget(target);
        renderer.render(this.quadScene, this.quadCamera);
      }
    } finally {
      renderer.setRenderTarget(previousTarget);
      renderer.setClearColor(_clearColor, previousClearAlpha);
      renderer.autoClear = previousAutoClear;
    }
  }

  dispose(): void {
    for (const id of [...this.layers.keys()]) this.removeLayer(id);
    this.colorMaterial.dispose();
    this.quad.geometry.dispose();
  }

  private layer(layerId: string): HeatmapLayer {
    let layer = this.layers.get(layerId);
    if (!layer) {
      layer = {
        scene: new Scene(),
        colorMap: undefined,
        ramp: undefined,
        opacity: 1,
        density: undefined,
      };
      this.layers.set(layerId, layer);
    }
    return layer;
  }

  /**
   * The layer's density target at `width` x `height`. Half float where the
   * GPU can blend into it, as MapLibre's; otherwise 8 bits, which clips the
   * density at 1 like MapLibre's fallback.
   */
  private densityTarget(
    renderer: WebGLRenderer,
    layer: HeatmapLayer,
    width: number,
    height: number,
  ): WebGLRenderTarget {
    this.floatDensity ??=
      renderer.extensions.has("EXT_color_buffer_float") ||
      renderer.extensions.has("EXT_color_buffer_half_float");
    if (!layer.density) {
      layer.density = new WebGLRenderTarget(width, height, {
        type: this.floatDensity ? HalfFloatType : UnsignedByteType,
        format: this.floatDensity ? RedFormat : RGBAFormat,
        minFilter: LinearFilter,
        magFilter: LinearFilter,
        depthBuffer: false,
        generateMipmaps: false,
      });
    } else if (
      layer.density.width !== width ||
      layer.density.height !== height
    ) {
      layer.density.setSize(width, height);
    }
    return layer.density;
  }
}

function isShown(layer: HeatmapLayer): boolean {
  return layer.scene.children.some((mesh) => mesh.visible);
}
