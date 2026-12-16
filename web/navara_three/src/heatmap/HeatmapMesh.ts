import type { PointMesh as NavaraPointMesh } from "@navaramap/engine";
import { encodePosition } from "@navaramap/engine-api";
import { RTE_ONE_UNIFORM } from "@navaramap/three-api";
import heatmapKernelFragmentShader from "@shaders/glsl/heatmapKernel.frag.glsl";
import heatmapKernelVertexShader from "@shaders/glsl/heatmapKernel.vert.glsl";
import {
  CustomBlending,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  OneFactor,
  PlaneGeometry,
  ShaderMaterial,
  Vector3,
} from "three";

import {
  getBatchTransitionTimeUniform,
  registerBatchedMaterial,
  type BatchTextureSupport,
} from "../batchTexture";
import type { EventContext } from "../event/context";
import { BatchedFeatureMesh } from "../mesh/batchedFeature";
import { buildBatchIndexMap } from "../mesh/batchIndexMap";
import { GEOMETRY_TYPES } from "../mesh/constants";
import {
  extractPointPositions,
  type PositionsInfo,
} from "../mesh/sprite/instancedSprite";

import type { HeatmapLayers } from "./HeatmapLayers";

/** The batch texture attributes a heatmap kernel reads: `size` is its radius. */
export const HEATMAP_BATCH_SUPPORT: BatchTextureSupport = {
  scalars: ["size", "weight"],
  vec3s: [],
  transitions: [],
};

/** The layer-level heatmap values of a point mesh event. */
type HeatmapValues = NonNullable<NavaraPointMesh["heatmap"]>;

/**
 * The kernels of one heatmap feature set: one instance per point, drawn by
 * {@link HeatmapLayers} into its layer's density target, never into the
 * frame. Per-feature `radius` and `weight` go through the batch texture's
 * `size` and `weight` slots.
 */
export class HeatmapMesh extends BatchedFeatureMesh<
  InstancedBufferGeometry,
  ShaderMaterial
