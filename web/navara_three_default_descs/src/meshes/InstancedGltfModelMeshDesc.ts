import type ThreeView from "@navaramap/three";
import {
  Color,
  MeshDesc,
  PickableMultiInstancedMeshWrapper,
  type MeshConfig,
  type MotionBinding,
  type MotionTarget,
  type MeshUpdate,
  type PassKey,
  type ViewContext,
  createGltfLoader,
} from "@navaramap/three";
import {
  Cache,
  Color as ThreeColor,
  Group,
  InstancedMesh,
  Material,
  Matrix4,
  Mesh,
  Object3D,
  Quaternion,
  SkinnedMesh,
  Texture,
  Vector3,
} from "three";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import invariant from "tiny-invariant";

import {
  createClipPlayer,
  playClip,
  setClipLoop,
  setClipSpeed,
  stopClip,
  type ClipPlayer,
} from "./gltf/clipPlayer";
import { disposeModel } from "./gltf/disposeModel";
import {
  applyTransformToObject,
  composeInstanceTransform,
  createInstances,
  createSkinnedInstance,
  createSubMeshes,
  hasSkinnedMesh,
  modelMaterials,
  patchSceneForModelRTE,
  writeInstanceAt,
  type ModelChildConfig,
  type SubMesh,
} from "./gltf/instancedModel";
import { createModelRTE, setModelRTEPosition } from "./gltf/modelRte";
import { MotionPhases } from "./gltf/motionPhases";

export type { ModelChildConfig };

export type InstancedModelsDescription = {
  url: string;
  castShadow?: boolean;
  receiveShadow?: boolean;

  /** Emissive color written to the MRT emissive slot (shared across all instances). */
  emissiveColor?: Color;
  /** Multiplier on the emissive color (default 0 = no emission). */
  emissiveIntensity?: number;

  /** Opacity of the material (0–1). */
  opacity?: number;
  /** Enable alpha blending when true. */
  transparent?: boolean;

  /** Animation clip name to play (shared across all instances). */
  animationActiveClip?: string;
  /** Playback speed (default 1). Shared across all instances. */
  animationSpeed?: number;
  /** Whether the clip loops (default true). */
  animationLoop?: boolean;
  /** Auto-start the configured clip on load (default false). */
  animationAutoPlay?: boolean;

  children?: ModelChildConfig[];

  /**
   * While a motion moves the models: the smallest diameter, in pixels, of a
   * model's bounding sphere on screen; a farther one is drawn larger.
   * Default 0.
   */
  minimumPixelSize?: number;
  /**
   * While a motion moves the models: the number of groups the objects are
   * split into, each playing the clip a share of its cycle ahead of the one
   * before (group k by k / `motionPhases` of the cycle), so that objects of
   * different groups are in different poses. A looping clip only. Rounded
   * down, from 1 to 32 (default 1); each group adds a draw per mesh node.
   */
  motionPhases?: number;
  /**
   * While a motion moves the models: the name of the object property that
   * puts each object in a group of {@link motionPhases}: a fraction of the
   * cycle from 0 to 1 (the fractional part of other numbers), the group being
   * `floor(fraction × motionPhases)`; group 0 for an object without a number
   * there. Without it, objects go to the groups in turn.
   */
  motionPhaseProperty?: string;
};

type Description = {
  gltfModels?: InstancedModelsDescription;
};

type DescriptionUpdate = {
  gltfModels?: Partial<InstancedModelsDescription>;
};

export type InstancedGltfModelMeshConfig = MeshConfig &
  Description & { pickable?: boolean };

export type InstancedGltfModelMeshUpdate = MeshUpdate & DescriptionUpdate;

export type InstancedGltfModelEvent = {
  load: () => void;
  error: (error: unknown) => void;
  needsUpdate: () => void;
};

const DEFAULT_CAPACITY = 64;
const GROWTH_FACTOR = 2;

const TEXTURE_SLOTS = [
  "map",
  "normalMap",
  "metalnessMap",
  "roughnessMap",
  "emissiveMap",
  "aoMap",
] as const;

function hasMissingTextureData(gltf: GLTF): boolean {
  let missing = false;
  gltf.scene.traverse((o) => {
    if (missing) return;
    const mats = (o as Mesh).material;
    if (!mats) return;
    const list = Array.isArray(mats) ? mats : [mats];
    for (const mat of list) {
      const slots = mat as unknown as Record<
        string,
        Texture | null | undefined
      >;
      for (const slot of TEXTURE_SLOTS) {
        const tex = slots[slot];
        if (tex && tex.source && tex.source.data == null) {
          missing = true;
          return;
        }
      }
    }
  });
  return missing;
}

