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

`motion.update({ targets })` replaces the list. A target whose `filter` changed is bound again. A mesh left out of the list, and every target of a deleted motion, draws its own `children` again. Deleting a target mesh removes it from the motion's targets.

`addMotion()` and `update()` throw, and change nothing, when a target:

- is a mesh of another view
- is a mesh that a motion cannot move
- is listed twice
- is already moved by another motion: a mesh is moved by one motion at a time

While a motion moves a mesh, the mesh's instance methods (`add()`, `removeAt()`, `updateAt()`, `clear()`, `replaceAll()`) throw, and its `children` updates are kept but not drawn. Each object's frame takes the place of the mesh's `geodetic`, `matrix` and `matrixWorld`, and the built-in targets other than `points` place each instance in that frame by the mesh's `position`, `rotation` and `scale`. See [Motion Descriptor](../../../three_default_descs/motion-desc/about/#targets) for what each built-in target draws, and for the `minimumPixelSize` of its config that keeps its instances visible from far away.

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

Call `this.rebuild()` when the objects change: every target gets the new source, and the old one is then freed. Implement `update(time)` for work done per frame: it runs before each frame that renders. The view renders only frames with a change, so a motion that keeps moving over time calls `this.requestUpdate()` in `update(time)`, which renders the next frame too.

### MotionSource

| Field                      | Type                                                                                    | Description                                                                                                                                                                                        |
| -------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shader`                   | `MotionShader`                                                                          | The GLSL that places the objects                                                                                                                                                                   |
| `objects` | `Int32Array` | The indices of all objects, in draw order. |
| `object(index)`            | `(index: number) => MotionObject`                                                       | The object at `index`, as `{ id, properties, color? }`. Picks report its `id` and `properties`, and a target uses its `color`                                                                      |

### MotionShader

| Field      | Type                               | Description                                                                                |
| ---------- | ---------------------------------- | ------------------------------------------------------------------------------------------ |
| `vertex`   | `string`                           | GLSL inserted into the vertex shader of every target, after `#include <common>`, or at the start of a shader without it. It can use `PI` and the other definitions of `<common>` on every target whose shader includes it: built-in materials and materials set up with `setupMaterialForMRT` do, but the `points` target's shader does not. It defines `nvr_motionPose` (below)  |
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
    // The view renders only frames that something asks for.
    this.requestUpdate();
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

const spheres = view.addMesh<InstancedSphereMeshDesc>({
  scale: { x: 20, y: 20, z: 20 }, // 20 m in radius
  spheres: {},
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
  checkMotion?(binding: MotionBinding): void;
}
```

The motion calls `bindMotion(binding)` when it starts moving the mesh, or when what it hands the mesh changes, and `bindMotion(undefined)` when it stops. With `undefined`, the mesh draws its own instances again.

Before each `bindMotion(binding)`, the motion calls `checkMotion(binding)` with the same binding. It throws, without changing anything, when the mesh cannot draw that binding. `addMotion` and `update({ targets })` then throw an error that names the motion and the mesh and lists the reasons, and no target of that call is moved. An update that also replaces the objects (`sampledPositions.objects`) warns with `console.warn` instead and drops the target. A target without `checkMotion` can only refuse by throwing from `bindMotion`: the motion logs that error with `console.error`, lets the mesh go and drops it from `targets`, and the other targets still move.

| Field of `MotionBinding` | Type                              | Description                                                                                                                                                                                                                           |
| ------------------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `motionId`               | `string`                          | Id of the motion                                                                                                                                                                                                                      |
| `shader`                 | `MotionShader`                    | The motion's GLSL. Its `vertex` defines `bool nvr_motion(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes)`, with the arguments of `nvr_motionPose`, which also returns `false` while the motion is not visible |
| `objects`                | `Int32Array`                      | The object each instance follows, by instance                                                                                                                                                                                         |
| `object(index)`          | `(index: number) => MotionObject` | The object at `index` (a value of `objects`), for its `id`, `properties` and `color`                                                                                                                                                  |

Two helpers do the shader work for an `InstancedMesh`, and `checkInstanceMotion` checks it.

### Requirements of a moved mesh

A mesh that a motion moves meets these requirements. `checkInstanceMotion` refuses a mesh that does not, with the fix for each reason. A mesh that is created or rebuilt after the motion was added (a glTF model that loads later) is checked then: a refusal is logged with `console.error`, and the mesh draws its own instances. A mesh that starts casting a shadow while moved is checked when its shadow is drawn: a refusal is logged, and the mesh is hidden until the motion lets it go.

| Requirement | Why |
| --- | --- |
| The mesh is an `InstancedMesh` | The motion places each instance through its `instanceMatrix` |
| The material is a built-in material, or a `ShaderMaterial` whose vertex shader has `void main() {`. A `RawShaderMaterial` is refused | The motion places the instance at the start of `main()`, and its GLSL reads the matrices and attributes three declares for every other material |
| The vertex shader places the vertex through `instanceMatrix` and `modelViewMatrix`, after `#include <common>` when it has one | The motion hands the moved place through [these matrices](#matrices-in-a-moved-vertex-shader). Before `#include <common>` they are still the mesh's own, so a read there is refused (the check reads the source before three expands its `#include`s, so it cannot see a read inside a chunk you include there). A position computed from uniforms of your own (such as a projection relative to the mesh's own position) is drawn in the wrong place, and the check cannot tell |
| The mesh has no `customDepthMaterial` of its own | The motion draws the shadow with its own depth material, which still applies the material's `alphaTest`, `alphaMap`, `map` and `displacementMap` |
| On a mesh that casts a shadow with several materials, they cut the shadow out (`alphaTest` with `map` or `alphaMap`) and displace it (`displacementMap`) alike | The motion gives the mesh one depth material, which three compiles once for every material it draws. Draw each material with its own mesh otherwise |
| On a mesh that casts a shadow, vertex code you add does not move the vertex: neither `transformed` nor, in a shader written without three's chunks, the position it projects | The motion draws the shadow with a `MeshDepthMaterial` of its own, which runs none of that code. Use `displacementMap`, or set `castShadow` to `false`. The check finds only a moved `transformed` |
| While the mesh is moved, the material's `onBeforeCompile` and the shader it makes do not change | The check runs when the motion binds the mesh, and three compiles each program once. To change it, remove the mesh from `targets`, change it, and add the mesh back, which checks it again |

`MeshDesc` implements `checkMotion` with these checks on the meshes its `motionMeshes()` returns: `raw` when it is a mesh, otherwise the `InstancedMesh`es under it. A target whose `bindMotion` moves other meshes overrides `motionMeshes()`, and a target that places instances with its own shader (`points`) overrides `checkMotion`. The built-in `spheres`, `boxes`, `cylinders`, `planes` and `gltfModels` Descriptors check through it.

### Matrices in a moved vertex shader

While a mesh is moved, the motion's GLSL goes right after `#include <common>` in the material's vertex shader (at its start when it has none), and three's matrices hold the moved values in all the code after it, functions before `main()` included. Three's own chunks (`<project_vertex>`, `<worldpos_vertex>`, `<defaultnormal_vertex>`) read them as they are, and so can code you add.

| Name | Holds while moved |
| --- | --- |
| `instanceMatrix` | The instance's place in the world's axes: the object's axes, times the scale for `minimumPixelSize`, times the instance's own `instanceMatrix` (and the mesh's `matrixWorld` with `modelMatrixIsLocal`) |
| `modelViewMatrix` | The view's rotation, translated by the object's position relative to the camera of the pass (the main camera, or the light's for a shadow), computed in high and low parts so that it keeps centimeter precision far from the origin |
| `modelMatrix` | A translation to the object's position on the Earth (ECEF, meters) |
| `normalMatrix` | The view's rotation |

`modelMatrix` holds the position in 32-bit floats, which at the Earth's radius round it to about half a meter: use it for values that tolerate that (`worldPosition` for shadows), and project through `modelViewMatrix`.

The code after the motion's GLSL cannot read the mesh's own matrices: while it is moved, these names hold only the moved values. Names that start with `nvr_mo` or `NVR_MO` are taken by Motion and the built-in motions, so do not declare them in your shader.

### In an InstancedMeshDesc subclass

Call the protected `moveInstances(binding, options?)`. It draws one instance per object of `binding`, each placed in its object's frame by the mesh's `position`, `rotation` and `scale` and tinted by the object's `color` (multiplied into the material color) when it has one, or, with `undefined`, draws the descriptor's own instances again. `options.minimumPixelSize` (default `0`) is the smallest diameter, in pixels, of an instance on screen, measured on the bounding sphere of the geometry. While moved, `movedByMotion` is `true` and the instance methods throw.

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
    this.moveInstances(binding, {
      minimumPixelSize: 4, // smallest diameter on screen, in pixels
      // The getter of "Instanced Mesh Picking" in Custom Descriptor: picks then report the motion's objects.
      batchIds: () => this.batchIds,
    });
  }
}
```

### For any InstancedMesh

`applyInstanceMotion(meshes, binding, options)` makes instance `i` of each mesh follow object `binding.objects[i]`, with its `instanceMatrix` placing it in the object's frame. It moves the mesh in every pass, shadows included, and returns the function that undoes it. Each geometry keeps the object index the motion adds to it (the attribute `nvr_motionObject`, one float per instance its meshes can draw) after it is undone: the next bind reuses it, and three frees it when the geometry is disposed. It stays among the geometry's attributes, so `clone()`, `toJSON()` and merging geometries see it. A bind whose meshes can draw more instances replaces it with a larger one, and three does not free the one it replaces. Set the meshes' instance count to `binding.objects.length` first, and pass meshes that share materials or a geometry together. It throws, before changing anything, for a mesh that is not an `InstancedMesh`, a `RawShaderMaterial`, an own `customDepthMaterial`, a shadow caster whose materials cut out or displace the shadow differently, a geometry that another call moves, or an instance count that is not the number of objects.

The option `skin` :since[0.3.2] gives a mesh the `SkinnedMesh` whose skin bends its vertices, as three draws that `SkinnedMesh`, before the instance is placed; it returns `undefined` for a mesh without one. The mesh's geometry carries the skin's `skinIndex` and `skinWeight` (use the `SkinnedMesh`'s geometry), and each skinned mesh has materials of its own, since a material is drawn with one skin. The `SkinnedMesh` itself is not drawn, so three does not update it: pose its bones and call `skeleton.update()` before each frame is drawn. The call throws, before changing anything, for a `SkinnedMesh` without a skeleton, a geometry without the skin's attributes, or a material shared with a mesh of another skin or of none. Pass the same `skin` to `checkInstanceMotion` as its fourth argument.

```typescript
// One InstancedMesh per skinned node of a model, each with its own material
// (here a node with one material; `clone()` of a built-in material drops
// the `defines` you set on it).
const material = (skinned.material as MeshStandardMaterial).clone();
const mesh = new InstancedMesh(skinned.geometry, material, count);
const undo = applyInstanceMotion([mesh], binding, {
  radius: 1,
  modelMatrixIsLocal: true,
  skin: () => skinned,
});
// Every frame: pose the bones (e.g. with an AnimationMixer), then update the
// model's whole scene: a glTF's bones are not under its SkinnedMesh.
gltf.scene.updateMatrixWorld(true);
skinned.skeleton.update();
mesh.matrixWorld.copy(skinned.matrixWorld);
```

`checkInstanceMotion(ctx, meshes, binding)` also runs each material's own `onBeforeCompile` on the shader source three would compile, makes the moved vertex shader from the result as drawing does, and checks it against the [requirements](#requirements-of-a-moved-mesh), without compiling or changing the material. `MeshDesc`'s `checkMotion` calls it; call it yourself from a `checkMotion` you override. An `onBeforeCompile` that makes a different shader while the mesh is moved is checked as it is during the call, so put it in its moved state first.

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

  // MeshDesc's checkMotion checks raw, the InstancedMesh createMesh() returns.
  bindMotion(binding: MotionBinding | undefined): void {
    this.undo?.();
    this.undo = undefined;
    const mesh = this.instanced;
    if (!mesh || !binding) return; // draw the mesh's own instances again
    mesh.count = binding.objects.length;
    this.undo = applyInstanceMotion([mesh], binding, {
      radius: 1, // radius of one instance in its own units, for minimumPixelSize
      minimumPixelSize: 4,
      label: this.id, // names the mesh in the errors it reports
    });
  }
}
```

### A ShaderMaterial a motion can move

The smallest vertex shader a motion can move projects the vertex through `instanceMatrix` and `modelViewMatrix`, and turns the normal by `normalMatrix` and `instanceMatrix`:

```typescript
import { setupMaterialForMRT } from "@navaramap/three";
import { ShaderMaterial } from "three";

const material = new ShaderMaterial({
  vertexShader: /* glsl */ `
    varying vec3 vNormal;
    void main() {
      vNormal = normalize(normalMatrix * mat3(instanceMatrix) * normal);
      gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: /* glsl */ `
    varying vec3 vNormal;
    void main() {
      float light = 0.4 + 0.6 * max(dot(normalize(vNormal), vec3(0.0, 0.0, 1.0)), 0.0);
      gl_FragColor = vec4(vec3(0.2, 0.8, 1.0) * light, 1.0);
    }`,
});
// Writes vNormal to the G-buffer, and adds #include <common> and the logarithmic depth chunks.
setupMaterialForMRT(material, { normal: "vNormal" });
```

- `void main() {`: the motion places the instance at its start.
- `projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0)`: the moved place reaches the vertex only through these matrices.
- `normalMatrix * mat3(instanceMatrix) * normal`: the view-space normal of the moved instance, when the instance's own `instanceMatrix` scales every axis alike. For a scale that differs by axis, use three's `<defaultnormal_vertex>`, which corrects for it.

`setupMaterialForMRT` adds `#include <common>` at the start of a vertex shader that does not have it, so the motion's GLSL goes there and all the code you write reads the moved matrices. For three's features in the vertex shader (fog, morph targets), build it from three's chunks as the built-in shaders do: `#include <common>` before `main()`, and `<begin_vertex>` and `<project_vertex>` in it.

## Related Resources

- [Motion Descriptor](../../../three_default_descs/motion-desc/about/): the built-in motions and the meshes they can move
- [SampledPositionMotionDesc](../../../three_default_descs/motion-desc/sampled-position-motion-desc/): objects moving along timed positions
- [Custom Descriptor](../../../three/core/custom-desc/): the other descriptor kinds and their lifecycle
