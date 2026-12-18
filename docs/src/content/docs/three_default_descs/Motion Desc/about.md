---
title: Motion Descriptor
description: Motion descriptor types for navara_three, which move the instances of other meshes over time
sidebar:
  order: 200
since: 0.3.2
---

A motion moves the instances of other meshes over time. It draws nothing itself: it places each of its objects (a position and the way it faces) on the GPU, and the meshes listed in its `targets` draw one instance per object at that place. One motion can move several meshes, for example glTF models for some objects and points for the others, chosen by a property of each object.

A motion sets where its objects are and which way they face, and nothing else. To change the color or the style of features over time, use the transitions of [FeatureEvaluator](../../../three/api/feature-evaluator/).

A motion is added with `view.addMotion()`. The [Motion](../../../three/core/motion/) page covers the API every motion shares (`targets`, `view.motions`, the handle) and how to write your own motion or target.

## Available Motion Descriptor Types

| Descriptor Type | Key | Description |
| --------------- | --- | ----------- |
| [SampledPositionMotionDesc](../sampled-position-motion-desc) | `sampledPositions` | Moves objects along positions sampled over time, such as people, vehicles or aircraft |

## Targets

A mesh that a motion can move is a target. Listing any other mesh in `targets` throws.

| Descriptor Type | Key | What each object draws | `minimumPixelSize` |
| --------------- | --- | ---------------------- | ------------------ |
| [InstancedPointMeshDesc](../../mesh-desc/instanced-point-mesh-desc) | `points` | A circle `pixelSize` pixels across | ❌ |
| [InstancedSphereMeshDesc](../../mesh-desc/instanced-sphere-mesh-desc) | `spheres` | A sphere whose radius in meters is the mesh's `scale` | ✅ |
| [InstancedBoxMeshDesc](../../mesh-desc/instanced-box-mesh-desc) | `boxes` | A box whose width, height and depth in meters are the mesh's `scale` | ✅ |
| [InstancedCylinderMeshDesc](../../mesh-desc/instanced-cylinder-mesh-desc) | `cylinders` | A cylinder of the shared `radiusTop` and `radiusBottom` and a height of 1, times the mesh's `scale` | ✅ |
| [InstancedPlaneMeshDesc](../../mesh-desc/instanced-plane-mesh-desc) | `planes` | A plane whose width and height in meters are the `x` and `y` of the mesh's `scale` | ✅ |
| [InstancedGltfModelMeshDesc](../../mesh-desc/instanced-gltf-model-mesh-desc) | `gltfModels` | The glTF model, scaled by the mesh's `scale` | ✅ |

`minimumPixelSize`, set in the mesh's own config (for example `spheres.minimumPixelSize`), is the smallest diameter, in pixels, of an instance's bounding sphere on screen while a motion moves the mesh: an instance that would be smaller is drawn larger, about its object's position, so it stays visible from far away. A `points` instance is always `pixelSize` pixels across, so it has no `minimumPixelSize`.

An entry of `targets` is a mesh handle, or an object with these fields:

- `mesh`: the mesh handle.
- `filter`: selects the objects the mesh draws. See [Motion](../../../three/core/motion/#targets).

A glTF with skinned meshes cannot be moved: `addMotion` throws if the model has loaded, and a model that loads later logs an error and keeps drawing its `children`.

While a motion moves a target:

- The target draws one instance per object the motion selects for it, instead of its `children`. Changes to `children` are kept, and drawn again once no motion moves the target, placed as on any mesh by the same `position`, `rotation` and `scale`.
- Its `add()`, `removeAt()`, `updateAt()`, `clear()` and `replaceAll()` throw.
- Except on `points`, each object's frame takes the place of the target's `geodetic`, `matrix` and `matrixWorld`, and the target's `position`, `rotation` and `scale` place each instance in that frame, in meters. In that frame +Y is up, +Z points the way the object faces and +X to its left. Updating `position`, `rotation` or `scale` with `handle.update()` moves the instances. The sizes in `children` (`radius`, `width`, ...) are not used.
- An instance's color is its target's own color (the `color` of its shared material, or the model's own colors for `gltfModels`), multiplied by its object's `color` when the object has one.
- With `pickable`, a pick of one of its instances reports the object's `id` as `featureId`, the object's `properties`, and the target's id as `layerId`.

## Basic Usage

```typescript
import ThreeView, { Color } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import type {
  InstancedSphereMeshDesc,
  SampledPositionMotionDesc,
} from "@navaramap/three-default-descs";

const view = new ThreeView<DefaultDescriptions>();
view.addPlugin(new DefaultPlugin());
await view.init();

// The spheres the motion moves: one per object, 5 m across.
const spheres = view.addMesh<InstancedSphereMeshDesc>({
  scale: { x: 2.5, y: 2.5, z: 2.5 },
  spheres: {
    color: new Color().setStyle("#ff6600"),
    minimumPixelSize: 6, // at least 6 pixels across, however far away
  },
});

const t0 = Date.parse("2026-01-01T09:00:00Z");
const motion = view.addMotion<SampledPositionMotionDesc>({
  sampledPositions: {
    objects: [
      {
        id: "runner",
        times: [t0, t0 + 600_000],
        positions: [139.7671, 35.6812, 0, 139.7745, 35.6866, 0],
      },
    ],
    time: t0,
  },
  targets: [spheres],
});

// Move every object to another time.
motion.update({ sampledPositions: { time: t0 + 60_000 } });
```