const _T = new Matrix4();
const _composed = new Matrix4();
const _tempColor = new ThreeColor();

/**
 * Instanced GLTF model descriptor.
 *
 * Loads a GLTF once, then fans out every `Mesh` node into a sibling
 * `InstancedMesh` sharing one per-instance matrix slot per model instance.
 *
 * Two internal paths are selected based on the model contents:
 *
 * - **Non-skinned path (instanced):** every `Mesh` node becomes an
 *   `InstancedMesh`. All instances share one `AnimationMixer` running on the
 *   source scene; per-frame, we re-sample each source mesh's `matrixWorld` and
 *   rewrite every instance's matrix as `T_i * sourceLocal_s`. Node-TRS and
 *   morph-target animations both play back correctly.
 * - **Skinned path (per-instance clone fallback):** because three.js's core
 *   `InstancedMesh` cannot apply skinning, skinned GLTFs fall back to one
 *   `SkeletonUtils.clone` per instance, each with its own `AnimationMixer`.
 *   This gives up instanced rendering for the skinned parts, but keeps the
 *   same desc API and plays shared clips in lockstep across clones.
 *
 * While a motion moves the models, both draw nothing and a
 * {@link MotionPhases} draws one model per object instead, skinned or not.
 *
 * Limitations:
 * - Skinned-path picking works only while a motion moves the models
 *   (`batchIds` is empty otherwise).
 */
