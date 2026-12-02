import {
  PolygonMesh as NavaraPolygonMesh,
  PolygonMaterial,
} from "@navaramap/engine";
import {
  BufferAttribute,
  BufferGeometry,
  Color as ThreeColor,
  MeshBasicMaterial,
  MeshLambertMaterial,
  Sphere,
  SphereGeometry,
  Mesh as ThreeMesh,
  Vector3,
} from "three";
import invariant from "tiny-invariant";

import { PolygonOutlineMesh } from "..";
import {
  getBatchTransitionTimeUniform,
  registerBatchedMaterial,
  type BatchedAttributeName,
  POLYGON_BATCH_SUPPORT,
  type BatchTextureSupport,
  type BatchTransitionKey,
  type BatchTransitionStart,
  type BatchTransitionTiming,
  type BatchTransitionValue,
} from "../batchTexture";
import type { EventContext } from "../event/context";
import { applyLitOption, createShadowDepthMaterial } from "../material";
import type { PolygonMaterialProps } from "../material/enhancer/polygon";
import { createPolygonMaterialEnhancer } from "../material/enhancer/polygon/polygonMaterialEnhancer";
import type { DrapeBakedMesh } from "../tileTexture/types";
import { boundingSphereOfRte } from "../utils";
import type { WaterWaves } from "../water/waterState";

import {
  BatchedFeatureMesh,
  type BatchedFeatureAttributes,
} from "./batchedFeature";
import { GEOMETRY_TYPES } from "./constants";
import { DepthPrePassMesh } from "./depthPrePass";
import {
  canDrawWireframe,
  releaseGeometryArraysAfterUpload,
} from "./releaseGeometryArrays";
import { setupRTECallback } from "./rtcRteHelper";

/** Set to true to render bounding spheres as wireframe spheres for debugging. */
const DEBUG_BOUNDING_SPHERE = false;

type Attributes = BatchedFeatureAttributes<{
  position?: BufferAttribute; // Present when use_rte = false
  position_3d_high?: BufferAttribute; // Present when use_rte = true
  position_3d_low?: BufferAttribute; // Present when use_rte = true
  normal: BufferAttribute;
  scaleNormalAndCap: BufferAttribute;
  attrBatchId: BufferAttribute;
}>;

const layerColor = new ThreeColor();
/** Heights a transition writes; nothing keeps them past a call. */
const rangeValues: (number | undefined)[] = [0, 0, 0];

