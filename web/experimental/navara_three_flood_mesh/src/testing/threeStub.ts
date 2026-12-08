// What `TimeSeriesFloodMeshDesc` imports from `@navaramap/three`, for tests
// in Node: the package's entry needs its GLSL plugin and WASM. The
// descriptor's lifecycle state (`destroyed`, the instance, events) comes
// from the real `BaseDesc`; `MeshDesc` adds only what the descriptor relies
// on: `createMesh` on creation, the instance in its scene, removed on
// destroy. The shader and geometry helpers are inert.
import { Mesh, Vector3, type Material, type Object3D, type Scene } from "three";

import { BaseDesc } from "../../../../navara_three/src/core/BaseDesc";

export { Color } from "../../../../navara_three/src/Color";

type Scenes = Record<string, Scene>;

export abstract class MeshDesc<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Config = any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Update = any,
  Instance extends Object3D = Object3D,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Events = any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
> extends BaseDesc<any, any, Instance, any> {
  declare readonly _types?: [Config, Update, Events];
  abstract createMesh(): Instance;

  get raw() {
    return this._instance;
  }

  protected getPassKey() {
    return "opaque";
  }

  onCreate(): void | Promise<void> {
    const instance = this.createMesh();
    this._instance = instance;
    instance.visible = this.visible;
    (this.ctx.scenes as unknown as Scenes)[this.getPassKey()].add(instance);
  }

  onDestroy() {
    this._instance?.parent?.remove(this._instance);
    super.onDestroy();
  }
}

export class DepthPrePassMesh extends Mesh {
  constructor(mesh: Mesh) {
    super(mesh.geometry, (mesh.material as Material).clone());
  }
  dispose() {
    (this.material as Material).dispose();
  }
}

export const createReplacer = (source: string) => {
  const replacer = {
    source,
    replace: (from: string, to: string) => {
      replacer.source = replacer.source.replace(from, to);
      return replacer;
    },
    replaceWithCondition: (from: string, to: string, condition: boolean) =>
      condition ? replacer.replace(from, to) : replacer,
  };
  return replacer;
};

export const createPolygonMaterialEnhancer = () => ({
  mount: () => {},
  update: () => {},
  programCacheKey: () => "",
  transformShader: () => {},
  states: () => ({ base: {} }),
  mutates: () => ({
    base: { updateRteUniforms: () => {} },
    water: { dispose: () => {} },
  }),
});

export const encodePositionRTE = () => {};
export const geodeticSurfaceNormal = () => new Vector3(0, 0, 1);
export const geodeticToVector3 = ({ lng, lat }: { lng: number; lat: number }) =>
  new Vector3(lng, lat, 0);
export const setupRTECallback = () => () => {};
