import type { MovingObjectSampleSet } from "@navaramap/three";
import EvaluateFragment from "@shaders/glsl/movingObjectEvaluate.frag.glsl";
import EvaluateVertex from "@shaders/glsl/movingObjectEvaluate.vert.glsl";
import {
  BufferAttribute,
  BufferGeometry,
  OrthographicCamera,
  DataTexture,
  FloatType,
  GLSL3,
  Mesh,
  NearestFilter,
  RawShaderMaterial,
  RGBAFormat,
  Scene,
  WebGLRenderTarget,
  type Texture,
  type WebGLRenderer,
} from "three";

/** Texels per row of the sample, record and state textures. */
export const MOVING_OBJECT_TEXTURE_WIDTH = 4096;
/** RGBA texels per sample in `sampleTexels`. */
const SAMPLE_TEXELS = 3;
/** RGBA texels per object in `recordTexels`. */
const RECORD_TEXELS = 2;

/** Uniforms every material drawing moving objects binds. */
export type MovingObjectUniforms = {
  nvr_moSamples: { value: Texture | null };
  nvr_moRecords: { value: Texture | null };
  /** Seconds since the epoch: the f32 high half and the rest. */
  nvr_moTimeHigh: { value: number };
  nvr_moTimeLow: { value: number };
  nvr_moOne: { value: number };
  nvr_moState0: { value: Texture | null };
  nvr_moState1: { value: Texture | null };
};

/** Rows of a texture holding `texels` texels, `width` per row. */
export function textureRows(texels: number, width: number): number {
  return Math.max(1, Math.ceil(texels / width));
}

/**
 * Defines of a shader that reads moving objects: the search depth, and
 * `NVR_MO_DIRECT` when the state is evaluated per vertex instead of read
 * from the evaluation targets.
 */
export function movingObjectDefines(
  set: MovingObjectSampleSet,
  direct: boolean,
): Record<string, number> {
  const defines: Record<string, number> = {
    NVR_MO_SEARCH_STEPS:
      Math.ceil(Math.log2(Math.max(2, set.maxSampleCount))) + 1,
  };
  if (direct) defines.NVR_MO_DIRECT = 1;
  return defines;
}

/** Program cache key suffix: every define of {@link movingObjectDefines}. */
export function movingObjectCacheKey(defines: Record<string, number>): string {
  return Object.entries(defines)
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join("|");
}

function floatTexture(
  data: Float32Array,
  texels: number,
  width: number,
): DataTexture {
  const w = Math.min(width, Math.max(1, texels));
  const h = textureRows(texels, w);
  const padded = new Float32Array(w * h * 4);
  padded.set(data.subarray(0, texels * 4));
  const texture = new DataTexture(padded, w, h, RGBAFormat, FloatType);
  texture.minFilter = NearestFilter;
  texture.magFilter = NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

/**
 * The sample and record textures of a sample set, and the evaluation pass
 * that writes each object's state for the current time into two float
 * targets, one texel per object. Without float render targets
 * (`EXT_color_buffer_float`) there is no pass: readers evaluate per vertex.
 */
export class MovingObjectEvaluation {
  readonly uniforms: MovingObjectUniforms;
  readonly direct: boolean;
  private target?: WebGLRenderTarget;
  private scene?: Scene;
  private camera = new OrthographicCamera();
  private material?: RawShaderMaterial;
  private stale = true;

  constructor(
    readonly set: MovingObjectSampleSet,
    renderer: WebGLRenderer,
  ) {
    const maxSize = renderer.capabilities.maxTextureSize;
    const width = Math.min(MOVING_OBJECT_TEXTURE_WIDTH, maxSize);
    const rows = Math.max(
      textureRows(set.sampleCount * SAMPLE_TEXELS, width),
      textureRows(set.objectCount * RECORD_TEXELS, width),
    );
    if (rows > maxSize) {
      throw new Error(
        `sampledPositions: ${set.sampleCount} samples of ${set.objectCount} objects need ${rows} texture rows, over the limit of ${maxSize}`,
      );
    }

    this.direct = !renderer.extensions.has("EXT_color_buffer_float");
    this.uniforms = {
      nvr_moSamples: {
        value: floatTexture(
          set.sampleTexels,
          set.sampleCount * SAMPLE_TEXELS,
          width,
        ),
      },
      nvr_moRecords: {
        value: floatTexture(
          set.recordTexels,
          set.objectCount * RECORD_TEXELS,
          width,
        ),
      },
      nvr_moTimeHigh: { value: 0 },
      nvr_moTimeLow: { value: 0 },
      nvr_moOne: { value: 1 },
      nvr_moState0: { value: null },
      nvr_moState1: { value: null },
    };
    if (this.direct) return;

    const targetWidth = Math.min(width, Math.max(1, set.objectCount));
    this.target = new WebGLRenderTarget(
      targetWidth,
      textureRows(set.objectCount, targetWidth),
      {
        count: 2,
        type: FloatType,
        format: RGBAFormat,
        minFilter: NearestFilter,
        magFilter: NearestFilter,
        depthBuffer: false,
        generateMipmaps: false,
      },
    );
    this.uniforms.nvr_moState0.value = this.target.textures[0];
    this.uniforms.nvr_moState1.value = this.target.textures[1];

    this.material = new RawShaderMaterial({
      glslVersion: GLSL3,
      vertexShader: EvaluateVertex,
      fragmentShader: EvaluateFragment,
      defines: movingObjectDefines(set, false),
      uniforms: {
        ...this.uniforms,
        nvr_moObjectCount: { value: set.objectCount },
        nvr_moTargetWidth: { value: targetWidth },
      },
      depthTest: false,
      depthWrite: false,
    });
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3),
    );
    const triangle = new Mesh(geometry, this.material);
    triangle.frustumCulled = false;
    this.scene = new Scene();
    this.scene.add(triangle);
  }

  /** Shows `timeMs` (Unix ms): seconds since the set's epoch, split in two f32 halves. */
  setTime(timeMs: number): void {
    const t = (timeMs - this.set.epochMs) / 1000;
    const high = Math.fround(t);
    const low = Math.fround(t - high);
    const { nvr_moTimeHigh, nvr_moTimeLow } = this.uniforms;
    if (high === nvr_moTimeHigh.value && low === nvr_moTimeLow.value) return;
    nvr_moTimeHigh.value = high;
    nvr_moTimeLow.value = low;
    this.stale = true;
  }

  /** Writes the state for the current time, once per change of time. */
  render(renderer: WebGLRenderer): void {
    if (!this.stale || !this.target || !this.scene) return;
    this.stale = false;
    const previous = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    renderer.render(this.scene, this.camera);
    renderer.setRenderTarget(previous);
  }

  dispose(): void {
    this.uniforms.nvr_moSamples.value?.dispose();
    this.uniforms.nvr_moRecords.value?.dispose();
    this.target?.dispose();
    this.material?.dispose();
    for (const child of this.scene?.children ?? []) {
      (child as Mesh).geometry.dispose();
    }
  }
}