export class PolygonMesh
  extends BatchedFeatureMesh<BufferGeometry<Attributes>, MeshLambertMaterial>
  implements DrapeBakedMesh
{
  outline?: PolygonOutlineMesh;
  /** See {@link DrapeBakedMesh}. */
  drapeTransparent = false;

  /** Bounds of the geometry before the shader offsets its caps. */
  private _baseBoundingSphere?: Sphere;
  /**
   * Direction the caps' offsets move the bounds: the up vector at the
   * extent's center, or zero for a tile (RTC) mesh in its local frame.
   */
  private _baseUp = new Vector3();

  /** Debug wireframe mesh visualizing the bounding sphere */
  private _debugBoundingSphereMesh?: ThreeMesh;

  /** Running min/max of per-feature batch height values */
  private _minBatchHeight = 0;
  private _maxBatchHeight = 0;
  /** Running max of per-feature batch extruded height values */
  private _maxBatchExtrudedHeight = 0;

  // The layer's values, where a transition starts when a feature enters.
  private _layerColor = 0xffffff;
  private _layerEmissive = 0;
  private _layerEmissiveIntensity = 0;

  readonly ctx: EventContext;
  /** Layer ID for SelectiveEffect handling */
  private _layerId: string;

  /** Enhanced material with encapsulated state */
  private _enhancedMaterial?: ReturnType<typeof createPolygonMaterialEnhancer>;

  /** Present while `depthPrePass` applies. */
  private _depthPrePass?: DepthPrePassMesh;

  constructor(ctx: EventContext, layerId: string) {
    super(new BufferGeometry<Attributes>(), new MeshLambertMaterial());

    this.ctx = ctx;
    this._layerId = layerId;
  }

  ready() {
    return !!this._enhancedMaterial;
  }

  /**
   * Geometry type of this mesh.
   */
  readonly geometryType = GEOMETRY_TYPES.Polygon;

  init(mesh: NavaraPolygonMesh) {
    this.batchLength = mesh.batch_length;
    // Register cleanup listener first (before any potential early returns)
    // This ensures dispose() is called even if geometry initialization fails
    this.addEventListener("removedFromWorld", () => {
      this.dispose();
    });

    const { success, useRTE } = this.initGeometry(mesh);
    if (!success) {
      console.warn("PolygonMesh.init: geometry initialization failed");
      return this;
    }
    this.initMaterial(mesh, useRTE);
    this.initDepthMaterial();

    if (mesh.bounding_sphere) {
      const bs = mesh.bounding_sphere;

      // The extent's sphere lies on the ellipsoid, so the vertices' own bounds
      // add the heights of per-position-height positions.
      this._baseBoundingSphere = new Sphere(
        // If this mesh is tile based, RTC is used. In this case, this mesh is transformed through matrixWorld.
        useRTE
          ? new Vector3(bs.center_x, bs.center_y, bs.center_z)
          : new Vector3(),
        bs.radius,
      );
      this._baseUp.copy(this._baseBoundingSphere.center).normalize();
      if (this.geometry.boundingSphere) {
        this._baseBoundingSphere.union(this.geometry.boundingSphere);
      }

      this._recalculateBoundingSphere();
    }

    return this;
  }

  clone() {
    const cloned = new PolygonMesh(this.ctx, this._layerId) as this;
    cloned.geometry = this.geometry;
    cloned.material = this.material;
    cloned._enhancedMaterial = this._enhancedMaterial;
    return cloned;
  }

  private initGeometry(mesh: NavaraPolygonMesh): {
    success: boolean;
    useRTE: boolean;
  } {
    const { buf } = this.ctx;
    const g = mesh.geometry;

    // Check if RTE attributes are present
    const useRTE =
      g.position_3d_high !== undefined && g.position_3d_high.size > 0;

    const position =
      !useRTE && g.position ? buf.removeF32(g.position.data) : undefined;
    const position_3d_high =
      useRTE && g.position_3d_high
        ? buf.removeF32(g.position_3d_high.data)
        : undefined;
    const position_3d_low =
      useRTE && g.position_3d_low
        ? buf.removeF32(g.position_3d_low.data)
        : undefined;
    const normal = g.normal ? buf.removeF32(g.normal.data) : undefined;
    const scale_normal_and_cap = g.scale_normal_and_cap
      ? buf.removeF32(g.scale_normal_and_cap.data)
      : undefined;
    const indices = buf.removeU32(g.indices);
    const batchIds = g.batch_ids ? buf.removeF32(g.batch_ids.data) : undefined;
    const batchIdSize = g.batch_ids ? g.batch_ids.size : 0;
    const batchIndex = g.batch_index
      ? buf.removeU32(g.batch_index.data)
      : undefined;
    const batchIndexSize = g.batch_index ? g.batch_index.size : 0;

    if (!indices) return { success: false, useRTE: false };
    if (!useRTE && !position) return { success: false, useRTE: false };
    if (useRTE && (!position_3d_high || !position_3d_low))
      return { success: false, useRTE: false };

    const geometry = this.geometry;

    if (useRTE) {
      // RTE mode: set position_3d_high and position_3d_low
      if (
        position_3d_high &&
        position_3d_low &&
        g.position_3d_high &&
        g.position_3d_low
      ) {
        geometry.setAttribute(
          "position_3d_high",
          new BufferAttribute(position_3d_high, g.position_3d_high.size),
        );
        geometry.setAttribute(
          "position_3d_low",
          new BufferAttribute(position_3d_low, g.position_3d_low.size),
        );
      }
    } else {
      // Regular mode: set position
      if (position && g.position) {
        geometry.setAttribute(
          "position",
          new BufferAttribute(position, g.position.size),
        );
      }
    }

    if (g.normal && normal) {
      geometry.setAttribute(
        "normal",
        new BufferAttribute(normal, g.normal.size),
      );
    }
    if (g.scale_normal_and_cap && scale_normal_and_cap) {
      geometry.setAttribute(
        "scaleNormalAndCap",
        new BufferAttribute(scale_normal_and_cap, g.scale_normal_and_cap.size),
      );
    }

    if (batchIds) {
      geometry.setAttribute(
        "attrBatchId",
        new BufferAttribute(batchIds, batchIdSize),
      );
    }

    if (batchIndex) {
      this._setBatchIndex(Float32Array.from(batchIndex), batchIndexSize);
    }

    geometry.setIndex(new BufferAttribute(indices, 1));

    // Ensure a bounding sphere exists before we drop the CPU arrays. When
    // `mesh.bounding_sphere` is provided, init() widens the WASM AABB
    // (`_baseBoundingSphere`) by it; otherwise this eager compute prevents
    // Three.js from lazily calling computeBoundingSphere() on a nulled array
    // during frustum culling. Only the RTE attributes hold positions in RTE
    // mode. Batch-id attributes are consumed on the GPU (batch data texture),
    // so no other CPU read survives the first upload.
    // Drop the JS-heap copies to keep a single resident (GPU) copy — see
    // releaseGeometryArraysAfterUpload for the context-loss trade-off.
    if (position_3d_high && position_3d_low) {
      geometry.boundingSphere = boundingSphereOfRte(
        position_3d_high,
        position_3d_low,
      );
    } else {
      geometry.computeBoundingSphere();
    }
    if (!this.ctx.viewContext.retainGeometryArrays) {
      releaseGeometryArraysAfterUpload(geometry);
    }

    return { success: true, useRTE };
  }

  /**
   * Get the enhancer, throwing if not initialized.
   * @throws Error if enhancer is not initialized
   */
  private getEnhancer(): NonNullable<typeof this._enhancedMaterial> {
    if (!this._enhancedMaterial) {
      throw new Error("PolygonMesh must be initialized via init() before use");
    }
    return this._enhancedMaterial;
  }

  private initMaterial(mesh: NavaraPolygonMesh, useRTE: boolean) {
    const uniforms = this.ctx.uniforms;
    const meshMaterial = mesh.material;
    const mcolor = meshMaterial.color;

    this.castShadow = !!meshMaterial.castShadow;
    this.receiveShadow = !!meshMaterial.receiveShadow;
    applyLitOption(this.material, meshMaterial.lit);

    const isTexturized = mesh.should_be_texturized;
    const material = this.material;

    material.vertexColors = false;
    this.visible = !!meshMaterial.show;

    const uMinMaxHeights = meshMaterial.__internal__?.minMaxHeights;
    const minMaxHeight: [number, number] | undefined = uMinMaxHeights
      ? [uMinMaxHeights[0], uMinMaxHeights[1]]
      : undefined;

    // Ignored if it is cloned.
    if (!this._enhancedMaterial) {
      // Create enhanced material with encapsulated state
      const enhancer = createPolygonMaterialEnhancer(material);
      this._enhancedMaterial = enhancer;
    }
    const enhancer = this._enhancedMaterial;

    // Initialize material state with separated base and water props
    const initialProps: PolygonMaterialProps = {
      base: {
        color: mcolor,
        opacity: meshMaterial.opacity,
        transparent: meshMaterial.transparent,
        wireframe:
          !!meshMaterial.wireframe &&
          canDrawWireframe(
            this.geometry,
            this.ctx.viewContext.retainGeometryArrays,
          ),
        minMaxHeight,
        shadeSidesAsSurface: meshMaterial.shadeSidesAsSurface,
        clampToGround: meshMaterial.clampToGround,
        isTexturized,
        reflectivity: meshMaterial.reflectivity,
        roughness: meshMaterial.roughness,
        emissiveColor: meshMaterial.emissiveColor,
        emissiveIntensity: meshMaterial.emissiveIntensity,
        useRTE,
      },
      water: {
        water: meshMaterial.water,
        waveExaggeration: meshMaterial.waveExaggeration,
        waterScale: meshMaterial.waterScale,
        waveStrength: meshMaterial.waveStrength,
        waveDirection: meshMaterial.waveDirection,
        flowSpeed: meshMaterial.flowSpeed,
        shininess: meshMaterial.shininess,
        specularStrength: meshMaterial.specularStrength,
        specular: meshMaterial.specular,
        ior: meshMaterial.ior,
        getWaterState: () => uniforms.water,
      },
    };

    // Mount the enhancer
    enhancer.mount(initialProps);

    // Set up RTE if needed
    const { base } = enhancer.states();
    if (base.useRTE) {
      const { base: baseMutates } = enhancer.mutates();
      const callback = setupRTECallback(
        this,
        (modelViewMatrixRTE, cameraPositionHigh, cameraPositionLow) =>
          baseMutates.updateRteUniforms(
            modelViewMatrixRTE,
            cameraPositionHigh,
            cameraPositionLow,
            base,
          ),
      );
      this.onBeforeRender = callback;
      this.onBeforeShadow = callback;
    }

    // Set up custom program cache key based on config flags that affect shader defines
    material.customProgramCacheKey = enhancer.programCacheKey;

    // Set up onBeforeCompile using the enhancer's transformShader
    material.onBeforeCompile = enhancer.transformShader;

    this.ctx.viewContext.applyShadowMaterial(material);

    this._initBatchedMaterial();
    enhancer.update({
      base: { batchTransitionTime: getBatchTransitionTimeUniform(material) },
    });

    this._update(meshMaterial, mesh.active, isTexturized);
  }

  /**
   * Override a material that is used to generate a shadow map.
   */
  private initDepthMaterial() {
    this.customDepthMaterial = createShadowDepthMaterial(this.material);
  }

  _update(material: PolygonMaterial, active: boolean, isTexturized: boolean) {
    const enhancer = this.getEnhancer();

    // Update mesh properties (not handled by enhancer).
    // Draped (clamp-to-ground) polygons bake offscreen only — never the main
    // scene — and the Rust drape resolve, not this LOD `active` flag, picks which
    // baked tile composites per terrain region. Tying bake visibility to `active`
    // makes the drape flicker on LOD swaps; keep a draped mesh bakeable whenever
    // shown so every built tile stays a stable drape source (see
    // PolylineMesh._update).
    const shown = (material.show ?? true) && (material.surfaceShow ?? true);
    this.visible = isTexturized ? shown : shown && active;
    this._layerColor = material.color ?? 0xffffff;
    this._layerEmissive = material.emissiveColor ?? 0;
    this._layerEmissiveIntensity = material.emissiveIntensity ?? 0;
    if (this._debugBoundingSphereMesh) {
      this._debugBoundingSphereMesh.visible = this.visible;
    }
    this.castShadow = !!material.castShadow;
    this.receiveShadow = !!material.receiveShadow;
    this.drapeTransparent = !!material.transparent;
    applyLitOption(this.material, material.lit);

    const { base } = enhancer.states();

    // Build props from material with separated base and water sections
    const minMaxHeights = material.__internal__?.minMaxHeights;
    const updateProps: PolygonMaterialProps = {
      base: {
        // `material.color` is used only when `batchColorEnabled` is `false`.
        // Otherwise the color is update via `setFeatureColor` or the batch data texture.
        color: base.batchColorEnabled ? undefined : material.color,
        opacity: material.opacity,
        transparent: !!material.transparent,
        wireframe:
          !!material.wireframe &&
          canDrawWireframe(
            this.geometry,
            this.ctx.viewContext.retainGeometryArrays,
          ),
        minMaxHeight:
          minMaxHeights !== undefined
            ? [minMaxHeights[0], minMaxHeights[1]]
            : undefined,
        shadeSidesAsSurface: !!material.shadeSidesAsSurface,
        clampToGround: !!material.clampToGround,
        isTexturized,
        reflectivity: material.reflectivity,
        roughness: material.roughness,
        emissiveColor: material.emissiveColor,
        emissiveIntensity: material.emissiveIntensity,
        effectIdsMask:
          this.ctx.viewContext.selectiveEffectRegistry?.computeMask(
            material.effectIds ?? [],
          ) ?? 0,
      },
      water: {
        water: !!material.water,
        waveExaggeration: material.waveExaggeration,
        waterScale: material.waterScale,
        waveStrength: material.waveStrength,
        waveDirection: material.waveDirection,
        flowSpeed: material.flowSpeed,
        shininess: material.shininess,
        specularStrength: material.specularStrength,
        specular: material.specular,
        ior: material.ior,
      },
    };

    // Update via enhancer
    enhancer.update(updateProps);

    // Post-update actions
    this._updateDepthPrePass(
      !isTexturized && !!material.transparent && !!material.depthPrePass,
    );
    this._recalculateBoundingSphere();
  }

  private _updateDepthPrePass(enabled: boolean) {
    if (enabled === !!this._depthPrePass) return;
    if (this._depthPrePass) {
      this.remove(this._depthPrePass);
      this._depthPrePass.dispose();
      this._depthPrePass = undefined;
      return;
    }
    this._depthPrePass = new DepthPrePassMesh(this);
    this.add(this._depthPrePass);
  }

  private _recalculateBoundingSphere() {
    const baseBounds = this._baseBoundingSphere;
    if (!baseBounds || !this._enhancedMaterial) {
      return;
    }

    if (!this.geometry.boundingSphere) {
      this.geometry.boundingSphere = new Sphere();
    }

    // Cache values to avoid multiple calls
    const { base } = this._enhancedMaterial.states();

    if (base.clampToGround) {
      this.geometry.boundingSphere?.copy(baseBounds);
      return;
    }

    const { addHeight, addExtrudedHeight, minMaxHeight } = base;

    if (!minMaxHeight) return;

    // Compute effective min/max considering both uniform and per-feature batch values
    const minHeight = Math.min(
      minMaxHeight[0] + addHeight,
      minMaxHeight[0] + this._minBatchHeight,
    );
    const maxHeight = Math.max(
      minMaxHeight[1] + addHeight + addExtrudedHeight,
      minMaxHeight[1] + this._maxBatchHeight + this._maxBatchExtrudedHeight,
    );

    const heightOffset = (maxHeight - minHeight) / 2.0;
    const centerHeight = (maxHeight + minHeight) / 2.0;

    // Calculate new center by elevating along surface normal
    const center = baseBounds.center
      .clone()
      .addScaledVector(this._baseUp, centerHeight);

    // Calculate new radius using Pythagorean theorem
    const radius = Math.sqrt(
      baseBounds.radius * baseBounds.radius + heightOffset * heightOffset,
    );

    // Update geometry bounding sphere
    this.geometry.boundingSphere?.set(center, radius);

    if (DEBUG_BOUNDING_SPHERE) {
      this._updateDebugBoundingSphereMesh(center, radius);
    }
  }

  private _updateDebugBoundingSphereMesh(center: Vector3, radius: number) {
    if (!this._debugBoundingSphereMesh) {
      const geo = new SphereGeometry(1, 16, 12);
      const mat = new MeshBasicMaterial({
        color: 0x00ff00,
        wireframe: true,
        depthTest: false,
        transparent: true,
        opacity: 0.3,
      });
      this._debugBoundingSphereMesh = new ThreeMesh(geo, mat);
      // this._debugBoundingSphereMesh.frustumCulled = false;
      this.add(this._debugBoundingSphereMesh);
    }

    this._debugBoundingSphereMesh.position.copy(center);
    this._debugBoundingSphereMesh.scale.setScalar(radius);
  }

  onBeforePicking(): void {
    this.getEnhancer().update({ base: { pickable: true } });
    this.needsUpdate();
  }

  onAfterPicking(): void {
    this.getEnhancer().update({ base: { pickable: false } });
    this.needsUpdate();
  }

  _updateBatchAttribute(
    batchId: number,
    attribute: BatchedAttributeName,
    value: number | number[] | boolean,
  ): boolean {
    // Write the texture first: a rejected write must not stamp any define —
    // the shaders have no safety net for an unwritten receiver.
    if (!super._updateBatchAttribute(batchId, attribute, value)) return false;
    const height = value as number;
    this._onBatchAttributeWritten(attribute, height, height);
    return true;
  }

  _updateBatchTransition(
    batchId: number,
    key: BatchTransitionKey,
    to: BatchTransitionValue,
    start: BatchTransitionStart,
    timing: BatchTransitionTiming,
    now: number,
  ): boolean {
    if (!super._updateBatchTransition(batchId, key, to, start, timing, now)) {
      return false;
    }
    // A value shown before the transition lies in the range written so far,
    // and the transition skips a start that is not finite.
    let min = NaN;
    let max = NaN;
    rangeValues[0] = to[0];
    rangeValues[1] = start.from?.[0];
    rangeValues[2] = start.enter[0];
    for (const value of rangeValues) {
      if (value === undefined || !Number.isFinite(value)) continue;
      if (!(value >= min)) min = value;
      if (!(value <= max)) max = value;
    }
    this._onBatchAttributeWritten(key, min, max);
    return true;
  }

  _layerTransitionValue(key: BatchTransitionKey, out: number[]): void {
    switch (key) {
      case "color":
        layerColor.setHex(this._layerColor).toArray(out);
        return;
      case "emissive":
        layerColor.setHex(this._layerEmissive).toArray(out);
        return;
      case "emissiveIntensity":
        out[0] = this._layerEmissiveIntensity;
        return;
      default:
        super._layerTransitionValue(key, out);
    }
  }

  /**
   * `min` and `max` are the range of the values written, read for the height
   * attributes only. A NaN bound leaves the range as it is.
   */
  private _onBatchAttributeWritten(
    attribute: BatchedAttributeName,
    min: number,
    max: number,
  ) {
    switch (attribute) {
      case "color": {
        // When batch color is first used, set material.color to white
        // (multiplier identity: white * batch color = batch color).
        if (!this.getEnhancer().states().base.batchColorEnabled) {
          this.getEnhancer().update({
            base: { batchColorEnabled: true, color: 0xffffff },
          });
        }
        break;
      }
      // show and opacity share the packed showOpacity component.
      case "show":
      case "opacity": {
        this.outline?.enableBatchShowOpacity();
        break;
      }
      case "height": {
        this.outline?.enableBatchHeight();
        if (max > this._maxBatchHeight) this._maxBatchHeight = max;
        if (min < this._minBatchHeight) this._minBatchHeight = min;
        this._recalculateBoundingSphere();
        break;
      }
      case "extrudedHeight": {
        this.outline?.enableBatchExtrudedHeight();
        if (max > this._maxBatchExtrudedHeight)
          this._maxBatchExtrudedHeight = max;
        this._recalculateBoundingSphere();
        break;
      }
    }
  }

  _getBatchTextureSupport(): BatchTextureSupport {
    return POLYGON_BATCH_SUPPORT;
  }

  _initBatchDataTexture(): void {
    invariant(this.batchLength != null);
    // Register batchLength; the texture itself is created lazily on the
    // first attribute write.
    const uniform = registerBatchedMaterial(
      this.material,
      { ...this._getBatchTextureSupport(), batchLength: this.batchLength },
      this.ctx.viewContext.getRenderer(),
    );
    this.getEnhancer().update({ base: { batchDataTexture: uniform } });
    // Share the same batch texture with outline (no duplicate data)
    this.outline?.initBatchTexture(this.material);
  }

  get water(): boolean {
    return this.getEnhancer().states().water.useWater;
  }
  set water(v: boolean) {
    this.getEnhancer().update({ water: { water: v } });
  }

  /** Properties for material state used by TileMesh for texturized scene rendering */
  get waveExaggeration(): number {
    return this.getEnhancer().states().water.waveExaggeration;
  }
  /** The surface's waves; undefined unless it is water. */
  get waterWaves(): WaterWaves | undefined {
    return this.getEnhancer().mutates().water.waves();
  }
  get shininess(): number {
    return this.getEnhancer().states().water.shininess;
  }
  get specularStrength(): number {
    return this.getEnhancer().states().water.specularStrength;
  }
  get specular(): boolean {
    return this.getEnhancer().states().water.specular;
  }
  get reflectivity(): number {
    return this.getEnhancer().states().base.reflectivity;
  }
  get roughness(): number {
    return this.getEnhancer().states().base.roughness;
  }
  get clampToGround(): boolean {
    return this.getEnhancer().states().base.clampToGround;
  }
  get emissiveColor(): number {
    return this.getEnhancer().states().base.emissiveColor;
  }
  get emissiveIntensity(): number {
    return this.getEnhancer().states().base.emissiveIntensity;
  }
  get effectIdsMask(): number {
    return this.getEnhancer().states().base.effectIdsMask;
  }

  dispose() {
    if (this._debugBoundingSphereMesh) {
      this._debugBoundingSphereMesh.geometry.dispose();
      (this._debugBoundingSphereMesh.material as MeshBasicMaterial).dispose();
      this.remove(this._debugBoundingSphereMesh);
      this._debugBoundingSphereMesh = undefined;
    }

    this._updateDepthPrePass(false);

    this.ctx.viewContext.removeShadowMaterial(this.material);
    this.customDepthMaterial?.dispose();
    this._enhancedMaterial?.mutates().water.dispose();
  }
}
