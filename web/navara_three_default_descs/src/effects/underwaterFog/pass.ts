import type { MRTPassEffectDesc } from "@navaramap/three";
import DepthConventionChunk from "@shaders/glsl/chunks/depth_convention.glsl?raw";
import ViewPositionFromDepthChunk from "@shaders/glsl/chunks/view_position_from_depth.glsl?raw";
import UnderwaterFogFragment from "@shaders/glsl/underwaterFog.frag.glsl?raw";
import { depth as DepthChunk } from "@takram/three-geospatial/shaders";
import { BlendFunction, Effect as PostProcessingEffect } from "postprocessing";
import {
  Color as ThreeColor,
  MathUtils,
  Matrix4,
  Uniform,
  Vector3,
  type PerspectiveCamera,
  type Texture,
  type WebGLRenderer,
  type WebGLRenderTarget,
} from "three";

import type { ResolvedUnderwaterFogOptions } from "./options";

const fragmentShader = /* glsl */ `
${DepthConventionChunk}
${DepthChunk}
${ViewPositionFromDepthChunk}
${UnderwaterFogFragment}
`;

// Keyed by the GLSL names; the shader comments describe each.
const createUniforms = () => ({
  nvrDepth: new Uniform<Texture | null>(null),
  nvrUp: new Uniform(new Vector3(0, 1, 0)),
  nvrSurface: new Uniform(0),
  nvrGround: new Uniform(0),
  nvrBottomTop: new Uniform(0),
  nvrWaterDensity: new Uniform(new Vector3()),
  nvrFalloff: new Uniform(0),
  nvrBottomDensity: new Uniform(0),
  nvrColor: new Uniform(new ThreeColor()),
  nvrBottomColor: new Uniform(new ThreeColor()),
  nvrSunDirection: new Uniform(new Vector3(0, 1, 0)),
  nvrSunIntensity: new Uniform(0),
  nvrPhaseG: new Uniform(0),
  nvrDaylight: new Uniform(0),
  nvrCameraNear: new Uniform(1),
  nvrCameraFar: new Uniform(1),
  nvrInverseProjection: new Uniform(new Matrix4()),
});

// A column thinner than this keeps the densities finite.
const MIN_COLUMN = 0.01;

/** The effect; written every frame by the desc, which owns the options. */
export class UnderwaterFogPostEffect extends PostProcessingEffect {
  // The same uniforms as postprocessing's `uniforms`, typed by name.
  readonly typedUniforms: ReturnType<typeof createUniforms>;
  // `camera` is taken by the postprocessing base class.
  private readonly viewCamera: PerspectiveCamera;
  private readonly mrt: MRTPassEffectDesc;

  constructor(camera: PerspectiveCamera, mrt: MRTPassEffectDesc) {
    const uniforms = createUniforms();
    super("UnderwaterFogEffect", fragmentShader, {
      blendFunction: BlendFunction.NORMAL,
      uniforms: new Map(Object.entries(uniforms)),
    });
    this.typedUniforms = uniforms;
    this.viewCamera = camera;
    this.mrt = mrt;
  }

  update(
    renderer: WebGLRenderer,
    inputBuffer: WebGLRenderTarget,
    deltaTime: number,
  ): void {
    const { typedUniforms: uniforms, viewCamera: camera } = this;
    uniforms.nvrCameraNear.value = camera.near;
    uniforms.nvrCameraFar.value = camera.far;
    uniforms.nvrInverseProjection.value.copy(camera.projectionMatrixInverse);
    // Re-pointed every frame: a G-buffer change rebuilds the depth texture.
    uniforms.nvrDepth.value = this.mrt.depthBuffer ?? null;
    super.update(renderer, inputBuffer, deltaTime);
  }

  /**
   * The water surface and the map surface as heights above the camera, in
   * meters. Turns the per-column strengths into densities per meter.
   */
  setWaterColumn(
    options: ResolvedUnderwaterFogOptions,
    surfaceAboveCamera: number,
    groundAboveCamera: number,
  ): void {
    const uniforms = this.typedUniforms;
    const column = Math.max(surfaceAboveCamera - groundAboveCamera, MIN_COLUMN);
    // Only thinning toward the surface is modelled.
    const falloff = Math.max(options.waterFalloff, 0);
    // The density at the map surface whose profile integrates to the
    // strength over the column.
    const profile = falloff > 1e-6 ? falloff / (1 - Math.exp(-falloff)) : 1;
    // Kept within the water, as the shader assumes; a column under
    // MIN_COLUMN would otherwise lift it over the surface.
    const bottomRatio = MathUtils.clamp(options.bottomRatio, 0, 1);
    uniforms.nvrSurface.value = surfaceAboveCamera;
    uniforms.nvrGround.value = groundAboveCamera;
    const bottomTop = Math.min(
      groundAboveCamera + bottomRatio * column,
      surfaceAboveCamera,
    );
    const bottomThickness = bottomTop - groundAboveCamera;
    uniforms.nvrBottomTop.value = bottomTop;
    uniforms.nvrWaterDensity.value
      .copy(options.waterStrength)
      .multiplyScalar(profile / column);
    uniforms.nvrFalloff.value = falloff / column;
    uniforms.nvrBottomDensity.value =
      bottomThickness > 0 ? options.bottomStrength / bottomThickness : 0;
    uniforms.nvrColor.value.copy(options.color.raw);
    uniforms.nvrBottomColor.value.copy(
      (options.bottomColor ?? options.color).raw,
    );
    uniforms.nvrSunIntensity.value = options.sunIntensity;
    // Henyey-Greenstein is singular at |g| = 1.
    uniforms.nvrPhaseG.value = MathUtils.clamp(options.phaseG, -0.99, 0.99);
  }

  /** Geodetic up at the camera, in view space. */
  setUpDirection(up: Vector3): void {
    this.typedUniforms.nvrUp.value.copy(up);
  }

  /**
   * Direction toward the sun in view space, and the sine of its elevation,
   * 0 at and below the horizon.
   */
  setSun(direction: Vector3, daylight: number): void {
    this.typedUniforms.nvrSunDirection.value.copy(direction);
    this.typedUniforms.nvrDaylight.value = daylight;
  }
}
