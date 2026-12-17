import { Unimplemented } from "@navaramap/core";
import {
  ModelMaterial as NavaraModelMaterial,
  PointColorsFormat,
  Vec3,
} from "@navaramap/engine";
import {
  BufferAttribute,
  BufferGeometry,
  Box3Helper,
  Color,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  Mesh,
  Points,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  Object3D,
  SkinnedMesh,
  type NormalBufferAttributes,
  PointsMaterial,
} from "three";
import invariant from "tiny-invariant";

import {
  attachBatchedMaterial,
  batchTransitionDefault,
  getBatchTextureLayout,
  getBatchTransitionTimeUniform,
  initBatchedMaterial,
  MODEL_BATCH_SUPPORT,
  registerBatchedMaterial,
  setBatchTransitionListener,
  setFeatureIdTexture,
  updateBatchAttribute,
  updateBatchTransition,
  type BatchTextureConfig,
  type BatchTextureSupport,
  type BatchTransitionKey,
  type BatchTransitionTimeUniform,
  type FeatureIdTextureSource,
} from "../batchTexture";
import type { EventContext } from "../event/context";
import type {
  FeatureSetContent,
  Tiles3dContentMetadata,
  Tiles3dFeatureSetContent,
} from "../layer";
import { applyLitOption, createShadowDepthMaterial } from "../material";
import {
  createModelMaterialEnhancer,
  createPntsEnhancer,
  tintBaseColor,
} from "../material/enhancer/model";
import type { ModelMaterialProps, PntsProps } from "../material/enhancer/model";
import type { CustomObject3DEventMap } from "../object3DEvent";

import type { BatchTransitionTarget } from "./batchTransitionTarget";
import { GEOMETRY_TYPES } from "./constants";
import type { FeatureMesh } from "./featureMesh";
import {
  featureIndexAttribute,
  gltfFeatureIdsOf,
  vertexFeatureIds,
  type GltfFeatureIds,
  shareAttributes,
  vertexCount,
  vertexGlobalBatchIds,
} from "./modelBatchIds";
import type { PickableMesh } from "./pickableMesh";
import { releaseGeometryArraysAfterUpload } from "./releaseGeometryArrays";

export type ModelMaterial = MeshStandardMaterial | MeshPhysicalMaterial;

/** The fields of a model material that `ModelMesh` reads. */
export type ModelMeshMaterial = Pick<
  NavaraModelMaterial,
  | "__internal__"
  | "castShadow"
  | "color"
  | "depthWrite"
  | "effectIds"
  | "emissiveColor"
  | "emissiveIntensity"
  | "flowSpeed"
  | "height"
  | "ior"
  | "lit"
  | "metalness"
  | "opacity"
  | "pointSize"
  | "receiveShadow"
  | "roughness"
  | "shininess"
  | "show"
  | "showBoundingBox"
  | "specular"
  | "specularStrength"
  | "transparent"
  | "water"
  | "waterScale"
  | "waveDirection"
  | "waveExaggeration"
  | "waveStrength"
>;

/** What a `ModelMesh` is built from: a model event's parts, or the same
 * parts of a feature that builds its meshes itself (`ScatterMesh`). */
export type ModelMeshInput = {
  material: ModelMeshMaterial;
  batchLength?: number;
  /** Global batch id per feature; `null` when the meshes set their own. */
  batchIds: Uint32Array | null;
  /** Item size of the batch id data. */
  dataSize?: number;
  /** The 3D Tiles content metadata, as JSON. */
  metadata?: string;
  /** The 3D Tiles feature ID sets of the content, as JSON. */
  featureIdSets?: string;
  /** Whether the engine draws the model; drawn when left out. */
  active?: boolean;
};

/** `CONSTANT_RGBA` (`0xRRGGBBAA`, sRGB) as the PNTS base color. */
function constantRgba(
  rgba: number,
): Pick<PntsProps, "baseColor" | "baseOpacity"> {
  return {
    baseColor: new Color().setHex(rgba >>> 8),
    baseOpacity: (rgba & 0xff) / 0xff,
  };
}