export class InstancedGltfModelMeshDesc
  extends MeshDesc<
    InstancedGltfModelMeshConfig,
    InstancedGltfModelMeshUpdate,
    Group,
    InstancedGltfModelEvent
  >
  implements MotionTarget
{
  private config: InstancedGltfModelMeshConfig;
  private loader = createGltfLoader();
  private gltf: GLTF | null = null;

  // Non-skinned (instanced) path
  private subMeshes: SubMesh[] = [];
  private capacity = 0;

  // Skinned fallback path: one cloned scene per instance, parallel to `anims`.
  private hasSkinned = false;
  private skinnedScenes: Object3D[] = [];

  // Animation slots. Non-skinned: 0 or 1 entry driving gltf.scene.
  // Skinned: one per cloned instance, parallel to `skinnedScenes`.
  private anims: ClipPlayer[] = [];
  /** The clip {@link playAnimation} plays, whatever draws the models. */
  private playing?: string;

  // Shared
  private configs: ModelChildConfig[] = [];
  private lastUpdateTime?: number;
  /**
   * Whether a clip was running at the last {@link update}. When none was, the
   * time until the next update does not advance the clips: the view rendered
   * no frame for them in between.
   */
  private running = false;

  private pickWrapper?: PickableMultiInstancedMeshWrapper;

  private motionBinding?: MotionBinding;
  /** The binding {@link checkMotion} accepted for the loaded model, not checked again when moved. */
  private checkedMotion?: MotionBinding;
  /** The last refusal logged, so binding the same motion again does not repeat it. */
  private loggedRefusal?: string;
  /** The models a motion moves, made at the first check or bind and kept until destroyed. */
  private motionModels?: MotionPhases;
  /** Whether {@link motionModels} draws a motion's objects. */
  private moved = false;
  /** `children` was updated while moved, to be drawn once the motion lets go. */
  private childrenChanged = false;

  // RTE (Relative-To-Eye) state
  // `raw.matrixWorld` is decomposed into an anchor translation, which goes to
  // these uniforms, and a residual rotation+scale kept on `raw.matrixWorld`
  // with translation zeroed.
  private rte = createModelRTE();

  constructor(
    view: ThreeView,
    ctx: ViewContext,
    config: InstancedGltfModelMeshConfig,
  ) {
    super(view, ctx, config);
    this.config = config;
  }

  get batchIds(): readonly number[] {
    if (this.moved) return this.motionModels?.batchIds ?? [];
    return this.pickWrapper?.batchIds ?? [];
  }

  get count(): number {
    if (this.moved) return this.motionBinding?.objects.length ?? 0;
    return this.configs.length;
  }

  /** Names of animation clips found in the GLTF. Available after `load`. */
  get animationClips(): readonly string[] {
    return this.gltf ? this.gltf.animations.map((c) => c.name) : [];
  }

  createMesh(): Group {
    const root = new Group();
    const cfg = this.config.gltfModels;

    if (cfg?.url) {
      this.loadModel(cfg.url, root).catch((err) => {
        console.error("Failed to load instanced GLTF model:", err);
        this.emit("error", err);
      });
    }
    return root;
  }

  /**
   * Render into the MRT G-buffer rather than the plain opaque pass, so the
   * instances contribute their normal/depth to deferred lighting (aerial
   * perspective, irradiance). The opaque pass writes only color into a
   * single-attachment target, which would leave the models wearing the
   * terrain's G-buffer normal. (Matches the descriptor's pre-revert default.)
   */
  protected override getPassKey(): PassKey {
    return "mrt";
  }

  override onCreate(): void {
    super.onCreate();
    // MeshDesc.applyTransform has just populated `raw.matrixWorld` from the
    // user-supplied `matrixWorld` (and any local TRS). Decompose it so the
    // anchor translation lives in RTE uniforms instead of the world matrix.
    this.captureAnchorFromMatrixWorld();
  }

  /**
   * Pulls the translation out of `raw.matrixWorld` into RTE uniforms, and
   * rebuilds `raw.matrixWorld` with rotation+scale only. Safe to call again
   * after the user updates `matrixWorld`.
   */
  private captureAnchorFromMatrixWorld(): void {
    if (!this.raw) return;

    // `MeshDesc.applyTransform` only writes `raw.matrixWorld` directly when
    // the descriptor's `matrixWorld` (or `geodetic`, which resolves to a
    // world frame the same way — see `MeshDesc.applyTransform`) is set. For
    // the `matrix`-only and local-TRS paths it leaves matrixWorld stale, so
    // decomposing it would pull an identity anchor on the first capture.
    // Also, after our first capture we disable
    // `matrixAutoUpdate`/`matrixWorldAutoUpdate` below, so we can't rely on
    // three.js to recompute matrixWorld on subsequent captures either —
    // refresh it explicitly from the authoritative source.
    if (this.matrixWorld || this.geodetic) {
      // applyTransform already populated raw.matrixWorld.
    } else if (this.matrix) {
      // applyTransform already populated raw.matrix (including any local TRS).
      this.raw.matrixWorld.copy(this.raw.matrix);
    } else {
      // Local-TRS only: applyTransform set raw.position/quaternion/scale.
      this.raw.matrix.compose(
        this.raw.position,
        this.raw.quaternion,
        this.raw.scale,
      );
      this.raw.matrixWorld.copy(this.raw.matrix);
    }

    const q = new Quaternion();
    const s = new Vector3();
    const p = new Vector3();
    this.raw.matrixWorld.decompose(p, q, s);

    setModelRTEPosition(this.rte, p);

    // Rebuild matrixWorld with translation zeroed so the shader sees a
    // modelMatrix that only carries rotation+scale. The residual rotation+
    // scale still matters for orienting the whole group (e.g. NUE frame).
    this.raw.matrixAutoUpdate = false;
    this.raw.matrixWorldAutoUpdate = false;
    this.raw.matrixWorld.compose(new Vector3(0, 0, 0), q, s);
    this.raw.position.set(0, 0, 0);
    this.raw.quaternion.copy(q);
    this.raw.scale.copy(s);
  }

  /**
   * A terrain-height observation (under `geodetic` + `heightReference:
   * "terrain"`) must redo the RTE anchor capture, not just the base class's
   * direct `matrixWorld` write — the RTE position uniforms would
   * otherwise go stale while `matrixWorld` moved out from under them.
   */
  protected override reapplyGeodeticFrame(): void {
    super.reapplyGeodeticFrame();
    this.captureAnchorFromMatrixWorld();
  }

  /** Registers every material of the loaded scene for shadows and draws it with RTE. */
  private setupMaterials(scene: Object3D): void {
    for (const material of modelMaterials(scene)) {
      this.ctx.applyShadowMaterial(material);
    }
    patchSceneForModelRTE(scene, this.rte);
  }

  /**
   * Apply the shared material overrides (`emissiveColor` / `emissiveIntensity` /
   * `opacity` / `transparent`) from the config to every material reachable from
   * `root`. Loaded GLTF materials expose a standard `emissive` color, which
   * feeds the emissive MRT slot the same way the non-instanced meshes do.
   */
  private applyMaterialOverrides(root: Object3D | null | undefined): void {
    if (!root) return;
    const cfg = this.config.gltfModels;
    if (
      cfg?.emissiveColor === undefined &&
      cfg?.emissiveIntensity === undefined &&
      cfg?.opacity === undefined &&
      cfg?.transparent === undefined
    ) {
      return;
    }
    root.traverse((o) => {
      const m = (o as Mesh).material as Material | Material[] | undefined;
      if (!m) return;
      const mats = Array.isArray(m) ? m : [m];
      for (const mat of mats) {
        const target = mat as Material & {
          emissive?: ThreeColor;
          emissiveIntensity?: number;
        };
        if (target.emissive) {
          if (cfg.emissiveColor !== undefined) {
            target.emissive.set(cfg.emissiveColor.raw);
          }
          if (cfg.emissiveIntensity !== undefined) {
            target.emissiveIntensity = cfg.emissiveIntensity;
          }
        }
        if (cfg.opacity !== undefined) mat.opacity = cfg.opacity;
        if (cfg.transparent !== undefined) {
          mat.transparent = cfg.transparent;
          mat.needsUpdate = true;
        }
      }
    });
  }

  private async loadModel(url: string, root: Group): Promise<void> {
    let gltf = await this.loader.loadAsync(url);
    if (this.destroyed) {
      disposeModel(gltf.scene);
      return;
    }
    // three.js's `ImageBitmapLoader` caches the in-flight fetch promise but its
    // terminal `.then` does not return the resolved bitmap (three r184,
    // src/loaders/ImageBitmapLoader.js line 181). When a second
    // `GLTFLoader.loadAsync` for the same URL subscribes to that cached
    // promise, its callback receives `undefined`, so the resulting textures
    // have `source.data === null` and render solid black. Detect that and
    // reload with `three.Cache` briefly off — by then the first load has
    // populated its real bitmaps, so the retry isn't racing anyone.
    if (hasMissingTextureData(gltf)) {
      const wasEnabled = Cache.enabled;
      Cache.enabled = false;
      try {
        gltf = await this.loader.loadAsync(url);
      } finally {
        Cache.enabled = wasEnabled;
      }
      if (this.destroyed) {
        disposeModel(gltf.scene);
        return;
      }
    }
    this.gltf = gltf;

    // Detect skinned meshes — if any, we fall back to per-instance clones
    this.hasSkinned = hasSkinnedMesh(gltf.scene);

    gltf.scene.updateMatrixWorld(true);
    this.setupMaterials(gltf.scene);

    const initialConfigs = this.config.gltfModels?.children ?? [];

    if (this.hasSkinned) {
      this.initSkinnedPath(root, initialConfigs);
    } else {
      this.initInstancedPath(root, initialConfigs);
    }

    this.configs = [...initialConfigs];

    this.applyMaterialOverrides(root);
    this.applyLit();
    if (this.motionBinding) this.applyMotion();

    const cfg = this.config.gltfModels;
    if (cfg?.animationAutoPlay && cfg.animationActiveClip) {
      this.playAnimation(cfg.animationActiveClip);
    }

    this.emit("needsUpdate");
    this.emit("load");
  }

  // ---------- Animation (shared) ----------

  /** A player whose mixer drives `target`. */
  private createAnim(target: Object3D): ClipPlayer {
    invariant(this.gltf, "GLTF must be loaded before createAnim");
    const cfg = this.config.gltfModels;
    return createClipPlayer(
      target,
      this.gltf.animations,
      cfg?.animationSpeed ?? 1,
      cfg?.animationLoop ?? true,
    );
  }

  playAnimation(name: string): void {
    if (!this.gltf) return;
    if (!this.gltf.animations.some((clip) => clip.name === name)) {
      console.warn(`Animation "${name}" not found`);
      return;
    }
    this.playing = name;
    for (const a of this.anims) playClip(a, name);
    if (this.moved) this.motionModels?.play(name);
    this.emit("needsUpdate");
  }

  stopAnimation(): void {
    if (!this.gltf) return;
    this.playing = undefined;
    for (const a of this.anims) stopClip(a);
    this.motionModels?.stop();
    this.emit("needsUpdate");
  }

  // ---------- Non-skinned (instanced) path ----------

  private initInstancedPath(
    root: Group,
    initialConfigs: ModelChildConfig[],
  ): void {
    invariant(this.gltf, "GLTF must be loaded before initInstancedPath");
    const gltf = this.gltf;
    this.capacity = Math.max(initialConfigs.length, DEFAULT_CAPACITY);
    const modelCfg = this.config.gltfModels;

    this.subMeshes = createSubMeshes(
      gltf.scene,
      initialConfigs,
      this.capacity,
      modelCfg ?? {},
      this.rte,
    );
    for (const { inst } of this.subMeshes) root.add(inst);

    if (gltf.animations.length > 0) {
      this.anims.push(this.createAnim(gltf.scene));
    }

    if (this.config.pickable) {
      const meshes = this.subMeshes.map((s) => s.inst);
      this.pickWrapper = new PickableMultiInstancedMeshWrapper(
        root,
        meshes,
        initialConfigs.length,
        this.ctx,
      );
      this.ctx.registerPickableMesh(this.id, this.pickWrapper);
    }
  }

  /**
   * Rewrite every instance's matrix for every sub-mesh using the
   * current per-frame `sourceMesh.matrixWorld` instead of the baked local.
   * Only needed when the mixer actually moves node TRS.
   */
  private resampleAndRewriteAll(): void {
    for (const { inst, sourceMesh } of this.subMeshes) {
      for (let i = 0; i < this.configs.length; i++) {
        composeInstanceTransform(this.configs[i], _T);
        _composed.multiplyMatrices(_T, sourceMesh.matrixWorld);
        inst.setMatrixAt(i, _composed);
      }
      inst.instanceMatrix.needsUpdate = true;
    }
  }

  // ---------- Skinned fallback path ----------

  private initSkinnedPath(
    root: Group,
    initialConfigs: ModelChildConfig[],
  ): void {
    invariant(this.gltf, "GLTF must be loaded before initSkinnedPath");
    for (const cfg of initialConfigs) {
      this.addSkinnedInstance(root, cfg);
    }

    if (this.config.pickable && initialConfigs.length > 0) {
      console.warn(
        "InstancedGltfModelMeshDesc: skinned GLTFs are picked only while a motion moves them, not when drawn from `children`.",
      );
    }
  }

  private addSkinnedInstance(root: Group, config: ModelChildConfig): void {
    invariant(this.gltf, "GLTF must be loaded before addSkinnedInstance");
    const scene = createSkinnedInstance(
      this.gltf.scene,
      config,
      this.config.gltfModels ?? {},
      this.rte,
    );
    root.add(scene);
    this.skinnedScenes.push(scene);
    this.anims.push(this.createAnim(scene));
  }

  // ---------- Motion ----------

  /**
   * Whether a motion moves the models. Meanwhile the instance methods
   * (`add`, `removeAt`, `updateAt`, `clear`, `replaceAll`) throw.
   */
  get movedByMotion(): boolean {
    return this.moved;
  }

  /**
   * Throws when a motion cannot move the model's meshes with `binding`
   * (`checkInstanceMotion`). Before the model loads, the check runs when it
   * is moved.
   */
  override checkMotion(binding: MotionBinding): void {
    if (!this.gltf || !this.raw) return;
    this.models().check(binding);
    this.checkedMotion = binding;
  }

  /** The models a motion moves, made on first use. */
  private models(): MotionPhases {
    invariant(this.gltf && this.raw, "GLTF must be loaded before it moves");
    if (!this.motionModels) {
      const cfg = this.config.gltfModels;
      this.motionModels = new MotionPhases(this.gltf, this.ctx, {
        id: this.id,
        castShadow: cfg?.castShadow ?? false,
        receiveShadow: cfg?.receiveShadow ?? false,
        pickable: this.config.pickable ?? false,
        speed: cfg?.animationSpeed ?? 1,
        loop: cfg?.animationLoop ?? true,
      });
      this.raw.add(this.motionModels.root);
      this.motionModels.setShown(this.visible);
    }
    return this.motionModels;
  }

  /**
   * The motion's binding, or `undefined` when the meshes refuse it. Loaded
   * or rebuilt after `checkMotion` ran, nothing can throw to the caller, so
   * a refusal is reported.
   */
  private acceptedBinding(): MotionBinding | undefined {
    const binding = this.motionBinding;
    const checked = this.checkedMotion;
    this.checkedMotion = undefined;
    if (!binding || binding === checked) return binding;
    try {
      this.models().check(binding);
      this.loggedRefusal = undefined;
      return binding;
    } catch (error) {
      const message = `Motion "${binding.motionId}" cannot move mesh "${this.id}":\n${(error as Error).message}`;
      if (message !== this.loggedRefusal) console.error(message);
      this.loggedRefusal = message;
      return undefined;
    }
  }

  /** Moves one model per object of `binding`; `undefined` draws `children` again. */
  bindMotion(binding: MotionBinding | undefined): void {
    this.motionBinding = binding;
    this.applyMotion();
  }

  private applyMotion(): void {
    if (!this.gltf || !this.raw) return;
    const binding = this.acceptedBinding();
    if (!binding) {
      this.motionModels?.unbind();
      this.showOwnModels(true);
      return;
    }
    const cfg = this.config.gltfModels;
    const models = this.models();
    try {
      models.bind(binding, {
        phases: cfg?.motionPhases,
        clip: this.playing,
        phaseProperty: cfg?.motionPhaseProperty,
        instanceMatrix: this.composeLocalTransform(),
        minimumPixelSize: cfg?.minimumPixelSize,
      });
    } catch (error) {
      this.showOwnModels(true);
      throw error;
    }
    this.showOwnModels(false);
    // The copies of groups made by this bind take the current settings.
    this.applyMaterialOverrides(models.root);
    this.applyLit();
    this.emit("needsUpdate");
  }

  /** Shows or hides the models of `children`, which a motion's replace. */
  private showOwnModels(shown: boolean): void {
    this.moved = !shown;
    for (const { inst } of this.subMeshes) inst.visible = shown;
    for (const scene of this.skinnedScenes) scene.visible = shown;
    if (shown && this.childrenChanged) {
      this.childrenChanged = false;
      this.replaceAll(this.config.gltfModels?.children ?? []);
    }
  }

  private assertNotMoved(): void {
    if (this.moved) {
      throw new Error(
        `Mesh "${this.id}": its models are moved by motion "${this.motionBinding?.motionId}"`,
      );
    }
  }

  // ---------- Public instance API ----------

  /** Add a new instance. Returns its index. */
  add(config: ModelChildConfig): number {
    this.assertNotMoved();
    if (this.hasSkinned) {
      const root = this.raw;
      invariant(root, "Must be created before add()");
      this.addSkinnedInstance(root, config);
      this.configs.push(config);

      if (this.playing) {
        playClip(this.anims[this.anims.length - 1], this.playing);
      }

      this.emit("needsUpdate");
      return this.configs.length - 1;
    }

    if (this.configs.length >= this.capacity) this.grow();
    const index = this.configs.length;
    this.configs.push(config);
    for (const { inst } of this.subMeshes) inst.count = this.configs.length;
    writeInstanceAt(this.subMeshes, index, config);
    this.pickWrapper?.addInstance();
    this.emit("needsUpdate");
    return index;
  }

  removeAt(index: number): void {
    this.assertNotMoved();
    if (index < 0 || index >= this.configs.length) {
      throw new Error(`Index ${index} out of bounds`);
    }

    if (this.hasSkinned) {
      this.anims[index].mixer.stopAllAction();
      this.raw?.remove(this.skinnedScenes[index]);

      const last = this.configs.length - 1;
      if (index !== last) {
        this.anims[index] = this.anims[last];
        this.skinnedScenes[index] = this.skinnedScenes[last];
        this.configs[index] = this.configs[last];
      }
      this.anims.pop();
      this.skinnedScenes.pop();
      this.configs.pop();
      this.emit("needsUpdate");
      return;
    }

    const last = this.configs.length - 1;
    if (index !== last) {
      this.configs[index] = this.configs[last];
      writeInstanceAt(this.subMeshes, index, this.configs[index]);
    }
    this.configs.pop();
    for (const { inst } of this.subMeshes) inst.count = this.configs.length;
    this.pickWrapper?.removeInstanceAt(index);
    this.emit("needsUpdate");
  }

  updateAt(index: number, config: Partial<ModelChildConfig>): void {
    this.assertNotMoved();
    if (index < 0 || index >= this.configs.length) {
      throw new Error(`Index ${index} out of bounds`);
    }
    const merged = { ...this.configs[index], ...config };
    this.configs[index] = merged;

    if (this.hasSkinned) {
      applyTransformToObject(this.skinnedScenes[index], merged);
    } else {
      writeInstanceAt(this.subMeshes, index, merged);
    }
    this.emit("needsUpdate");
  }

  clear(): void {
    this.assertNotMoved();
    if (this.hasSkinned) {
      for (let i = 0; i < this.anims.length; i++) {
        this.anims[i].mixer.stopAllAction();
        this.raw?.remove(this.skinnedScenes[i]);
      }
      this.anims = [];
      this.skinnedScenes = [];
      this.configs = [];
      this.emit("needsUpdate");
      return;
    }

    this.configs = [];
    for (const { inst } of this.subMeshes) {
      inst.count = 0;
      inst.instanceMatrix.needsUpdate = true;
    }
    this.pickWrapper?.clearInstances();
    this.emit("needsUpdate");
  }

  replaceAll(configs: ModelChildConfig[]): void {
    this.assertNotMoved();
    if (this.hasSkinned) {
      this.clear();
      const root = this.raw;
      invariant(root, "Must be created before replaceAll()");
      for (const c of configs) this.addSkinnedInstance(root, c);
      this.configs = [...configs];

      if (this.playing) this.playAnimation(this.playing);
      this.emit("needsUpdate");
      return;
    }

    while (configs.length > this.capacity) this.grow();
    this.configs = [...configs];
    for (const { inst } of this.subMeshes) inst.count = configs.length;
    for (let i = 0; i < configs.length; i++)
      writeInstanceAt(this.subMeshes, i, configs[i]);
    this.pickWrapper?.replaceAll(configs.length);
    this.emit("needsUpdate");
  }

  private grow(): void {
    const newCapacity = Math.max(
      this.capacity * GROWTH_FACTOR,
      DEFAULT_CAPACITY,
    );
    const oldCount = this.configs.length;
    const root = this.raw;
    invariant(root, "Must be created before growing");

    const newSubs: typeof this.subMeshes = [];
    for (const { inst, sourceMesh, sourceLocal } of this.subMeshes) {
      const newInst = createInstances(sourceMesh, newCapacity, inst, this.rte);
      newInst.count = oldCount;

      const m = new Matrix4();
      for (let i = 0; i < oldCount; i++) {
        inst.getMatrixAt(i, m);
        newInst.setMatrixAt(i, m);
      }
      newInst.instanceMatrix.needsUpdate = true;

      if (inst.instanceColor) {
        for (let i = 0; i < oldCount; i++) {
          inst.getColorAt(i, _tempColor);
          newInst.setColorAt(i, _tempColor);
        }
        if (newInst.instanceColor) newInst.instanceColor.needsUpdate = true;
      }

      root.remove(inst);
      root.add(newInst);
      inst.dispose();

      newSubs.push({ inst: newInst, sourceMesh, sourceLocal });
    }
    this.subMeshes = newSubs;
    this.capacity = newCapacity;

    this.pickWrapper?.syncMeshes(this.subMeshes.map((s) => s.inst));
  }

  update(time: number): void {
    const delta =
      this.running && this.lastUpdateTime !== undefined
        ? (time - this.lastUpdateTime) / 1000
        : 0;
    this.lastUpdateTime = time;
    this.running = false;

    // While moved, only the motion's models play.
    const models = this.moved ? this.motionModels : undefined;
    const players = models?.players ?? this.anims;
    // Only step mixers when an action is set. A loaded-but-idle GLTF (clips
    // present, currentAction null) has nothing to advance.
    if (!players.some((a) => a.currentAction)) return;

    if (models) {
      models.update(delta);
    } else {
      for (const a of this.anims) a.mixer.update(delta);
      if (!this.hasSkinned) {
        this.gltf?.scene.updateMatrixWorld(true);
        this.resampleAndRewriteAll();
      }
    }

    // The next frame only while a shown clip still advances: not while
    // hidden, not at speed 0, nor once a clip that does not loop has ended.
    this.running = players.some((a) => a.currentAction?.isRunning());
    if (this.running && this.visible) this.emit("needsUpdate");
  }

  onUpdateConfig(updates: InstancedGltfModelMeshUpdate): void {
    if (updates.gltfModels !== undefined) {
      const u = updates.gltfModels;

      if (u.castShadow !== undefined || u.receiveShadow !== undefined) {
        if (this.hasSkinned) {
          for (const scene of this.skinnedScenes) {
            scene.traverse((o) => {
              if (o instanceof Mesh || o instanceof SkinnedMesh) {
                if (u.castShadow !== undefined) o.castShadow = u.castShadow;
                if (u.receiveShadow !== undefined)
                  o.receiveShadow = u.receiveShadow;
              }
            });
          }
        } else {
          for (const { inst } of this.subMeshes) {
            if (u.castShadow !== undefined) inst.castShadow = u.castShadow;
            if (u.receiveShadow !== undefined)
              inst.receiveShadow = u.receiveShadow;
          }
        }
        this.motionModels?.setShadows(u.castShadow, u.receiveShadow);
      }

      if (u.animationSpeed !== undefined) {
        for (const anim of this.anims) setClipSpeed(anim, u.animationSpeed);
        this.motionModels?.setSpeed(u.animationSpeed);
      }
      if (u.animationLoop !== undefined) {
        for (const anim of this.anims) setClipLoop(anim, u.animationLoop);
        this.motionModels?.setLoop(u.animationLoop);
      }
      if (u.animationActiveClip !== undefined) {
        this.playAnimation(u.animationActiveClip);
      }

      if (u.children !== undefined) {
        if (this.moved) this.childrenChanged = true;
        else this.replaceAll(u.children);
      }

      this.config.gltfModels = {
        ...this.config.gltfModels,
        ...u,
      } as InstancedModelsDescription;

      if (
        u.emissiveColor !== undefined ||
        u.emissiveIntensity !== undefined ||
        u.opacity !== undefined ||
        u.transparent !== undefined
      ) {
        this.applyMaterialOverrides(this.raw);
      }
    }

    const spatialChanged =
      updates.matrix !== undefined ||
      updates.matrixWorld !== undefined ||
      updates.geodetic !== undefined ||
      updates.position !== undefined ||
      updates.scale !== undefined ||
      updates.rotation !== undefined;

    super.onUpdateConfig(updates);
    // The groups are picked by their own roots, which `visible` does not reach.
    if (updates.visible !== undefined) {
      this.motionModels?.setShown(this.visible);
    }

    if (spatialChanged) {
      // Re-extract anchor from the freshly-applied raw.matrixWorld
      this.captureAnchorFromMatrixWorld();
    }
    if (
      this.moved &&
      (updates.position !== undefined ||
        updates.rotation !== undefined ||
        updates.scale !== undefined)
    ) {
      this.motionModels?.setInstanceMatrix(this.composeLocalTransform());
      this.emit("needsUpdate");
    }

    // Last, so that a bind that throws leaves the rest of the update applied.
    const u = updates.gltfModels;
    if (
      this.moved &&
      u &&
      (u.minimumPixelSize !== undefined ||
        u.motionPhases !== undefined ||
        u.motionPhaseProperty !== undefined)
    ) {
      this.checkedMotion = this.motionBinding;
      this.applyMotion();
    }
  }

  override onDestroy(): void {
    this.motionModels?.dispose();
    this.motionModels = undefined;
    this.moved = false;
    this.motionBinding = undefined;
    if (this.pickWrapper) {
      this.ctx.unregisterPickableMesh(this.id);
      this.pickWrapper = undefined;
    }

    for (const anim of this.anims) {
      anim.mixer.stopAllAction();
      anim.actions.clear();
    }
    this.anims = [];
    this.skinnedScenes = [];

    for (const { inst } of this.subMeshes) {
      const mats = Array.isArray(inst.material)
        ? inst.material
        : [inst.material];
      for (const m of mats) this.ctx.removeShadowMaterial(m as Material);
    }

    if (this.raw) {
      this.raw.traverse((o) => {
        if (o instanceof InstancedMesh) {
          o.geometry.dispose();
          const mats = Array.isArray(o.material) ? o.material : [o.material];
          for (const m of mats) (m as Material).dispose();
          o.dispose();
        }
      });
    }

    if (this.hasSkinned && this.gltf) {
      // SkeletonUtils.clone shares geometries and materials with the source
      // gltf.scene, so dispose them from the source once — disposing on each
      // clone would double-dispose. removeShadowMaterial mirrors the one-time
      // registration done by setupMaterials on the source scene.
      this.gltf.scene.traverse((o) => {
        const mesh = o as Mesh;
        const m = mesh.material as Material | Material[] | undefined;
        if (m) {
          const mats = Array.isArray(m) ? m : [m];
          for (const mat of mats) {
            this.ctx.removeShadowMaterial(mat);
            mat.dispose();
          }
        }
        mesh.geometry?.dispose();
      });
    }

    this.subMeshes = [];
    this.configs = [];

    super.onDestroy();
  }
}
