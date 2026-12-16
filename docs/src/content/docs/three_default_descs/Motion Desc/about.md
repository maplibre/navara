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
| [InstancedSphereMeshDesc](../../mesh-desc/instanced-sphere-mesh-desc) | `spheres` | The sphere of its `motionInstance` | ✅ |
| [InstancedBoxMeshDesc](../../mesh-desc/instanced-box-mesh-desc) | `boxes` | The box of its `motionInstance` | ✅ |
| [InstancedCylinderMeshDesc](../../mesh-desc/instanced-cylinder-mesh-desc) | `cylinders` | The cylinder of its `motionInstance` | ✅ |
| [InstancedPlaneMeshDesc](../../mesh-desc/instanced-plane-mesh-desc) | `planes` | The plane of its `motionInstance` | ✅ |
| [InstancedGltfModelMeshDesc](../../mesh-desc/instanced-gltf-model-mesh-desc) | `gltfModels` | The glTF model, placed by its `motionInstance` | ✅ |

A `points` instance is always `pixelSize` pixels across, so it has no `minimumPixelSize`. A glTF with skinned meshes cannot be moved: `addMotion` throws if the model has loaded, and a model that loads later logs an error and keeps drawing its `children`.

While a motion moves a target:

- The target draws one instance per object the motion selects for it, instead of its `children`. Changes to `children` are kept, and drawn again once no motion moves the target.
- Its `add()`, `removeAt()`, `updateAt()`, `clear()` and `replaceAll()` throw.
- Its own placement (`position`, `rotation`, `scale`, `matrix`, `matrixWorld`, `geodetic`) is not used.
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
  spheres: {
    color: new Color().setStyle("#ff6600"),
    motionInstance: { radius: 2.5 },
    minimumPixelSize: 6,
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