// TODO: Height to adjust the height based on its property.
export type ModelBatchedAttributeName =
  "color" | "show" | "opacity" | "emissive" | "emissiveIntensity";

/** @deprecated Use {@link MODEL_BATCH_SUPPORT}; `batchLength` is per-mesh
 *  state, not part of the mesh type's capability. */
export const MODEL_BATCH_TEXTURE_CONFIG: BatchTextureConfig = {
  ...MODEL_BATCH_SUPPORT,
  batchLength: 0,
};

type ModelMaterialEnhancer = ReturnType<typeof createModelMaterialEnhancer>;

const layerColor = new Color();
type PntsMaterialEnhancer = ReturnType<typeof createPntsEnhancer>;

export class ModelMesh
  extends Object3D<CustomObject3DEventMap>
  implements FeatureMesh, PickableMesh
{
  readonly ctx: EventContext;
  /** Enhanced materials with encapsulated state, one per child mesh */
  private _enhancers = new Map<
    Mesh<BufferGeometry<NormalBufferAttributes>, ModelMaterial>,
    ModelMaterialEnhancer
  >();

  /** Enhanced materials for point cloud objects, one per Points child */
  private _pntsEnhancers = new Map<
    Points<BufferGeometry<NormalBufferAttributes>, PointsMaterial>,
    PntsMaterialEnhancer
  >();

  // model credit for attribution
  credit: string | undefined;
  private _isTiles3d: boolean;
  private _metadataJson: string | undefined;
  private _featureIdSetsJson: string | undefined;
  private _content: FeatureSetContent | undefined;
  /** Meshes of a feature tile whose features could not be resolved. */
  private _featurelessMeshes = new WeakSet<Mesh>();
  /** The first feature ID texture clone of each glTF material. */
  private _featureIdMaterials = new WeakMap<ModelMaterial, ModelMaterial>();
  /** Where the evaluator starts transitions, per mesh with features. */
  private _transitionTargets = new Map<Mesh, BatchTransitionTarget>();
  /** The clock of each batch data texture whose transitions run. */
  private _runningTransitions = new Set<BatchTransitionTimeUniform>();
  /** The layer's `color`, which tints the meshes until batch colors own them. */
  private _layerColor = 0xffffff;
  /** Told when the transitions of this model start running and when they end. */
  _onTransitionChange?: (running: boolean) => void;
  batchLength?: number;

  constructor(
    ctx: EventContext,
    gltfInfo: {
      scene: Group;
      credit?: string;
      /** Loaded from 3D Tiles content. */
      isTiles3d?: boolean;
      /** Feature ID texture source per mesh of `scene` (`loadFeatureIdTextures`). */
      featureIdTextures?: ReadonlyMap<Mesh, FeatureIdTextureSource>;
    },
    m: ModelMeshInput,
  ) {
    super();
    this.ctx = ctx;
    this.credit = gltfInfo.credit;
    this._isTiles3d = gltfInfo.isTiles3d ?? false;
    this._metadataJson = m.metadata;
    this._featureIdSetsJson = m.featureIdSets;
    this.batchLength = m.batchLength;
    this.add(gltfInfo.scene);
    this.init(m, gltfInfo.featureIdTextures);
    this.addEventListener("removedFromWorld", () => {
      this.dispose();
    });
  }

  /** The source content this model was loaded from, built on first read. */
  get content(): FeatureSetContent | undefined {
    if (!this._isTiles3d) return undefined;
    this._content ??= {
      type: "3d-tiles",
      credit: this.credit,
      metadata:
        this._metadataJson !== undefined
          ? (JSON.parse(this._metadataJson) as Tiles3dContentMetadata)
          : undefined,
      featureIdSets:
        this._featureIdSetsJson !== undefined
          ? (JSON.parse(
              this._featureIdSetsJson,
            ) as Tiles3dFeatureSetContent["featureIdSets"])
          : undefined,
    };
    this._metadataJson = undefined;
    this._featureIdSetsJson = undefined;
    return this._content;
  }

  /**
   * Geometry type of this mesh.
   */
  readonly geometryType = GEOMETRY_TYPES.Model;

  get water(): boolean {
    for (const enhancer of this._enhancers.values()) {
      // Assume the first enhancer has the common value.
      return enhancer.states().water.useWater;
    }
    return false;
  }

  set water(v: boolean) {
    for (const enhancer of this._enhancers.values()) {
      enhancer.update({ water: { water: v } });
    }
  }

  private init(
    m: ModelMeshInput,
    featureIdTextures: ReadonlyMap<Mesh, FeatureIdTextureSource> | undefined,
  ) {
    const { batchIds, dataSize = 0 } = m;
    const meshMaterial = m.material;
    this._layerColor = meshMaterial.color ?? 0xffffff;
    const modelInitialProps = this.initialProps(meshMaterial);

    const internal = meshMaterial.__internal__;
    const gltfFeatureIds = gltfFeatureIdsOf(internal);
    const geodeticNormal: Vec3 =
      internal?.pointCloudGeodeticNormal ?? new Vec3(0, 0, 0);
    const layout = internal?.pointCloudLayout;
    const pntsInitialProps: PntsProps = {
      color: meshMaterial.color ?? 0,
      pointSize: meshMaterial.pointSize ?? 1,
      height: meshMaterial.height ?? 0,
      opacity: meshMaterial.opacity,
      transparent: meshMaterial.transparent,
      depthWrite: meshMaterial.depthWrite,
      geodeticNormal,
      srgbVertexColor: internal?.pointCloud,
      ...(layout?.colorsFormat === PointColorsFormat.Constant
        ? constantRgba(layout.constantColor)
        : {}),
    };

    const featureIds: Uint32Array[] = [];
    this.traverse((object: Object3D) => {
      if (object instanceof Mesh) {
        // Read before the arrays are released below.
        const ids = batchIds && vertexFeatureIds(object, gltfFeatureIds);
        if (ids) featureIds.push(ids);
        this._setupMeshNode(
          object,
          meshMaterial,
          batchIds,
          dataSize,
          gltfFeatureIds,
          modelInitialProps,
          featureIdTextures?.get(object),
        );
        this._releaseGeometryArrays(object);
      } else if (object instanceof Points) {
        this._setupPointsNode(object, pntsInitialProps);
        this._releaseGeometryArrays(object);
      }
    });

    if (featureIds.length) this._featureIds = concat(featureIds);

    this.visible = (meshMaterial.show ?? true) && (m.active ?? true);
    this._syncBoundingBoxes(!!meshMaterial.showBoundingBox);
  }

  private initialProps(material: ModelMeshMaterial): ModelMaterialProps {
    const uniforms = this.ctx.uniforms;
    const updateProps = this.buildUpdateProps(material);
    return {
      ...updateProps,
      water: {
        ...updateProps.water,
        getWaterState: () => uniforms.water,
      },
    };
  }

  /** Sets up meshes added after construction, as the constructor sets up
   * its own. */
  protected _setupMeshes(meshes: Iterable<Object3D>, m: ModelMeshInput) {
    const props = this.initialProps(m.material);
    const internal = m.material.__internal__;
    const gltfFeatureIds = gltfFeatureIdsOf(internal);
    for (const mesh of meshes) {
      if (!(mesh instanceof Mesh)) continue;
      this._setupMeshNode(
        mesh,
        m.material,
        m.batchIds,
        m.dataSize ?? 0,
        gltfFeatureIds,
        props,
        undefined,
      );
      this._releaseGeometryArrays(mesh);
    }
  }

  /**
   * The IDs the vertices carry for each set of `gltfFeatureIdLabels` when
   * there are several (see `vertexFeatureIds`), until the engine takes them.
   */
  private _featureIds: Uint32Array | undefined;

  /** Hands over {@link _featureIds} once. */
  _takeFeatureIds(): Uint32Array | undefined {
    const ids = this._featureIds;
    this._featureIds = undefined;
    return ids;
  }

  /** One per mesh / point node while `showBoundingBox` is on. */
  private _boxHelpers: Box3Helper[] = [];

  /**
   * Adds or removes a bounding-box helper on every mesh (blue) and point
   * (red) node so they match `show`. Runs at init and on every material
   * change, so toggling `showBoundingBox` reaches models already loaded.
   */
  private _syncBoundingBoxes(show: boolean) {
    if (!show) {
      for (const helper of this._boxHelpers) {
        helper.removeFromParent();
        helper.dispose();
      }
      this._boxHelpers = [];
      return;
    }
    if (this._boxHelpers.length > 0) return;
    const nodes: (Mesh | Points)[] = [];
    this.traverse((object) => {
      if (object instanceof Mesh || object instanceof Points) {
        nodes.push(object);
      }
    });
    for (const node of nodes) {
      // Only the box `GLTFLoader` gave the geometry: its arrays may be
      // released, and an instanced mesh computes its box from that one.
      let box = (node.geometry as BufferGeometry).boundingBox;
      if (!box) continue;
      if (node instanceof InstancedMesh) {
        node.computeBoundingBox();
        invariant(node.boundingBox);
        box = node.boundingBox;
      }
      const helper = new Box3Helper(
        box,
        node instanceof Points ? 0xff0000 : 0x0000ff,
      );
      node.add(helper);
      this._boxHelpers.push(helper);
    }
  }

  /**
   * Drop the CPU-side typed arrays of a loaded glTF/point-cloud node after its
   * first GPU upload. The GLTFLoader has already computed bounding volumes at
   * parse time (and the point-cloud path assigns them from the WASM AABB), and
   * `_setupMeshNode` has already read `_batchid` before this runs, so no
   * CPU read survives the first upload.
   *
   * Skipped for skinned meshes and geometries with morph targets: those keep
   * their CPU arrays for per-frame skinning/morphing on the CPU.
   */
  protected _releaseGeometryArrays(node: Mesh | Points) {
    if (node instanceof SkinnedMesh) return;
    const geometry = node.geometry;
    if (!(geometry instanceof BufferGeometry)) return;
    if (
      geometry.morphAttributes &&
      Object.keys(geometry.morphAttributes).length
    )
      return;
    releaseGeometryArraysAfterUpload(geometry);
  }

  _getBatchTextureSupport(): BatchTextureSupport {
    return MODEL_BATCH_SUPPORT;
  }

  _initBatchedMaterial(
    mesh: Mesh<BufferGeometry<NormalBufferAttributes>, ModelMaterial>,
  ) {
    initBatchedMaterial(mesh.material, {
      ...this._getBatchTextureSupport(),
      batchLength: 0,
    });
  }

  _initBatchDataTexture(
    mesh: Mesh<BufferGeometry<NormalBufferAttributes>, ModelMaterial>,
  ): void {
    invariant(this.batchLength != null);

    const uniform = registerBatchedMaterial(
      mesh.material,
      { ...this._getBatchTextureSupport(), batchLength: this.batchLength },
      this.ctx.viewContext.getRenderer(),
    );
    this._enhancers.get(mesh)?.update({ base: { batchDataTexture: uniform } });
  }

  _updateBatchAttribute(
    mesh: Mesh<BufferGeometry<NormalBufferAttributes>, ModelMaterial>,
    batchId: number,
    attribute: ModelBatchedAttributeName,
    value: number | number[] | boolean,
  ): void {
    // Write the texture first: a rejected write must not stamp any define —
    // the shaders have no safety net for an unwritten receiver.
    const wrote = updateBatchAttribute(
      mesh.material,
      batchId,
      attribute,
      value,
    );
    if (!wrote) return;

    if (attribute === "color") this._enableBatchColor(mesh);
  }

  /** Where the evaluator starts the transitions of `mesh`'s features. */
  _transitionTarget(mesh: Mesh): BatchTransitionTarget | undefined {
    return this._transitionTargets.get(mesh);
  }

  /**
   * When batch color is first used, untint material.color back to the base
   * color so the batch color multiplies it like a white layer color.
   */
  private _enableBatchColor(
    mesh: Mesh<BufferGeometry<NormalBufferAttributes>, ModelMaterial>,
  ) {
    const enhancer = this._enhancers.get(mesh);
    if (enhancer && !enhancer.states().base.batchColorEnabled) {
      enhancer.update({
        base: { batchColorEnabled: true, color: 0xffffff },
      });
    }
  }

  /**
   * Binds the transition clock of `mesh`'s batch data texture and registers
   * the mesh as a transition target. Meshes sharing a texture share its
   * clock.
   */
  private _initTransitions(
    mesh: Mesh<BufferGeometry<NormalBufferAttributes>, ModelMaterial>,
    enhancer: ModelMaterialEnhancer,
  ) {
    const { material } = mesh;
    const clock = getBatchTransitionTimeUniform(material);
    invariant(clock);
    enhancer.update({ base: { batchTransitionTime: clock } });
    setBatchTransitionListener(material, {
      start: () => this._setTransitionRunning(clock, true),
      frame: () => {},
      end: () => this._setTransitionRunning(clock, false),
    });
    this._transitionTargets.set(mesh, {
      material,
      _updateBatchTransition: (batchId, key, to, start, timing, now) => {
        const wrote = updateBatchTransition(
          material,
          batchId,
          key,
          to,
          start,
          timing,
          now,
        );
        // The texture may be shared with a mesh that wrote the color first.
        if (
          key === "color" &&
          getBatchTextureLayout(material)?.getVec3Row("color") !== undefined
        ) {
          this._enableBatchColor(mesh);
        }
        return wrote;
      },
      _layerTransitionValue: (key, out) =>
        this._layerTransitionValue(material, key, out),
    });
  }

  private _setTransitionRunning(
    clock: BatchTransitionTimeUniform,
    running: boolean,
  ) {
    const was = this._runningTransitions.size > 0;
    if (running) this._runningTransitions.add(clock);
    else this._runningTransitions.delete(clock);
    const is = this._runningTransitions.size > 0;
    if (was !== is) this._onTransitionChange?.(is);
  }

  /** The value of `key` `material` draws a feature with without batch values. */
  private _layerTransitionValue(
    material: ModelMaterial,
    key: BatchTransitionKey,
    out: number[],
  ) {
    switch (key) {
      case "color":
        layerColor.setHex(this._layerColor).toArray(out);
        return;
      case "emissive":
        material.emissive.toArray(out);
        return;
      case "emissiveIntensity":
        out[0] = material.emissiveIntensity;
        return;
      default:
        batchTransitionDefault(key, out);
    }
  }

  private _setupMeshNode(
    mesh: Mesh<BufferGeometry<NormalBufferAttributes>, ModelMaterial>,
    meshMaterial: ModelMeshMaterial,
    batchIds: Uint32Array<ArrayBufferLike> | null,
    dataSize: number,
    gltfFeatureIds: GltfFeatureIds | undefined,
    initialProps: ModelMaterialProps,
    featureIdTexture: FeatureIdTextureSource | undefined,
  ) {
    // Content without features (e.g. GLB in a 1.0 tileset) has no batch IDs.
    // The shader then reads `batchId` as 0, i.e. nothing to pick.
    if (batchIds) {
      this._setBatchIdAttribute(mesh, batchIds, dataSize, gltfFeatureIds);
    }

    const featureIdSource = batchIds && this.batchLength && featureIdTexture;
    // Otherwise the evaluator would style the whole tile per feature.
    if (
      gltfFeatureIds &&
      !featureIdSource &&
      !mesh.geometry.hasAttribute("_batchid")
    ) {
      this._featurelessMeshes.add(mesh);
    }

    // The enhancer supports standard/physical only. Unlit materials
    // (`KHR_materials_unlit`, e.g. Google Photorealistic 3D Tiles) render as is.
    if (!(mesh.material instanceof MeshStandardMaterial)) return;

    // Its feature ID uniforms and defines are per mesh; the batch texture is
    // shared by the meshes of one glTF material.
    let batchSource: ModelMaterial | undefined;
    if (featureIdSource) {
      const original = mesh.material;
      mesh.material = original.clone();
      batchSource = this._featureIdMaterials.get(original);
      if (!batchSource) this._featureIdMaterials.set(original, mesh.material);
    }

    mesh.castShadow = !!meshMaterial.castShadow;
    mesh.receiveShadow = !!meshMaterial.receiveShadow;
    applyLitOption(mesh.material, meshMaterial.lit);

    mesh.material.depthTest = true;
    mesh.material.depthWrite = true;

    const enhancer = createModelMaterialEnhancer(mesh.material);
    this._enhancers.set(mesh, enhancer);

    enhancer.mount(initialProps);

    mesh.material.customProgramCacheKey = () => enhancer.programCacheKey();
    mesh.material.onBeforeCompile = enhancer.transformShader;

    if (batchSource) attachBatchedMaterial(batchSource, mesh.material);
    this._initBatchedMaterial(mesh);
    if (featureIdSource || mesh.geometry.hasAttribute("_batchid")) {
      this._initTransitions(mesh, enhancer);
    }
    if (featureIdSource) {
      this._initBatchDataTexture(mesh);
      setFeatureIdTexture(mesh.material, featureIdSource, batchIds);
    }

    this.initDepthMaterial(mesh, enhancer);

    this.ctx.viewContext.applyShadowMaterial(mesh.material);
  }

  /** Whether per-feature styles apply to the mesh. */
  _hasFeatures(mesh: Mesh): boolean {
    return !this._featurelessMeshes.has(mesh);
  }

  private _setBatchIdAttribute(
    mesh: Mesh<BufferGeometry<NormalBufferAttributes>, ModelMaterial>,
    batchIds: Uint32Array<ArrayBufferLike>,
    dataSize: number,
    gltfFeatureIds: GltfFeatureIds | undefined,
  ) {
    const featureIndices = featureIndexAttribute(mesh, gltfFeatureIds);
    if (!featureIndices) {
      // A B3DM without `_BATCHID` is one feature; a glTF mesh without
      // feature IDs is none.
      const batchId = gltfFeatureIds ? 0 : (batchIds[0] ?? 0);
      mesh.geometry.setAttribute(
        "batchId",
        new BufferAttribute(
          new Float32Array(vertexCount(mesh.geometry)).fill(batchId),
          dataSize,
        ),
      );
      return;
    }
    if (featureIndices instanceof InstancedBufferAttribute) {
      // The nodes instancing one glTF mesh share its geometry.
      mesh.geometry = shareAttributes(mesh.geometry);
    }
    // `_batchid` marks the mesh as batched for the feature evaluator.
    mesh.geometry.setAttribute("_batchid", featureIndices);
    const globalBatchIds = vertexGlobalBatchIds(featureIndices, batchIds);
    mesh.geometry.setAttribute(
      "batchId",
      featureIndices instanceof InstancedBufferAttribute
        ? new InstancedBufferAttribute(globalBatchIds, dataSize)
        : new BufferAttribute(globalBatchIds, dataSize),
    );
  }

  private _setupPointsNode(
    points: Points<BufferGeometry<NormalBufferAttributes>, PointsMaterial>,
    initialProps: PntsProps,
  ) {
    const enhancer = createPntsEnhancer(points.material);
    this._pntsEnhancers.set(points, enhancer);

    // glTF points: the layer tints their own base color and alpha instead of
    // replacing them, as `tintBaseColor` does for meshes.
    const { color, opacity } = points.material;
    enhancer.mount(
      initialProps.srgbVertexColor
        ? initialProps
        : { ...initialProps, baseColor: color.clone(), baseOpacity: opacity },
    );

    points.material.customProgramCacheKey = () => enhancer.programCacheKey();
    points.material.onBeforeCompile = enhancer.transformShader;
  }

  /**
   * Override a material that is used to generate a shadow map.
   */
  initDepthMaterial(
    mesh: Mesh<BufferGeometry<NormalBufferAttributes>, ModelMaterial>,
    enhancer: ModelMaterialEnhancer,
  ) {
    mesh.customDepthMaterial = createShadowDepthMaterial(
      mesh.material,
      (shader) => enhancer.transformShader(shader),
    );
  }

  _update(material: ModelMeshMaterial, active: boolean) {
    this.visible = (material.show ?? true) && active;
    this._layerColor = material.color ?? 0xffffff;
    this._syncBoundingBoxes(!!material.showBoundingBox);

    // Each enhancer map is populated only for its node type, so empty maps
    // iterate trivially. Running both lets mixed-mode glTFs (POINTS + TRIANGLES)
    // update each node with the right props without a tile-level flag.
    const updateProps = this.buildUpdateProps(material);
    for (const [mesh, enhancer] of this._enhancers) {
      // Once per-feature batch colors own the material, `material.color` must
      // not re-tint the untinted base color (mirrors polygon/polyline's
      // `batchColorEnabled ? undefined : material.color` guard).
      enhancer.update(
        enhancer.states().base.batchColorEnabled
          ? { ...updateProps, base: { ...updateProps.base, color: undefined } }
          : updateProps,
      );
      mesh.castShadow = !!material.castShadow;
      mesh.receiveShadow = !!material.receiveShadow;
      applyLitOption(mesh.material, material.lit);
    }

    const pntsProps: PntsProps = {
      color: material.color,
      pointSize: material.pointSize,
      height: material.height,
      opacity: material.opacity,
      transparent: material.transparent,
      depthWrite: material.depthWrite,
    };
    for (const enhancer of this._pntsEnhancers.values()) {
      enhancer.update(pntsProps);
    }
  }

  /**
   * Build update props from NavaraModelMaterial for enhancer.update().
   */
  private buildUpdateProps(material: ModelMeshMaterial): ModelMaterialProps {
    return {
      base: {
        color: material.color,
        metalness: material.metalness,
        roughness: material.roughness,
        emissiveColor: material.emissiveColor,
        emissiveIntensity: material.emissiveIntensity,
        transparent: material.transparent,
        opacity: material.opacity,
        depthWrite: material.depthWrite,
        effectIdsMask:
          this.ctx.viewContext.selectiveEffectRegistry?.computeMask(
            material.effectIds ?? [],
          ) ?? 0,
      },
      water: {
        water: material.water,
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
  }

  traverseMesh(
    callback: (
      m: Mesh<BufferGeometry<NormalBufferAttributes>, ModelMaterial>,
    ) => void,
  ) {
    this.traverse((object: Object3D) => {
      if (!(object instanceof Mesh)) {
        return;
      }
      callback(object);
    });
  }

  _setFeatureColor(color: Color, m?: ModelMaterial) {
    if (m) {
      tintBaseColor(m, color);
    }
  }

  _getFeatureColor(): Color {
    throw new Unimplemented();
  }

  _setFeatureShow(visible: boolean): void {
    this.visible = visible;
  }

  _setFrustumCulled(culled: boolean): void {
    this.frustumCulled = culled;
  }

  onBeforePicking(): void {
    this.setPickable(true);
  }

  onAfterPicking(): void {
    this.setPickable(false);
  }

  private setPickable(pickable: boolean): void {
    for (const enhancer of this._enhancers.values()) {
      enhancer.update({ base: { pickable } });
    }
  }

  getRenderable(): Object3D {
    return this;
  }

  _setFeatureHeight(_height: number) {
    // Height adjustment via batch textures is currently not implemented.
  }

  _setFeatureOpacity(opacity: number): void {
    // Only reached on the non-batched evaluator path (no _batchid attribute),
    // where updateBatchAttribute would reject the write (batchLength 0) —
    // apply directly to the materials instead, like _setFeatureColor/Show.
    this.traverseMesh((m) => {
      this._enhancers.get(m)?.update({ base: { opacity } });
    });
  }

  dispose() {
    // Only the meshes set up with this mesh's materials: a scatter tile's
    // meshes draw with materials shared by every tile.
    for (const mesh of this._enhancers.keys()) {
      this.ctx.viewContext.removeShadowMaterial(mesh.material);
      // Removal disposes only `material`; the depth twin shares its batch
      // texture state, which lives until both are disposed.
      mesh.customDepthMaterial?.dispose();
    }
    for (const enhancer of this._enhancers.values()) {
      enhancer.mutates().water.dispose();
    }
  }
}

function concat(arrays: Uint32Array[]): Uint32Array {
  if (arrays.length === 1) return arrays[0];
  const result = new Uint32Array(arrays.reduce((n, a) => n + a.length, 0));
  let offset = 0;
  for (const array of arrays) {
    result.set(array, offset);
    offset += array.length;
  }
  return result;
}
