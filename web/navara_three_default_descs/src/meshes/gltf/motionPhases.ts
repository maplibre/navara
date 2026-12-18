import {
  PickableMultiInstancedMeshWrapper,
  applyInstanceMotion,
  checkInstanceMotion,
  type MotionBinding,
  type ViewContext,
} from "@navaramap/three";
import {
  AnimationMixer,
  Box3,
  BufferGeometry,
  Color as ThreeColor,
  Group,
  InstancedMesh,
  LoopOnce,
  LoopRepeat,
  PropertyBinding,
  type AnimationClip,
  type Material,
  type Matrix4,
  Mesh,
  Object3D,
  type Skeleton,
  SkinnedMesh,
  Sphere,
  Vector3,
} from "three";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";

import {
  createClipPlayer,
  playClip,
  setClipLoop,
  setClipSpeed,
  stopClip,
  type ClipPlayer,
} from "./clipPlayer";

export const MAX_MOTION_PHASES = 32;

/** The number of groups `phases` asks for: rounded down, from 1 to 32. */
export function phaseCount(phases: number | undefined): number {
  if (phases === undefined || Number.isNaN(phases)) return 1;
  return Math.min(Math.max(Math.floor(phases), 1), MAX_MOTION_PHASES);
}

/**
 * The group of `value`, a fraction of the cycle (its fractional part for one
 * out of 0 to 1), among `count` groups; 0 for a value that is not a finite
 * number.
 */
export function phaseGroupOf(value: unknown, count: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(Math.floor((value - Math.floor(value)) * count), count - 1);
}

/**
 * The positions in `binding.objects` of the objects each of `count` groups
 * draws, in the binding's order: by `properties[property]` (see
 * {@link phaseGroupOf}), or without a property by their position, modulo
 * `count`.
 */
export function phaseGroups(
  binding: MotionBinding,
  count: number,
  property: string | undefined,
): Int32Array[] {
  const groups: number[][] = Array.from({ length: count }, () => []);
  binding.objects.forEach((object, i) => {
    const group =
      property === undefined
        ? i % count
        : phaseGroupOf(binding.object(object).properties[property], count);
    groups[group].push(i);
  });
  return groups.map((positions) => Int32Array.from(positions));
}

/** A copy of the model playing its clips `phase` of a cycle ahead of copy 0. */
type PhaseGroup = {
  /** Holds the meshes; hidden while the group draws no object. */
  root: Group;
  /** The copy whose nodes and skins the meshes follow; not drawn. */
  scene: Object3D;
  player: ClipPlayer;
  /** Share of the cycle its clip plays ahead of group 0; 0 for a clip that does not loop. */
  offset: number;
  skeletons: Skeleton[];
  parts: { mesh: InstancedMesh; node: Mesh }[];
  /** The skin of each mesh drawn with one. */
  skins: Map<InstancedMesh, SkinnedMesh>;
  /** Materials of its own, a motion binding one material to one group. */
  materials: Material[];
  pick?: PickableMultiInstancedMeshWrapper;
  undo?: () => void;
};

export type MotionPhaseOptions = {
  /** Names the mesh in errors and warnings, and keys its picks. */
  id: string;
  castShadow: boolean;
  receiveShadow: boolean;
  pickable: boolean;
  speed: number;
  loop: boolean;
};

export type MotionPhaseBind = {
  phases: number | undefined;
  /** The clip the groups play, if one plays. */
  clip: string | undefined;
  phaseProperty: string | undefined;
  /** Each model's place in its object's frame. */
  instanceMatrix: Matrix4;
  minimumPixelSize?: number;
};

const MIN_CAPACITY = 16;
/** Travel over a cycle, as a share of the model's radius, warned about. */
const ROOT_MOTION_SHARE = 0.1;

const _white = new ThreeColor(1, 1, 1);
const _color = new ThreeColor();

/**
 * Draws one glTF model per object of a motion, in up to
 * {@link MAX_MOTION_PHASES} groups that each play the clip a share of its
 * cycle ahead of the one before, so that objects of different groups are in
 * different poses. A group is a copy of the model's scene, which a mixer
 * animates and is not drawn, and one `InstancedMesh` per mesh node, which
 * follows its node's matrix (and a skinned node's skin) for all the group's
 * objects. A frame of playback costs, per group, one mixer update and one
 * matrix per node and skeleton, whatever the number of objects.
 *
 * The groups, their geometries and materials last until {@link dispose}, so
 * that binding again reuses the GPU buffers and programs.
 */