> {
  /** Kernels are the layer's points; evaluators see them as such. */
  readonly geometryType = GEOMETRY_TYPES.Point;
  private _active = true;
  private _shown = true;
  private _rte = false;

  constructor(
    private readonly ctx: EventContext,
    private readonly heatmapLayers: HeatmapLayers,
    readonly layerId: string,
  ) {
    super(new InstancedBufferGeometry(), new ShaderMaterial());
    this.frustumCulled = false;
  }

  _init(m: NavaraPointMesh): void {
    const heatmap = m.heatmap;
    const positions = extractPointPositions(this.ctx.buf, m);
    if (!heatmap || !positions) {
      heatmap?.free();
      return;
    }
    this._rte = positions.RTE;
    this.batchLength = m.batch_length;
    this.geometry = this._initGeometry(positions, m);
    this.material = this._initMaterial(positions, m);
    this._applyValues(heatmap);
    this.setActive(m.active);
  }

  _update(m: NavaraPointMesh): void {
    const heatmap = m.heatmap;
    if (heatmap) this._applyValues(heatmap);
    const positions = extractPointPositions(this.ctx.buf, m);
    if (positions) this._writePositions(positions);
    this.setActive(m.active);
  }

  setActive(active: boolean): void {
    this._active = active;
    this.visible = this._active && this._shown;
  }

  _getBatchTextureSupport(): BatchTextureSupport {
    return HEATMAP_BATCH_SUPPORT;
  }

  // Kernels are not pickable: they draw into a density, not the frame.
  onBeforePicking(): void {}

  onAfterPicking(): void {}

  /** Takes the layer-level values of the event, freeing its wasm copy. */
  private _applyValues(heatmap: HeatmapValues): void {
    const uniforms = this.material.uniforms;
    uniforms.uRadius.value = Math.max(heatmap.radius ?? 30, 0);
    uniforms.uWeight.value = Math.max(heatmap.weight ?? 1, 0);
    uniforms.uIntensity.value = Math.max(heatmap.intensity ?? 1, 0);
    this._shown = heatmap.show ?? true;
    this.heatmapLayers.setOpacity(
      this.layerId,
      Math.min(Math.max(heatmap.opacity ?? 1, 0), 1),
    );
    heatmap.free();
    this.visible = this._active && this._shown;
    this.needsUpdate();
  }

  private _initGeometry(
    positions: PositionsInfo,
    m: NavaraPointMesh,
  ): InstancedBufferGeometry {
    // Own quad buffers: removing a feature disposes its geometry's buffers.
    const quad = new PlaneGeometry(1, 1);
    const geometry = new InstancedBufferGeometry();
    geometry.index = quad.index;
    geometry.setAttribute("position", quad.getAttribute("position"));
    geometry.instanceCount = positions.nPositions;

    // Per-instance feature index for the batch texture: a feature owns one
    // kernel per point (MultiPoint, vertices of lines and polygons).
    const batchIndexData = m.geometry.batch_index?.data;
    const built = buildBatchIndexMap(
      batchIndexData !== undefined ? this.ctx.buf.u32(batchIndexData) : null,
    );
    let batchIndex = built?.perInstance;
    if (!batchIndex) {
      batchIndex = new Float32Array(positions.nPositions);
      for (let i = 0; i < batchIndex.length; i++) batchIndex[i] = i;
    }
    geometry.setAttribute(
      "_batchid",
      new InstancedBufferAttribute(batchIndex, 1),
    );

    if (positions.RTE) {
      const { high, low } = positions.position as {
        high: Float32Array;
        low: Float32Array;
      };
      geometry.setAttribute(
        "instancePositionHIGH",
        new InstancedBufferAttribute(high, positions.positionSize),
      );
      geometry.setAttribute(
        "instancePositionLOW",
        new InstancedBufferAttribute(low, positions.positionSize),
      );
    } else {
      geometry.setAttribute(
        "instancePosition",
        new InstancedBufferAttribute(
          positions.position as Float32Array,
          positions.positionSize,
        ),
      );
    }
    return geometry;
  }

  private _writePositions(positions: PositionsInfo): void {
    if (positions.RTE !== this._rte) return;
    const names = positions.RTE
      ? (["instancePositionHIGH", "instancePositionLOW"] as const)
      : (["instancePosition"] as const);
    const arrays = positions.RTE
      ? [
          (positions.position as { high: Float32Array }).high,
          (positions.position as { low: Float32Array }).low,
        ]
      : [positions.position as Float32Array];
    names.forEach((name, i) => {
      const attribute = this.geometry.getAttribute(
        name,
      ) as InstancedBufferAttribute;
      if (attribute.array.length !== arrays[i].length) return;
      attribute.copyArray(arrays[i]);
      attribute.needsUpdate = true;
    });
    this.needsUpdate();
  }

  private _initMaterial(
    positions: PositionsInfo,
    m: NavaraPointMesh,
  ): ShaderMaterial {
    const frame = this.heatmapLayers.uniforms;
    const rtcCenter = new Vector3(
      m.transform.tx,
      m.transform.ty,
      m.transform.tz,
    );
    const material = new ShaderMaterial({
      vertexShader: heatmapKernelVertexShader,
      fragmentShader: heatmapKernelFragmentShader,
      uniforms: {
        uRadius: { value: 30 },
        uWeight: { value: 1 },
        uIntensity: { value: 1 },
        uViewportHeight: frame.uViewportHeight,
        uLogDepthBufFC: frame.uLogDepthBufFC,
        tGlobeDepth: frame.tGlobeDepth,
        uCenterDepth: frame.uCenterDepth,
        nvrHorizonMinHeight: this.ctx.viewContext.getHorizonMinHeightUniform(),
        uEyeRTEHigh: { value: new Vector3() },
        uEyeRTELow: { value: new Vector3() },
        // Load-bearing 1.0: keeps the compiler from reassociating the RTE
        // high/low subtraction back into absolute-ECEF f32 precision.
        u_rteOne: RTE_ONE_UNIFORM,
        uRTCCenter: { value: rtcCenter },
        uRTCCenterView: { value: new Vector3() },
        batchDataTexture: { value: null },
        nvr_transitionTime: { value: 0 },
      },
      // Kernels add up: the density is their sum (MapLibre's ONE, ONE).
      blending: CustomBlending,
      blendSrc: OneFactor,
      blendDst: OneFactor,
      blendSrcAlpha: OneFactor,
      blendDstAlpha: OneFactor,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    material.userData.defines = positions.RTE ? { USE_RTE: true } : {};
    material.customProgramCacheKey = () =>
      `nvr-heatmap-kernel:${positions.RTE ? "rte" : "rtc"}`;
    material.onBeforeCompile = (shader) => {
      shader.defines = {
        ...shader.defines,
        ...(material.userData.defines as Record<string, boolean>),
      };
    };
    material.onBeforeRender = (_renderer, _scene, camera) => {
      if (positions.RTE) {
        const encoded = encodePosition(
          camera.position.x,
          camera.position.y,
          camera.position.z,
        );
        material.uniforms.uEyeRTEHigh.value.set(
          encoded.high.x,
          encoded.high.y,
          encoded.high.z,
        );
        material.uniforms.uEyeRTELow.value.set(
          encoded.low.x,
          encoded.low.y,
          encoded.low.z,
        );
      } else {
        material.uniforms.uRTCCenterView.value
          .copy(rtcCenter)
          .applyMatrix4(camera.matrixWorldInverse);
      }
    };

    // Registered after customProgramCacheKey, so the batch defines join the
    // key (see registerBatchedMaterial).
    material.uniforms.batchDataTexture = registerBatchedMaterial(
      material,
      { ...this._getBatchTextureSupport(), batchLength: this.batchLength ?? 0 },
      this.ctx.viewContext.getRenderer(),
    );
    const transitionTime = getBatchTransitionTimeUniform(material);
    if (transitionTime) material.uniforms.nvr_transitionTime = transitionTime;
    return material;
  }
}
