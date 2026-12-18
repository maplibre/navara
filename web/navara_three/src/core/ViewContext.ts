import { EventHandler, type JobDispatcher } from "@navaramap/core";
import type { Core } from "@navaramap/engine";
import {
  reserveWorkerCore,
  type ReadonlyConcurrencyManager,
} from "@navaramap/worker";
import type { Pass as PostProcessingPass } from "postprocessing";
import type {
  Material,
  Matrix4,
  Object3D,
  Texture,
  WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import invariant from "tiny-invariant";

import type { HeatmapLayers } from "../heatmap/HeatmapLayers";
import type { LayersManager } from "../layersManager";
import { LineDashAtlas, type LineCap } from "../lineDash";
import { type ResolvedGBufferOptions } from "../material/gbufferLayout";
import type { PickableMesh } from "../mesh/pickableMesh";
import type { RenderPassOrchestrator } from "../orchestrators";
import type { CustomRenderPass } from "../passes";
import type { Scenes } from "../scene";
import type { MeshCache, PickedFeature } from "../type";
import type { CommonUniforms, RefThree } from "../uniforms";
import type { RenderTargetEntry } from "../utils/fixedGpuFootprint";
import type { WaterState } from "../water/waterState";

import type {
  EffectHandle,
  LightHandle,
  MeshHandle,
  MotionHandle,
} from "./BaseHandle";
import type { EffectDesc } from "./EffectDesc";
import type { LightDesc } from "./LightDesc";
import type { MeshDesc } from "./MeshDesc";
import type { MotionDesc } from "./MotionDesc";
import type { Registries } from "./Registries";
import { SelectiveEffectRegistry } from "./SelectiveEffectRegistry";

type ViewContextEvents = {
  /**
   * Emitted when a material is registered for CSM shadow rendering.
   * @experimental This event may change or be removed in future versions.
   */
  shadowApplied: (material: Material) => void;
  /**
   * Emitted when a material is unregistered from CSM shadow rendering.
   * @experimental This event may change or be removed in future versions.
   */
  shadowRemoved: (material: Material) => void;
  /**
   * Emitted when effect slot assignments change in SelectiveEffectRegistry.
   * Listeners should recompute effectIdsMask to stay in sync.
   */
  effectSlotsChanged: () => void;
  /**
   * Emitted whenever the view re-derives its G-buffer configuration, even
   * when it is unchanged: an added or removed effect can flip
   * `requiresMrtPass`. Meshes re-evaluate their pass placement: outside the
   * MRT pass they would leave the G-buffer holding whatever lies behind them.
   */
  gbufferChanged: () => void;
  /**
   * Emitted by an effect or mesh descriptor whose `getRequiredBuffers()` result
   * changed after creation. The view re-derives the G-buffer configuration.
   */
  gbufferRequirementsChanged: () => void;
  /** Emitted when a pass is added to, inserted into or removed from the pipeline. */
  passesChanged: () => void;
};

/** In-flight frontend jobs of one kind (see `guide/FRONTEND_JOB_PROTOCOL.md`). */
export type JobKindStats = {
  /** The job handler's name (`"tile mesh"`, `"data requester"`, ...). */
  name: string;
  /** Live jobs of this kind, settled ones included. */
  jobs: number;
  /** Jobs whose `start` or `change` call has not settled yet. */
  inFlight: number;
};

/**
 * Resolves a global batch id a descriptor generated into the picked feature,
 * or `undefined` when the descriptor does not own it.
 */
export type PickResolver = (batchId: number) => PickedFeature | undefined;

/**
 * ViewContext is the shared context object passed to every custom descriptor and plugin.
 *
 * The public properties and methods defined here form the **public API surface**
 * exposed to user-authored descriptors and plugins. Any addition, removal, or
 * signature change to a public member is a **breaking change** for consumers.
 *
 * When extending this class, keep the public surface minimal and intentional:
 * - Prefer methods over exposing internal objects directly — this allows the
 *   implementation to change without breaking downstream code.
 * - Mark internal dependencies as `private` so they are not accessible from
 *   descriptor/plugin code.
 */
export class ViewContext extends EventHandler<ViewContextEvents> {
  private _selectiveEffectRegistry: SelectiveEffectRegistry;
  private _renderPass?: CustomRenderPass;
  private _registries?: Registries;
  private _lineDashAtlas = new LineDashAtlas();
  /** Objects of {@link registerPickableMesh} by key: the mesh cache entries descriptors own. */
  private _pickables = new Map<string, Object3D>();
  private _pickResolvers = new Map<string, PickResolver>();
  /** @internal The view's heatmap layers, drawn by the built-in `heatmap` pass. */
  _heatmaps?: HeatmapLayers;

  constructor(
    /** Scene containers for different rendering passes. */
    private _scenes: Scenes,
    private layersManager: LayersManager,
    private renderPassOrchestrator: RenderPassOrchestrator,
    /** Worker pool size and the pool tasks in flight. */
    private _concurrencyManager: ReadonlyConcurrencyManager,
    private _core: Core,
    private _meshes: MeshCache,
    private _commonUniforms: CommonUniforms,
    private _dispatcher: JobDispatcher,
  ) {
    super();

    this._selectiveEffectRegistry = new SelectiveEffectRegistry(() =>
      this.emit("effectSlotsChanged"),
    );
  }

  /** Scene containers for different rendering passes. */
  get scenes(): Scenes {
    return this._scenes;
  }

  /** Worker pool size and the pool tasks in flight. */
  get concurrencyManager(): ReadonlyConcurrencyManager {
    return this._concurrencyManager;
  }

  /**
   * Hold one CPU core for a thread outside the worker pool (e.g. a decoder
   * worker of its own) while it works: one pool worker stops taking tasks
   * until the returned function is called. Release it as soon as the work
   * ends; calling it again is a no-op.
   */
  reserveWorkerCore(): () => void {
    return reserveWorkerCore();
  }

  get selectiveEffectRegistry(): SelectiveEffectRegistry {
    return this._selectiveEffectRegistry;
  }

  /**
   * Keep each terrain and polygon geometry's CPU arrays after its GPU
   * upload instead of releasing them (`releaseGeometryArraysAfterUpload`).
   * three.js builds a wireframe from the CPU index, so polygon `wireframe`
   * and `globe.wireframe` draw only while this is on. Costs a JS-heap copy of
   * every geometry, which the memory ledger does not count. Applies to
   * geometries built after it is set: debug tooling sets it in `init()`,
   * before any layer loads.
   */
  retainGeometryArrays = false;

  // --- Pass management ---

  /** Get a post-processing pass by name. */
  getPass(name: string): PostProcessingPass | undefined {
    return this.renderPassOrchestrator.getPass(name);
  }

  /** Names of every registered pass, in render order. */
  getPassNames(): string[] {
    return this.renderPassOrchestrator.getPassNames();
  }

  /**
   * Every render target of the fixed (screen-sized) stack, attributed to the
   * pass that owns it. Snapshot: a pass-list change or resize replaces targets.
   */
  getRenderTargets(): RenderTargetEntry[] {
    return this.renderPassOrchestrator.listRenderTargets();
  }

  /** Per-kind counts of the frontend jobs the engine has in flight. */
  getJobStats(): JobKindStats[] {
    return this._dispatcher.stats();
  }

  /** Add a post-processing pass to the end of the pipeline. */
  addPass(name: string, pass: PostProcessingPass): void {
    this.renderPassOrchestrator.addPass(name, pass);
  }

  /** Insert a post-processing pass before the pass identified by `targetName`. */
  insertPassBefore(
    targetName: string,
    name: string,
    pass: PostProcessingPass,
  ): void {
    this.renderPassOrchestrator.insertPassBefore(targetName, name, pass);
  }

  /** Insert a post-processing pass after the pass identified by `targetName`. */
  insertPassAfter(
    targetName: string,
    name: string,
    pass: PostProcessingPass,
  ): void {
    this.renderPassOrchestrator.insertPassAfter(targetName, name, pass);
  }

  /** Remove a post-processing pass by name. */
  removePass(name: string): void {
    this.renderPassOrchestrator.removePass(name);
  }

  // --- Renderer/buffer access ---

  /** Get the underlying WebGLRenderer instance. */
  getRenderer(): WebGLRenderer {
    return this.renderPassOrchestrator.effectComposer.getRenderer();
  }

  /** Get the input buffer from the effect composer. */
  getInputBuffer() {
    return this.renderPassOrchestrator.effectComposer.inputBuffer;
  }

  /** @internal */
  _setRenderPass(renderPass: CustomRenderPass) {
    this._renderPass = renderPass;
  }

  /** @internal */
  _setRegistries(registries: Registries) {
    this._registries = registries;
  }

  /**
   * @internal
   * No-op until the pass exists — it reads the view's configuration at
   * creation time.
   */
  _setGBufferOptions(buffers: ResolvedGBufferOptions): void {
    this._renderPass?.setBuffers(buffers);
    this.emit("gbufferChanged");
  }

  /**
   * @internal
   * Whether an active effect sets `requiresMrtPass`. Kept by the view next to
   * the G-buffer configuration, since every mesh reads it in `getPassKey()`.
   */
  _mrtPassRequired = false;

  /** @internal No-op until the pass exists (see {@link _setGBufferOptions}). */
  _setLit(lit: boolean): void {
    this._renderPass?.setLit(lit);
  }

  /**
   * Gets the globe depth texture for post-processing effects.
   */
  getGlobeDepthTexture() {
    invariant(this._renderPass, "CustomRenderPass isn't initialized yet.");
    return this._renderPass.globeDepthCopyPass.texture;
  }

  /**
   * @internal
   * The composer buffer holding the scene depth the `mrt` pass left this
   * frame, or null before that pass exists or while it renders to the screen.
   */
  _getSceneDepthTarget(): WebGLRenderTarget | null {
    return this._renderPass?.sceneDepthTarget ?? null;
  }

  /**
   * Gets the globe normal texture for post-processing effects.
   */
  getGlobeNormalTexture() {
    invariant(this._renderPass, "CustomRenderPass isn't initialized yet.");
    return this._renderPass.globeNormalCopyPass.texture;
  }

  // The `*Uniform` getters return refs the view updates every frame. Bind the
  // ref itself to a material, not its current `value`.

  /** Uniform ref to {@link getGlobeDepthTexture}. */
  getGlobeDepthTextureUniform(): RefThree<Texture> {
    return this._commonUniforms.tGlobeDepth;
  }

  /** Uniform ref to {@link getGlobeNormalTexture}. */
  getGlobeNormalTextureUniform(): RefThree<Texture> {
    return this._commonUniforms.tGlobeNormal;
  }

  /** Uniform ref to the sky environment map. */
  getSkyEnvMapTextureUniform(): RefThree<Texture> {
    return this._commonUniforms.tSkyEnvMap;
  }

  /**
   * The view's water state, for a custom material that calls the water shader
   * chunk: `uniforms` holds what water materials share, and `createWaves` holds
   * one surface's waves. The first read of `uniforms` generates the wave
   * texture.
   */
  getWaterState(): WaterState {
    return this._commonUniforms.water;
  }

  /** Uniform ref to `[width, height, pixelRatio]` of the viewport in CSS pixels. */
  getViewportAndPixelRatioUniform(): RefThree<[number, number, number]> {
    return this._commonUniforms.viewportAndPixelRatio;
  }

  /** Uniform ref to the camera's `[near, far]`. */
  getFrustumNearFarUniform(): RefThree<[number, number]> {
    return this._commonUniforms.frustumNearFar;
  }

  /** Uniform ref to the camera frustum's `[top, bottom, right, left]` on the near plane. */
  getFrustumRatioUniform(): RefThree<[number, number, number, number]> {
    return this._commonUniforms.frustumRatio;
  }

  /** Uniform ref to the camera's inverse projection matrix. */
  getInverseProjectionMatrixUniform(): RefThree<Matrix4> {
    return this._commonUniforms.inverseProjectionMatrix;
  }

  /**
   * Uniform ref to the view's line dash atlas, which holds one dash pattern
   * per row. Rows come from {@link registerLineDash}.
   */
  getLineDashAtlasUniform(): RefThree<Texture> {
    return this._lineDashAtlas.uniform;
  }

  /**
   * Returns the row of the line dash atlas holding the pattern of `dashArray`
   * (alternating dash and gap lengths in line widths) drawn with `cap`, adding
   * it on first use. A solid line is row `0`. Every call holds the row until a
   * matching {@link releaseLineDash}.
   */
  registerLineDash(
    dashArray: readonly number[] | null | undefined,
    cap?: LineCap,
  ): number {
    return this._lineDashAtlas.register(dashArray, cap);
  }

  /**
   * Ends one {@link registerLineDash} of `row`, once nothing draws with it.
   * A row no registration holds is reused for another pattern.
   */
  releaseLineDash(row: number): void {
    this._lineDashAtlas.release(row);
  }

  /** @internal */
  _dispose(): void {
    this._lineDashAtlas.dispose();
  }

  /** Uniform ref to the frame timestamp passed to `preUpdate`. */
  getTimeUniform(): RefThree<number> {
    return this._commonUniforms.time;
  }

  /**
   * Uniform ref to the height (never positive) the ellipsoid is shrunk by
   * for horizon culling, bound as `nvrHorizonMinHeight` by materials whose
   * shaders horizon-cull.
   */
  getHorizonMinHeightUniform(): { value: number } {
    return this._commonUniforms.horizonMinHeight;
  }

  /**
   * Gets the main render target which includes G-buffer.
   */
  getRenderTarget() {
    invariant(this._renderPass, "CustomRenderPass isn't initialized yet.");
    return this._renderPass.gbufferRenderTarget;
  }

  /**
   * Gets the scene normal texture from the G-buffer.
   */
  getNormalTexture() {
    invariant(this._renderPass, "CustomRenderPass isn't initialized yet.");
    const index = this._renderPass.textureIndex.normal;
    return index === undefined
      ? undefined
      : this._renderPass.gbufferRenderTarget.textures[index];
  }

  /**
   * Gets the effect IDs texture from the G-buffer.
   * `undefined` when the view disabled `buffers.selectiveEffect`.
   */
  getEffectIdsTexture(): Texture | undefined {
    invariant(this._renderPass, "CustomRenderPass isn't initialized yet.");
    const index = this._renderPass.textureIndex.effectIds;
    return index === undefined
      ? undefined
      : this._renderPass.gbufferRenderTarget.textures[index];
  }

  /**
   * Gets the emissive texture from the G-buffer.
   * `undefined` when the view disabled `buffers.emissive`.
   */
  getEmissiveTexture(): Texture | undefined {
    invariant(this._renderPass, "CustomRenderPass isn't initialized yet.");
    const index = this._renderPass.textureIndex.emissive;
    return index === undefined
      ? undefined
      : this._renderPass.gbufferRenderTarget.textures[index];
  }

  /**
   * Gets the shadow texture (R=shadow amount, 0=lit..1=fully shadowed) from
   * the G-buffer. `undefined` unless an active effect requires the `shadow`
   * buffer.
   */
  getShadowTexture(): Texture | undefined {
    invariant(this._renderPass, "CustomRenderPass isn't initialized yet.");
    const index = this._renderPass.textureIndex.shadow;
    return index === undefined
      ? undefined
      : this._renderPass.gbufferRenderTarget.textures[index];
  }

  // --- Descriptor query ---

  /** @internal Iterate over all registered effect descriptors. */
  _getEffects(): Generator<EffectHandle> {
    return this.layersManager.getEffectDescs();
  }

  /** @internal Iterate over all registered light descriptors. */
  _getLights(): Generator<LightHandle> {
    return this.layersManager.getLightDescs();
  }

  /** @internal Iterate over all registered mesh descriptors. */
  _getMeshes(): Generator<MeshHandle> {
    return this.layersManager.getMeshDescs();
  }

  /** @internal Iterate over all registered motion descriptors. */
  _getMotions(): Generator<MotionHandle> {
    return this.layersManager.getMotionDescs();
  }

  /**
   * Finds an active effect descriptor by its `key` (e.g. `"mrt"`,
   * `"selectiveBloom"`). Returns the first match, or `undefined`.
   */
  findEffect<T extends EffectDesc = EffectDesc>(key: string): T | undefined {
    for (const handle of this._getEffects()) {
      if (handle.ref.getKey() === key) return handle.ref as T;
    }
    return undefined;
  }

  /**
   * Finds the first active light descriptor registered under `key` (e.g.
   * `"sun"`), for inheriting the scene's lighting in a custom effect.
   */
  findLight<T extends LightDesc = LightDesc>(key: string): T | undefined {
    const LightClass = this._registries?.light.getConstructor(key);
    if (!LightClass) return undefined;
    for (const handle of this._getLights()) {
      if (handle.ref instanceof LightClass) return handle.ref as T;
    }
    return undefined;
  }

  /**
   * Finds an active mesh descriptor by its registered key (e.g. `"box"`,
   * `"gltfModel"`). Returns the first match, or `undefined`.
   */
  findMesh<T extends MeshDesc = MeshDesc>(key: string): T | undefined {
    const MeshClass = this._registries?.mesh.getConstructor(key);
    if (!MeshClass) return undefined;
    for (const handle of this._getMeshes()) {
      if (handle.ref instanceof MeshClass) return handle.ref as T;
    }
    return undefined;
  }

  /**
   * Finds an active motion descriptor by its registered key (e.g.
   * `"sampledPositions"`). Returns the first match, or `undefined`.
   */
  findMotion<T extends MotionDesc = MotionDesc>(key: string): T | undefined {
    const MotionClass = this._registries?.motion.getConstructor(key);
    if (!MotionClass) return undefined;
    for (const handle of this._getMotions()) {
      if (handle.ref instanceof MotionClass) return handle.ref as T;
    }
    return undefined;
  }

  /**
   * Register a material for CSM shadow rendering.
   * @experimental This API may change or be removed in future versions.
   */
  applyShadowMaterial(material: Material): void {
    this.emit("shadowApplied", material);
  }

  /**
   * Unregister a material from CSM shadow rendering.
   * @experimental This API may change or be removed in future versions.
   */
  removeShadowMaterial(material: Material): void {
    this.emit("shadowRemoved", material);
  }

  // --- Picking registration ---

  /**
   * Generate a new unique global batch ID for picking.
   * The returned ID is in the 24-bit RGB color range (1..0xffffff).
   */
  genGlobalBatchId(): number | undefined {
    return this._core?.genGlobalBatchId();
  }

  /**
   * Register a pickable mesh so the picking system can discover it.
   * @param key - Unique key (typically the descriptor ID).
   * @param mesh - Any {@link PickableMesh} implementation. Implementers
   *   must also be an `Object3D` so the pick pass can re-parent the
   *   renderable into its dedicated scene.
   */
  registerPickableMesh(key: string, mesh: PickableMesh & Object3D): void {
    this._meshes?.set(key, mesh);
    this._pickables.set(key, mesh);
  }

  /**
   * Unregister a pickable mesh from the picking system.
   * @param key - The key used during registration.
   */
  unregisterPickableMesh(key: string): void {
    // Keep an engine product that has since taken over the key.
    if (this._meshes?.get(key) === this._pickables.get(key)) {
      this._meshes?.delete(key);
    }
    this._pickables.delete(key);
  }

  /**
   * Register how the global batch ids a descriptor generated resolve into
   * the feature a pick reports (`featureClick`, `featureHover`, …). Picks of
   * batch ids that no layer feature owns go to the resolvers in turn; the
   * first that returns a feature wins.
   * @param key - Unique key (typically the descriptor ID).
   */
  registerPickResolver(key: string, resolve: PickResolver): void {
    this._pickResolvers.set(key, resolve);
  }

  /** Unregister a resolver of {@link registerPickResolver}. */
  unregisterPickResolver(key: string): void {
    this._pickResolvers.delete(key);
  }

  /** @internal The feature a registered resolver reports for `batchId`. */
  _resolvePick(batchId: number): PickedFeature | undefined {
    for (const resolve of this._pickResolvers.values()) {
      const feature = resolve(batchId);
      if (feature) return feature;
    }
    return undefined;
  }

  /** @internal Whether `obj` is the pickable a descriptor registered as `key`. */
  _isDescriptorPickable(key: string, obj: Object3D): boolean {
    return this._pickables.get(key) === obj;
  }
}