export class MotionPhases {
  /** Holds every group; add it to the scene. */
  readonly root = new Group();
  readonly radius: number;
  private groups: PhaseGroup[] = [];
  /** Groups drawing objects since the last bind. */
  private bound: PhaseGroup[] = [];
  /** The number of groups the last bind split the objects into. */
  private phases = 1;
  /** The group and instance of each object of the last bind, by its position in `objects`. */
  private slots: [PhaseGroup, number][] = [];
  /** Clips checked for travel over a cycle. */
  private checkedClips = new Set<string>();
  /** Phase properties warned about for holding no number. */
  private warnedProperties = new Set<string>();
  private readonly skinned: boolean;
  /** The clip the groups play, if one plays. */
  private clip?: string;
  /** Whether the groups are drawn and picked; the descriptor's `visible`. */
  private shown = true;
  private readonly options: MotionPhaseOptions;

  constructor(
    private readonly gltf: {
      scene: Object3D;
      animations: readonly AnimationClip[];
    },
    private readonly ctx: ViewContext,
    options: MotionPhaseOptions,
  ) {
    // Groups made later take the settings in force then.
    this.options = { ...options };
    let skinned = false;
    gltf.scene.traverse((node) => {
      if (node instanceof SkinnedMesh) skinned = true;
    });
    this.skinned = skinned;
    this.radius = new Box3()
      .setFromObject(gltf.scene)
      .getBoundingSphere(new Sphere()).radius;
  }

  /** The players of the groups drawing objects. */
  get players(): ClipPlayer[] {
    return this.bound.map((group) => group.player);
  }

  /** The batch id of each object, in the order of the bound `objects`. */
  get batchIds(): number[] {
    if (!this.options.pickable) return [];
    return this.slots.map(([group, i]) => group.pick?.batchIds[i] ?? 0);
  }

  /**
   * Throws when a motion cannot move the model's meshes with `binding`
   * (`checkInstanceMotion`); every group's meshes compile the same shaders.
   */
  check(binding: MotionBinding): void {
    const group = this.group(0);
    checkInstanceMotion(
      this.ctx,
      group.parts.map((part) => part.mesh),
      binding,
      { skin: (mesh) => group.skins.get(mesh) },
    );
  }

