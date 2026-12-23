import type { TileHandle } from "@navaramap/core";
import {
  type BufferGeometry,
  OrthographicCamera,
  type Material,
  Scene,
  WebGLRenderer,
  Mesh,
  Group,
} from "three";

import type { DrapeBakedMesh } from "./tileTexture/types";

export type Scenes = {
  // Render light in all scenes.
  light: Group;
  // Render general mesh to MRT. The mesh added to this scene needs a normal buffer.
  mrt: Scene;
  // Render only globe.
  globe: Scene;
  // Render the sky and stars around the globe, to the color buffer alone. It
  // draws where the globe does not, and before `mrt`, whose blended meshes blend
  // with it.
  background: Scene;
  // Render only draped mesh on the globe
  draped: Scene;
  // Render this scene at last. This scene should not be handled in MRT.
  opaque: Scene;
  // Render this scene after the atmosphere effect. This scene should not be handled in MRT.
  // It is useful to render a transparent mesh.
  transparent: Scene;
  // Render sky environment map to a cube map for reflections
  skyEnvMap: Scene;
};

/**
 * Holds the globe scene's terrain tiles an update hid: ancestors hidden
 * behind their children and the tiles of the retention pool, thousands of
 * them under a memory budget. Nothing under it is drawn, so the define
 * stamping, three's matrix update and its render lists skip it whole. It
 * stays in the globe scene, where `traverse` still reaches the hidden tiles.
 */
export class HiddenTileGroup extends Group {
  constructor() {
    super();
    this.visible = false;
  }

  // Its transform is the identity and nothing under it is drawn; the render
  // that follows a tile's move back to the globe scene updates its matrices.
  override updateMatrixWorld(): void {}
}

const hiddenTileGroups = new WeakMap<Scene, HiddenTileGroup>();

/** The {@link HiddenTileGroup} of a globe scene, added to it on first use. */
export function hiddenTileGroup(globe: Scene): HiddenTileGroup {
  let group = hiddenTileGroups.get(globe);
  if (!group) {
    group = new HiddenTileGroup();
    globe.add(group);
    hiddenTileGroups.set(globe, group);
  }
  return group;
}

export class TileScene extends Scene {
  layerId: string;
  layerIndex: number;
  removed = false;
  // Moves on every change of the scene's meshes or their state. In a
  // `TexturizedSceneByTileCoordinates` it comes from one counter, so a scene
  // created again for a (tile, layer) never repeats a revision an earlier
  // one had.
  revision = 0;
  // `revision` the mesh flags below were last scanned at.
  private meshFlagsRevision = -1;
  private transparent = false;
  private zoomDependent = false;
  private dashed = false;

  constructor(layerId: string, layerIndex: number) {
    super();
    this.layerId = layerId;
    this.layerIndex = layerIndex;
  }

  /**
   * Whether a visible mesh of this scene can draw a translucent texel: it
   * asked for `transparent` (see {@link DrapeBakedMesh}), has a sub-1
   * opacity, or takes per-feature opacity from its batch texture. Every
   * mesh, material, batch or visibility change bumps `revision`, so the
   * meshes are scanned again only after one.
   */
  get hasTransparentMesh(): boolean {
    this.scanMeshFlags();
    return this.transparent;
  }

  /**
   * Whether a visible mesh of this scene bakes differently at another zoom
   * (see {@link DrapeBakedMesh}), scanned like {@link hasTransparentMesh}.
   */
  get hasZoomDependentMesh(): boolean {
    this.scanMeshFlags();
    return this.zoomDependent;
  }

  /**
   * Whether a visible mesh of this scene draws a dash pattern (see
   * {@link DrapeBakedMesh}), scanned like {@link hasTransparentMesh}.
   */
  get hasDashedMesh(): boolean {
    this.scanMeshFlags();
    return this.dashed;
  }

  private scanMeshFlags() {
    if (this.meshFlagsRevision === this.revision) return;
    this.meshFlagsRevision = this.revision;
    this.transparent = false;
    this.zoomDependent = false;
    this.dashed = false;
    for (const object of this.children) {
      if (!object.visible) continue;
      const mesh = object as Mesh<BufferGeometry, Material> &
        Partial<DrapeBakedMesh>;
      this.transparent ||=
        !!mesh.drapeTransparent ||
        mesh.material.opacity < 1 ||
        !!mesh.material.userData.defines?.USE_BATCH_SHOW_OPACITY;
      this.zoomDependent ||= !!mesh.drapeZoomDependent;
      this.dashed ||= !!mesh.drapeDashed;
    }
  }
}

export class SceneGroup extends Group {
  get tileScenes(): TileScene[] {
    return this.children as TileScene[];
  }
}

export class TexturizedSceneByTileCoordinates {
  map = new Map<TileHandle, SceneGroup>();
  renderer: WebGLRenderer;
  camera: OrthographicCamera;
  // The last revision a scene was given (see `TileScene.revision`).
  private lastRevision = 0;

  constructor(renderer: WebGLRenderer) {
    this.renderer = renderer;
    this.camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.camera.position.z = 1;
  }

  get(handle: TileHandle) {
    let scene = this.map.get(handle);
    if (!scene) {
      scene = new SceneGroup();
      this.map.set(handle, scene);
    }
    return scene;
  }

  private findTileScene(
    handle: TileHandle,
    layerId: string,
  ): TileScene | undefined {
    return this.map.get(handle)?.tileScenes.find((o) => o.layerId === layerId);
  }

  add(handle: TileHandle, layerId: string, mesh: Mesh, layerIndex: number) {
    const scenes = this.get(handle);
    let scene = this.findTileScene(handle, layerId);
    if (!scene) {
      scene = new TileScene(layerId, layerIndex);
      scenes.add(scene);
      scenes.tileScenes.sort((a, b) => a.layerIndex - b.layerIndex);
    }

    scene.removed = false;

    scene.add(mesh);
    this.bumpRevision(scene);

    return scene;
  }

  findSceneByLayerId(handle: TileHandle, layerId: string) {
    return this.findTileScene(handle, layerId);
  }

  /**
   * Bump a layer scene's revision without changing its contents. Draped-feature
   * material/visibility changes that don't add or remove a mesh use this so the
   * consuming TileMesh's bake inputs (which include `revision`) re-bake.
   */
  markDirty(handle: TileHandle, layerId: string) {
    const scene = this.findTileScene(handle, layerId);
    if (!scene) return;
    this.bumpRevision(scene);
  }

  /**
   * Remove a single feature mesh from its (tile, layer) scene. Only when the scene's last
   * mesh leaves do we mark it `removed` and prune the empty `TileScene` (and the
   * `SceneGroup` if it too becomes empty). This keeps sibling draped features in the same
   * tile+layer intact — unlike a whole-scene clear, which blanked them all on one removal.
   */
  removeMesh(handle: TileHandle, layerId: string, mesh: Mesh) {
    const scene = this.findTileScene(handle, layerId);
    if (!scene) return;
    scene.remove(mesh);
    this.bumpRevision(scene);
    if (scene.children.length === 0) {
      scene.removed = true;
      const group = this.map.get(handle);
      group?.remove(scene);
      if (group && group.tileScenes.length === 0) this.delete(handle);
    }
  }

  private bumpRevision(scene: TileScene) {
    scene.revision = ++this.lastRevision;
  }

  delete(handle: TileHandle) {
    const sceneGroup = this.map.get(handle);
    if (!sceneGroup) return;

    sceneGroup.clear();

    this.map.delete(handle);
  }
}
