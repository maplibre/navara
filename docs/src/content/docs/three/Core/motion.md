---
title: Motion
description: The motion descriptor kind, which moves the instances of other meshes over time, and how to write your own motion or target
sidebar:
  order: 1075
since: 0.3.2
---

A motion is a descriptor that moves the instances of other meshes over time. It places each of its objects, a position and the way it faces, on the GPU and draws nothing itself. The meshes in its `targets` draw one instance per object at the place the motion gives, so the instances move without any work per object on the CPU.

A motion sets the pose of its objects (where they are and which way they face over time) and nothing else. To change the color or the style of features over time, use the transitions of [FeatureEvaluator](../../../three/api/feature-evaluator/#transition-type).

The built-in motions and the meshes they can move are listed in [Motion Descriptor](../../../three_default_descs/motion-desc/about/).

## Adding a motion

`view.addMotion()` adds a motion and returns a `MotionHandle`. The key of the config object chooses the motion, as with `addMesh()`, and `targets` lists the meshes it moves.

```typescript
import ThreeView from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import type {
  InstancedGltfModelMeshDesc,
  InstancedPointMeshDesc,
  SampledPositionMotionDesc,
} from "@navaramap/three-default-descs";

const view = new ThreeView<DefaultDescriptions>();
view.addPlugin(new DefaultPlugin());
await view.init();

const buses = view.addMesh<InstancedGltfModelMeshDesc>({
  gltfModels: { url: "/models/bus.glb" },
});
const points = view.addMesh<InstancedPointMeshDesc>({ points: {} });

const t0 = Date.parse("2026-01-01T09:00:00Z");
const objects = [
  {
    id: "bus-1",
    times: [t0, t0 + 600_000],
    positions: [139.7671, 35.6812, 0, 139.7745, 35.6866, 0],
    properties: { kind: "bus" },
  },
  {
    id: "walker-1",
    times: [t0, t0 + 600_000],
    positions: [139.766, 35.681, 0, 139.769, 35.684, 0],
    properties: { kind: "walk" },
  },
];

const motion = view.addMotion<SampledPositionMotionDesc>({
  sampledPositions: { objects, time: t0 + 300_000 },
  targets: [
    { mesh: buses, filter: ({ properties }) => properties.kind === "bus" },
    { mesh: points, filter: ({ properties }) => properties.kind === "walk" },
  ],
});
```

### targets

A mesh handle or `{ mesh }` in `targets` draws every object. Use `{ mesh, filter }` to draw a subset.

The mesh draws the objects for which the synchronous, side-effect-free `filter: (object: MotionObject) => boolean` returns `true`. The filter runs when the target binds or the object set is rebuilt. To update which objects are drawn from the same set, pass a new filter function to `motion.update({ targets })`. If the filter throws or returns a non-boolean value, the view logs an error and the target draws no objects.

```typescript
motion.update({
  targets: [
    {
      mesh: buses,
      filter: ({ properties }) => {
        const vehicle = properties.vehicle as { kind?: string } | undefined;
        return vehicle?.kind === "bus" && properties.inService === true;
      },
    },
  ],
});
```

`motion.update({ targets })` replaces the list. A mesh left out of the list, and every target of a deleted motion, draws its own `children` again. Deleting a target mesh removes it from the motion's targets.

`addMotion()` and `update()` throw, and change nothing, when a target:

- is a mesh of another view
- is a mesh that a motion cannot move
- is listed twice
- is already moved by another motion: a mesh is moved by one motion at a time

While a motion moves a mesh, the mesh's instance methods (`add()`, `removeAt()`, `updateAt()`, `clear()`, `replaceAll()`) throw, its `children` updates are kept but not drawn, and its own placement (`position`, `geodetic` and the other transform properties) is not used.

### MotionHandle

| Property / Method | Type      | Description                                                       |
| ----------------- | --------- | ----------------------------------------------------------------- |
| `id`              | `string`  | Unique identifier of the motion                                   |
| `visible`         | `boolean` | Get/set. While `false`, every instance the motion moves is hidden |
| `ref`             | `T`       | The motion descriptor, for methods such as `getPosition()`        |
| `update(updates)` | `void`    | Partial configuration update                                      |
| `delete()`        | `void`    | Removes the motion. Its targets draw their own `children` again   |

### Finding motions

`view.motions` iterates over the motions added with `addMotion()` that have not been deleted, in the order they were added. From a descriptor or a plugin, `ctx.findMotion(key)` returns the first active motion registered under `key` (e.g. `"sampledPositions"`), or `undefined`.

```typescript
for (const motion of view.motions) {
  console.log(motion.id, motion.visible);
}
```

## Custom Motion Desc

A motion extends `MotionDesc` and implements two methods:

| Method                  | Description                                                                                                                                              |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createSource()`        | Returns what the motion moves (a `MotionSource`), or `undefined` when it has nothing to move. Called when the motion is created and on every `rebuild()` |
| `disposeSource(source)` | Frees a source once no target reads it                                                                                                                   |

Call `this.rebuild()` when the objects change: every target gets the new source, and the old one is then freed. Implement `update(time)` for work on every frame: it runs before each frame that renders. The view renders only frames with a change, so for a motion that keeps moving over time, set `view.animation = true`.

### MotionSource

| Field                      | Type                                                                                    | Description                                                                                                                                                                                        |
| -------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shader`                   | `MotionShader`                                                                          | The GLSL that places the objects                                                                                                                                                                   |
| `objects` | `Int32Array` | The indices of all objects, in draw order. |
| `object(index)`            | `(index: number) => MotionObject`                                                       | The object at `index`, as `{ id, properties, color? }`. Picks report its `id` and `properties`, and a target uses its `color`                                                                      |

### MotionShader

| Field      | Type                               | Description                                                                                |
| ---------- | ---------------------------------- | ------------------------------------------------------------------------------------------ |
| `vertex`   | `string`                           | GLSL inserted into the vertex shader of every target. It defines `nvr_motionPose` (below)  |
| `uniforms` | `Record<string, IUniform>`         | Uniforms that `vertex` reads. Changing their `value` moves the objects without recompiling |
| `defines`  | `Record<string, number \| string>` | Defines that `vertex` reads                                                                |
| `cacheKey` | `string`                           | Tells apart programs whose `vertex` or `defines` differ                                    |

`vertex` defines this function:

```glsl
bool nvr_motionPose(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes);
```

- `object` is the index of the object, as listed in `objects`.
- `positionHigh` and `positionLow` are the object's ECEF position split into high and low parts, as `encodePositionRTE()` splits it.
- `axes` holds the object's axes as unit columns: +Y up, +Z the way it faces, and +X to its left (+X = +Y × +Z, the frame of a glTF model).
- It returns `false` while the object is not shown.

The base class hides every object while the motion's `visible` is `false`, so `nvr_motionPose` does not handle it.

### Implementation Example

A motion that moves `count` objects around a circle, turning once every `period` seconds:

```typescript
import ThreeView, {
  MotionDesc,
  eastNorthUpToFixedFrame,
  encodePositionRTE,
  geodeticToVector3,
  type MotionConfig,
  type MotionSource,
  type MotionUpdate,
  type ViewContext,
} from "@navaramap/three";
import { Vector3 } from "three";

type OrbitDescription = {
  center: { lng: number; lat: number; height: number };
  radius: number; // meters
  period: number; // seconds per turn
  count: number;
};
export type OrbitMotionConfig = MotionConfig & { orbit?: OrbitDescription };
type OrbitMotionUpdate = MotionUpdate & { orbit?: Partial<OrbitDescription> };

const POSE = /* glsl */ `
uniform vec3 orbitCenterHigh;
uniform vec3 orbitCenterLow;
uniform vec3 orbitEast;
uniform vec3 orbitNorth;
uniform vec3 orbitUp;
uniform float orbitRadius;
uniform float orbitAngle;

bool nvr_motionPose(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes) {
    float a = orbitAngle + 6.28318530718 * float(object) / float(ORBIT_COUNT);
    positionHigh = orbitCenterHigh;
    positionLow = orbitCenterLow + (orbitEast * cos(a) + orbitNorth * sin(a)) * orbitRadius;
    vec3 ahead = orbitNorth * cos(a) - orbitEast * sin(a);
    axes = mat3(cross(orbitUp, ahead), orbitUp, ahead);
    return true;
}
`;

export class OrbitMotionDesc extends MotionDesc<
  OrbitMotionConfig,
  OrbitMotionUpdate
> {
  private orbit: OrbitDescription;
  private uniforms = {
    orbitCenterHigh: { value: new Vector3() },
    orbitCenterLow: { value: new Vector3() },
    orbitEast: { value: new Vector3() },
    orbitNorth: { value: new Vector3() },
    orbitUp: { value: new Vector3() },
    orbitRadius: { value: 0 },
    orbitAngle: { value: 0 },
  };

  constructor(view: ThreeView, ctx: ViewContext, config: OrbitMotionConfig) {
    super(view, ctx, config);
    if (!config.orbit) throw new Error("orbit config is required");
    this.orbit = config.orbit;
  }

  protected createSource(): MotionSource {
    const { center, radius, count } = this.orbit;
    const u = this.uniforms;
    const origin = geodeticToVector3(center);
    encodePositionRTE(origin, u.orbitCenterHigh.value, u.orbitCenterLow.value);
    const frame = eastNorthUpToFixedFrame(origin);
    u.orbitEast.value.setFromMatrixColumn(frame, 0).normalize();
    u.orbitNorth.value.setFromMatrixColumn(frame, 1).normalize();
    u.orbitUp.value.setFromMatrixColumn(frame, 2).normalize();
    u.orbitRadius.value = radius;
    return {
      shader: {
        vertex: POSE,
        uniforms: u,
        defines: { ORBIT_COUNT: count },
        cacheKey: `orbit|${count}`,
      },
      objects: Int32Array.from({ length: count }, (_, i) => i),
      object: (index) => ({ id: index, properties: {} }),
    };
  }

  protected disposeSource(): void {
    // Nothing to free: the uniforms are reused by the next source.
  }

  override onUpdateConfig(updates: OrbitMotionUpdate): void {
    super.onUpdateConfig(updates);
    if (!updates.orbit) return;
    this.orbit = { ...this.orbit, ...updates.orbit };
    this.rebuild();
  }

  // Advances by the time since the last frame, so a new period changes the
  // speed without moving anyone.
  private lastTime?: number;
  update(time: number): void {
    if (this.lastTime !== undefined) {
      this.uniforms.orbitAngle.value +=
        (((time - this.lastTime) / 1000) * 2 * Math.PI) / this.orbit.period;
    }
    this.lastTime = time;
  }
}
```

### Registration and Usage

Register the class after `view.init()`, and add the view's type for its config key:

```typescript
import ThreeView from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import type { InstancedSphereMeshDesc } from "@navaramap/three-default-descs";

const view = new ThreeView<
  DefaultDescriptions | { motion: OrbitMotionConfig }
>();
view.addPlugin(new DefaultPlugin());
await view.init();
view.registerMotion("orbit", OrbitMotionDesc);
view.animation = true; // the orbit moves on every frame

const spheres = view.addMesh<InstancedSphereMeshDesc>({
  spheres: { motionInstance: { radius: 20 } },
});
const orbit = view.addMotion<OrbitMotionDesc>({
  orbit: {
    center: { lng: 139.7671, lat: 35.6812, height: 300 },
    radius: 500,
    period: 60,
    count: 12,
  },
  targets: [spheres],
});

orbit.update({ targets: [] }); // the spheres draw their own children again
```

## Custom Motion Target

A mesh descriptor that a motion can move implements `MotionTarget`:

```typescript
interface MotionTarget {
  bindMotion(binding: MotionBinding | undefined): void;
}
```

The motion calls `bindMotion(binding)` when it starts moving the mesh, or when what it hands the mesh changes, and `bindMotion(undefined)` when it stops. With `undefined`, the mesh draws its own instances again.

| Field of `MotionBinding` | Type                              | Description                                                                                                                                                                                                                           |
| ------------------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `motionId`               | `string`                          | Id of the motion                                                                                                                                                                                                                      |
| `shader`                 | `MotionShader`                    | The motion's GLSL. Its `vertex` defines `bool nvr_motion(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes)`, with the arguments of `nvr_motionPose`, which also returns `false` while the motion is not visible |
| `objects`                | `Int32Array`                      | The object each instance follows, by instance                                                                                                                                                                                         |
| `object(index)`          | `(index: number) => MotionObject` | The object at `index` (a value of `objects`), for its `id`, `properties` and `color`                                                                                                                                                  |

Two helpers do the shader work for an `InstancedMesh`.

### In an InstancedMeshDesc subclass

Call the protected `moveInstances(binding, instance, options)`. It draws one instance per object of `binding`, each placed in its object's frame by `instance` (an object's own `color` takes precedence over the color of `instance`), or, with `undefined`, draws the descriptor's own instances again. While moved, `movedByMotion` is `true` and the instance methods throw.