  /** Places every bound model by `matrix` in its object's frame, in place, so picks keep their batch ids. */
  setInstanceMatrix(matrix: Matrix4): void {
    for (const group of this.bound) {
      for (const { mesh } of group.parts) {
        for (let i = 0; i < mesh.count; i++) mesh.setMatrixAt(i, matrix);
        mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  /** Draws `binding.objects`, phased by `options`; throws, drawing nothing, when a bind throws. */
  bind(binding: MotionBinding, options: MotionPhaseBind): void {
    const previous = this.bound;
    // Group 0 holds a stopped clip's pose while it lasts, bound or not.
    const held = previous[0] ?? this.groups[0];
    this.unbind();
    const count = phaseCount(options.phases);
    const positions = phaseGroups(binding, count, options.phaseProperty);
    this.warnUnphased(binding, count, options.phaseProperty);
    try {
      positions.forEach((at, k) => {
        if (at.length === 0) return;
        const own = Int32Array.from(at, (p) => binding.objects[p]);
        const group = this.group(k);
        this.bound.push(group);
        at.forEach((p, i) => {
          this.slots[p] = [group, i];
        });
        this.write(group, binding, own, options);
        group.undo = applyInstanceMotion(
          group.parts.map((part) => part.mesh),
          { ...binding, objects: own },
          {
            radius: this.radius,
            minimumPixelSize: options.minimumPixelSize,
            modelMatrixIsLocal: true,
            label: this.options.id,
            skin: (mesh) => group.skins.get(mesh),
          },
        );
        group.root.visible = this.shown;
        this.registerPicks(group, binding, own, k);
      });
    } catch (error) {
      this.unbind();
      throw error;
    }
    this.phases = count;
    this.clip = options.clip;
    this.align(previous);
    if (this.clip) {
      this.update(0);
      return;
    }
    // A stopped clip leaves the pose it was stopped in until it plays again,
    // in the groups this bind starts drawing too.
    if (held) {
      for (const group of this.bound) {
        if (group === held || previous.includes(group)) continue;
        copyPose(held.scene, group.scene);
      }
    }
    this.follow();
  }

  /** Draws nothing; the groups stay for the next bind. */
  unbind(): void {
    for (const group of this.bound) {
      group.undo?.();
      group.undo = undefined;
      group.root.visible = false;
      for (const { mesh } of group.parts) mesh.count = 0;
    }
    for (let k = 0; k < this.groups.length; k++) {
      this.ctx.unregisterPickableMesh(this.pickKey(k));
      this.ctx.unregisterPickResolver(this.pickKey(k));
    }
    this.bound = [];
    this.slots = [];
  }

  /** Plays clip `name` from its start in every group drawing objects, group k a k-th of a cycle ahead. */
  play(name: string): void {
    this.clip = name;
    for (const group of this.bound) playClip(group.player, name);
    this.align([]);
    this.update(0);
  }

  stop(): void {
    this.clip = undefined;
    for (const group of this.groups) stopClip(group.player);
  }

  setSpeed(speed: number): void {
    this.options.speed = speed;
    for (const group of this.groups) setClipSpeed(group.player, speed);
  }

  setLoop(loop: boolean): void {
    this.options.loop = loop;
    for (const group of this.groups) setClipLoop(group.player, loop);
    this.align(this.bound);
    if (this.clip) this.update(0);
  }

  /** Draws and picks the groups, or neither. */
  setShown(shown: boolean): void {
    this.shown = shown;
    for (const group of this.bound) group.root.visible = shown;
  }

  setShadows(castShadow?: boolean, receiveShadow?: boolean): void {
    if (castShadow !== undefined) this.options.castShadow = castShadow;
    if (receiveShadow !== undefined) this.options.receiveShadow = receiveShadow;
    for (const group of this.groups) {
      for (const { mesh } of group.parts) {
        if (castShadow !== undefined) mesh.castShadow = castShadow;
        if (receiveShadow !== undefined) mesh.receiveShadow = receiveShadow;
      }
    }
  }

  /** Advances the clips by `delta` seconds and moves the meshes with their nodes. */
  update(delta: number): void {
    for (const group of this.bound) {
      group.player.mixer.update(delta);
      group.scene.updateMatrixWorld(true);
    }
    this.follow();
  }

  /** Moves the meshes and skins with the nodes' world matrices as they are. */
  private follow(): void {
    for (const group of this.bound) {
      for (const skeleton of group.skeletons) skeleton.update();
      for (const { mesh, node } of group.parts) {
        mesh.matrixWorld.copy(node.matrixWorld);
        if (node.morphTargetInfluences) {
          mesh.morphTargetInfluences = node.morphTargetInfluences;
          mesh.morphTargetDictionary = node.morphTargetDictionary;
        }
      }
    }
  }

  dispose(): void {
    this.unbind();
    for (const group of this.groups) {
      group.player.mixer.stopAllAction();
      // Frees the bone texture the skin's uniforms made.
      for (const skeleton of group.skeletons) skeleton.dispose();
      for (const { mesh } of group.parts) {
        mesh.geometry.dispose();
        mesh.dispose();
      }
      for (const material of group.materials) {
        this.ctx.removeShadowMaterial(material);
        material.dispose();
      }
    }
    this.groups = [];
    this.root.clear();
  }

  private pickKey(k: number): string {
    return `${this.options.id}#motion-phase-${k}`;
  }

  /**
   * Puts the clip of every group drawing objects at its phase: group k a
   * k-th of a cycle ahead of group 0 while the clip loops, all together when
   * it does not. A group of `from` that plays the clip gives group 0's time,
   * and whether the clip runs, so that binding again does not restart it.
   */
  private align(from: readonly PhaseGroup[]): void {
    const name = this.clip;
    const clip = this.gltf.animations.find((c) => c.name === name);
    if (!name || !clip) return;
    this.warnTravel(clip);
    const playing = (group: PhaseGroup) =>
      group.player.currentAction === group.player.actions.get(name)
        ? group.player.currentAction
        : null;
    const ref = from.find(playing);
    const state = ref && playing(ref);
    const duration = clip.duration;
    let base = state && ref ? state.time - ref.offset * duration : 0;
    // Group 0's time on the cycle, when the reference played ahead of it.
    if (ref?.offset && duration > 0) {
      base -= Math.floor(base / duration) * duration;
    }
    for (const group of this.bound) {
      // Without a reference, every group starts over, whatever it played last.
      if (!state || !playing(group)) playClip(group.player, name);
      const action = playing(group);
      if (!action) continue;
      const looping = action.loop === LoopRepeat && duration > 0;
      group.offset = looping ? this.groups.indexOf(group) / this.phases : 0;
      const time = base + group.offset * duration;
      action.time = looping
        ? time - Math.floor(time / duration) * duration
        : Math.min(Math.max(time, 0), duration);
      if (state && action !== state) {
        action.enabled = state.enabled;
        action.paused = state.paused;
      }
    }
  }

  /** Group `k`, made on first use. */
  private group(k: number): PhaseGroup {
    for (let i = this.groups.length; i <= k; i++) {
      this.groups.push(this.createGroup());
    }
    return this.groups[k];
  }

  /**
   * A copy of the model's scene whose nodes the clips' tracks find: a track
   * names a node without a name by its uuid (GLTFLoader), which a copy does
   * not keep, so such a node of the copy is named after it.
   */
  private copyScene(): Object3D {
    const source = this.gltf.scene;
    const copy = this.skinned ? cloneSkinned(source) : source.clone(true);
    const sources: Object3D[] = [];
    source.traverse((node) => sources.push(node));
    let i = 0;
    copy.traverse((node) => {
      const from = sources[i++];
      if (!from.name) node.name = from.uuid;
    });
    return copy;
  }

  private createGroup(): PhaseGroup {
    const scene = this.copyScene();
    scene.updateMatrixWorld(true);
    const root = new Group();
    root.visible = false;
    this.root.add(root);
    const materials: Material[] = [];
    const shared = new Map<Material, Material>();
    const copy = (material: Material, skinned: boolean): Material => {
      // A skin's uniforms are a material's, so each skinned mesh has its own.
      const found = skinned ? undefined : shared.get(material);
      if (found) return found;
      const made = material.clone();
      // `clone()` of a built-in material resets its `defines`.
      made.defines = { ...made.defines, ...material.defines };
      this.ctx.applyShadowMaterial(made);
      materials.push(made);
      if (!skinned) shared.set(material, made);
      return made;
    };
    const parts: PhaseGroup["parts"] = [];
    const skins = new Map<InstancedMesh, SkinnedMesh>();
    const skeletons = new Set<Skeleton>();
    scene.traverse((node) => {
      if (!(node instanceof Mesh)) return;
      const skinned = node instanceof SkinnedMesh;
      const material = Array.isArray(node.material)
        ? node.material.map((m: Material) => copy(m, skinned))
        : copy(node.material as Material, skinned);
      const mesh = new InstancedMesh(
        sharedGeometry(node.geometry),
        material,
        MIN_CAPACITY,
      );
      mesh.name = node.name;
      mesh.count = 0;
      mesh.castShadow = this.options.castShadow;
      mesh.receiveShadow = this.options.receiveShadow;
      root.add(mesh);
      parts.push({ mesh, node });
      if (skinned) {
        skins.set(mesh, node);
        skeletons.add(node.skeleton);
      }
    });
    return {
      root,
      scene,
      player: createClipPlayer(
        scene,
        this.gltf.animations,
        this.options.speed,
        this.options.loop,
      ),
      offset: 0,
      skeletons: [...skeletons],
      parts,
      skins,
      materials,
    };
  }

  /** Sets every mesh of `group` to one instance per object of `objects`. */
  private write(
    group: PhaseGroup,
    binding: MotionBinding,
    objects: Int32Array,
    options: MotionPhaseBind,
  ): void {
    const n = objects.length;
    group.parts = group.parts.map(({ mesh, node }) => {
      if (mesh.instanceMatrix.count >= n) return { mesh, node };
      const larger = new InstancedMesh(
        mesh.geometry,
        mesh.material,
        Math.max(n, mesh.instanceMatrix.count * 2),
      );
      larger.name = mesh.name;
      larger.castShadow = mesh.castShadow;
      larger.receiveShadow = mesh.receiveShadow;
      group.root.remove(mesh);
      group.root.add(larger);
      const skin = group.skins.get(mesh);
      if (skin) {
        group.skins.delete(mesh);
        group.skins.set(larger, skin);
      }
      mesh.dispose();
      return { mesh: larger, node };
    });
    const colors = Array.from(
      objects,
      (object) => binding.object(object).color?.raw,
    );
    const tinted = colors.some(Boolean);
    for (const { mesh } of group.parts) {
      mesh.count = n;
      for (let i = 0; i < n; i++) {
        mesh.setMatrixAt(i, options.instanceMatrix);
        // An earlier bind's colors stay on the mesh until written.
        if (!tinted && !mesh.instanceColor) continue;
        const own = colors[i];
        mesh.setColorAt(i, own !== undefined ? _color.set(own) : _white);
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }

  private registerPicks(
    group: PhaseGroup,
    binding: MotionBinding,
    objects: Int32Array,
    k: number,
  ): void {
    if (!this.options.pickable) return;
    const meshes = group.parts.map((part) => part.mesh);
    if (group.pick) {
      group.pick.syncMeshes(meshes);
      group.pick.replaceAll(objects.length);
    } else {
      group.pick = new PickableMultiInstancedMeshWrapper(
        group.root,
        meshes,
        objects.length,
        this.ctx,
      );
    }
    const key = this.pickKey(k);
    this.ctx.registerPickableMesh(key, group.pick);
    const instances = new Map<number, number>();
    group.pick.batchIds.forEach((batchId, i) => instances.set(batchId, i));
    this.ctx.registerPickResolver(key, (batchId) => {
      const i = instances.get(batchId);
      if (i === undefined) return undefined;
      const object = binding.object(objects[i]);
      return {
        batchId,
        featureId: object.id,
        properties: object.properties,
        layerId: this.options.id,
      };
    });
  }

  /**
   * Warns once per property that no object of `binding` holds a number in,
   * which puts every object in group 0.
   */
  private warnUnphased(
    binding: MotionBinding,
    count: number,
    property: string | undefined,
  ): void {
    if (count < 2 || property === undefined) return;
    if (this.warnedProperties.has(property) || binding.objects.length === 0) {
      return;
    }
    const numbered = Array.from(binding.objects).some((object) => {
      const value = binding.object(object).properties[property];
      return typeof value === "number" && Number.isFinite(value);
    });
    if (numbered) return;
    this.warnedProperties.add(property);
    console.warn(
      `Mesh "${this.options.id}": no object has a number in property "${property}", so every object is in phase group 0 and they all move in step: give each object a fraction of the cycle there, or leave \`motionPhaseProperty\` out to put the objects in the groups in turn`,
    );
  }

  /**
   * Warns once per clip that moves the model from its start to its end: the
   * motion places the model, so the clip's own travel adds to it. The
   * model's place is the mean of the nodes the clip animates.
   */
  private warnTravel(clip: AnimationClip): void {
    if (this.checkedClips.has(clip.name)) return;
    this.checkedClips.add(clip.name);
    const scene = this.copyScene();
    const nodes = new Set<Object3D>();
    for (const track of clip.tracks) {
      const { nodeName } = PropertyBinding.parseTrackName(track.name);
      const node: unknown = nodeName
        ? PropertyBinding.findNode(scene, nodeName)
        : undefined;
      if (node instanceof Object3D) nodes.add(node);
    }
    if (nodes.size === 0) return;
    const mixer = new AnimationMixer(scene);
    const action = mixer.clipAction(clip);
    action.setLoop(LoopOnce, 1);
    action.clampWhenFinished = true;
    action.play();
    const center = (): Vector3 => {
      scene.updateMatrixWorld(true);
      const sum = new Vector3();
      for (const node of nodes) {
        sum.add(new Vector3().setFromMatrixPosition(node.matrixWorld));
      }
      return sum.divideScalar(nodes.size);
    };
    mixer.setTime(0);
    const start = center();
    mixer.setTime(clip.duration);
    const travel = center().distanceTo(start);
    mixer.stopAllAction();
    if (travel > ROOT_MOTION_SHARE * this.radius) {
      console.warn(
        `Mesh "${this.options.id}": clip "${clip.name}" moves the model ${travel.toFixed(2)} (in the model's units) from its start to its end, which adds to where the motion places it (and, for a looping clip, jumps back at each loop): use a clip that stays in place`,
      );
    }
  }
}

/**
 * Sets the world matrices of `to`'s nodes, a copy of the same scene as
 * `from`, to those of `from`'s: a stopped clip puts the nodes' own
 * transforms back, and its pose stays only in their world matrices.
 */
function copyPose(from: Object3D, to: Object3D): void {
  const nodes: Object3D[] = [];
  from.traverse((node) => nodes.push(node));
  let i = 0;
  to.traverse((node) => {
    node.matrixWorld.copy(nodes[i++].matrixWorld);
  });
}

/** A geometry of its own over `source`'s attributes, which share their GPU buffers. */
function sharedGeometry(source: BufferGeometry): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setIndex(source.index);
  for (const [name, attribute] of Object.entries(source.attributes)) {
    geometry.setAttribute(name, attribute);
  }
  geometry.morphAttributes = { ...source.morphAttributes };
  geometry.morphTargetsRelative = source.morphTargetsRelative;
  for (const group of source.groups) {
    geometry.addGroup(group.start, group.count, group.materialIndex);
  }
  geometry.setDrawRange(source.drawRange.start, source.drawRange.count);
  return geometry;
}
