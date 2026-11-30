import { Effect, type EffectOptions } from "@navaramap/three";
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
  nvrCameraNear: new Uniform(1),
  nvrCameraFar: new Uniform(1),
  nvrInverseProjection: new Uniform(new Matrix4()),
});

class UnderwaterFogPostEffect extends PostProcessingEffect {
  readonly u: ReturnType<typeof createUniforms>;
  // `camera` is taken by the postprocessing base class.
  private readonly viewCamera: PerspectiveCamera;

  constructor(camera: PerspectiveCamera) {
    const u = createUniforms();
    super("UnderwaterFogEffect", fragmentShader, {
      blendFunction: BlendFunction.NORMAL,
      uniforms: new Map(Object.entries(u)),
    });
    this.u = u;
    this.viewCamera = camera;
  }

  update(
    renderer: WebGLRenderer,
    inputBuffer: WebGLRenderTarget,
    deltaTime: number,
  ): void {
    const camera = this.viewCamera;
    this.u.nvrCameraNear.value = camera.near;
    this.u.nvrCameraFar.value = camera.far;
    this.u.nvrInverseProjection.value.copy(camera.projectionMatrixInverse);
    super.update(renderer, inputBuffer, deltaTime);
  }
}

// A column thinner than this keeps the densities finite.
const MIN_COLUMN = 0.01;

/** The pass; written every frame by the desc, which owns the options. */
export class UnderwaterFog extends Effect<UnderwaterFogPostEffect> {
  constructor(camera: PerspectiveCamera, options?: EffectOptions) {
    super(camera, new UnderwaterFogPostEffect(camera), options);
  }

  /**
   * The water surface and the map surface as heights above the camera, in
   * meters. Turns the per-column strengths into densities per meter.
   */
  apply(
    o: ResolvedUnderwaterFogOptions,
    surface: number,
    ground: number,
  ): void {
    const u = this.rawEffect.u;
    const column = Math.max(surface - ground, MIN_COLUMN);
    const falloff = o.waterFalloff;
    // The density at the map surface whose profile integrates to the
    // strength over the column.
    const profile = falloff > 1e-6 ? falloff / (1 - Math.exp(-falloff)) : 1;
    u.nvrSurface.value = surface;
    u.nvrGround.value = ground;
    u.nvrBottomTop.value = ground + o.bottomRatio * column;
    u.nvrWaterDensity.value
      .copy(o.waterStrength)
      .multiplyScalar(profile / column);
    u.nvrFalloff.value = falloff / column;
    u.nvrBottomDensity.value =
      o.bottomRatio > 0 ? o.bottomStrength / (o.bottomRatio * column) : 0;
    u.nvrColor.value.copy(o.color.raw);
    u.nvrBottomColor.value.copy((o.bottomColor ?? o.color).raw);
    u.nvrSunIntensity.value = o.sunIntensity;
    // Henyey-Greenstein is singular at |g| = 1.
    u.nvrPhaseG.value = MathUtils.clamp(o.phaseG, -0.99, 0.99);
  }

  /** Re-pointed every frame: a G-buffer change rebuilds the depth texture. */
  setDepthBuffer(texture: Texture | undefined): void {
    this.rawEffect.u.nvrDepth.value = texture ?? null;
  }

  /** Geodetic up at the camera, in view space. */
  setUpDirection(up: Vector3): void {
    this.rawEffect.u.nvrUp.value.copy(up);
  }

  /** Direction toward the sun in view space. */
  setSunDirection(direction: Vector3): void {
    this.rawEffect.u.nvrSunDirection.value.copy(direction);
  }
}