```typescript
import {
  InstancedMeshDesc,
  type MotionBinding,
  type MotionTarget,
} from "@navaramap/three";

class MyInstancedDesc
  extends InstancedMeshDesc</* ... */>
  implements MotionTarget
{
  bindMotion(binding: MotionBinding | undefined): void {
    this.moveInstances(binding, { scale: { x: 10, y: 10, z: 10 } }, {
      minimumPixelSize: 4, // smallest diameter on screen, in pixels
      // The getter of "Instanced Mesh Picking" in Custom Descriptor: picks then report the motion's objects.
      batchIds: () => this.batchIds,
    });
  }
}
```

### For any InstancedMesh

`applyInstanceMotion(meshes, binding, options)` makes instance `i` of each mesh follow object `binding.objects[i]`, with its `instanceMatrix` placing it in the object's frame. It moves the mesh in every pass, shadows included, and returns the function that undoes it. Set the meshes' instance count to `binding.objects.length` first, and pass meshes that share materials together.

```typescript
import {
  MeshDesc,
  applyInstanceMotion,
  type MotionBinding,
  type MotionTarget,
} from "@navaramap/three";
import type { InstancedMesh } from "three";

class MyMeshDesc extends MeshDesc</* ... */> implements MotionTarget {
  private instanced?: InstancedMesh; // created in createMesh()
  private undo?: () => void;

  bindMotion(binding: MotionBinding | undefined): void {
    this.undo?.();
    this.undo = undefined;
    const mesh = this.instanced;
    if (!mesh || !binding) return; // draw the mesh's own instances again
    mesh.count = binding.objects.length;
    this.undo = applyInstanceMotion([mesh], binding, {
      radius: 1, // radius of one instance in its own units, for minimumPixelSize
      minimumPixelSize: 4,
    });
  }
}
```

## Related Resources

- [Motion Descriptor](../../../three_default_descs/motion-desc/about/): the built-in motions and the meshes they can move
- [SampledPositionMotionDesc](../../../three_default_descs/motion-desc/sampled-position-motion-desc/): objects moving along timed positions
- [Custom Descriptor](../../../three/core/custom-desc/): the other descriptor kinds and their lifecycle
