---
title: InstancedPointMeshDesc
description: Mesh descriptor that draws circles of a fixed size on screen, at given positions or where a motion places them
sidebar:
  order: 108
since: 0.3.2
---

The `InstancedPointMeshDesc` class draws circles of a fixed size on screen, all in one draw call. It draws them at the positions of its [`children`](#children), or, while a [motion](../../motion-desc/about/) moves it, one circle per object where the motion places it.

It is registered as `points` by [DefaultPlugin](../../../three_default_plugin/about/).

## Properties

Specified in the `points` config object. A `handle.update()` that changes any of them draws every point again from the new config.

### color

**Type:** `Color | undefined`

**Description:** Color of every point that has no color of its own.

**Default:** White

**Example:**

```typescript
import { Color } from "@navaramap/three";

{
  points: {
    color: new Color().setStyle("#ffd400"),
  }
}
```

### pixelSize

**Type:** `number | undefined`

**Description:** Diameter of each point on screen, in pixels. It stays the same at any distance.

**Default:** `8`

### children

**Type:** `PointChildConfig[] | undefined`

**Description:** The points drawn while no motion moves this mesh (see [PointChildConfig](#pointchildconfig)).

**Default:** `[]`

**Example:**

```typescript
import { geodeticToVector3 } from "@navaramap/three";

const p = geodeticToVector3({ lng: 139.7671, lat: 35.6812, height: 10 });

{
  points: {
    children: [{ position: { x: p.x, y: p.y, z: p.z } }],
  }
}
```

## PointChildConfig

| Field      | Type                                                 | Description                                                    |
| ---------- | ---------------------------------------------------- | -------------------------------------------------------------- |
| `position` | [`XYZ`](../../../three/api/types/#xyz) \| `undefined` | Position of the point in ECEF meters.                          |
| `color`    | `Color \| undefined`                                 | Color of the point. Default: the [`color`](#color) of `points`. |

## Config

### pickable

**Type:** `boolean` (optional)

**Description:** Enables picking of each point. Set next to `points`, not inside it.

**Default:** `false`

## Moved by a motion

While a motion lists this mesh in its `targets`, it draws one point per object the motion selects for it, where the motion places that object, instead of its `children`:

- An object's own `color` takes precedence over [`color`](#color).
- `children` given to `handle.update()` are kept but not drawn.
- With `pickable`, a pick of a point reports the object's `id` as `featureId`, the object's `properties`, and this mesh's id as `layerId`.

Once the motion is deleted, or drops this mesh from its `targets`, the mesh draws its `children` again. See [SampledPositionMotionDesc](../../motion-desc/sampled-position-motion-desc/) for an example.

## Instance Access

### handle.ref.count

The number of points drawn.

### handle.ref.batchIds

The batch id of each point drawn, in order, when `pickable` is `true`. Empty otherwise.

## Usage Example

```typescript
import ThreeView, { Color, geodeticToVector3 } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import type { InstancedPointMeshDesc } from "@navaramap/three-default-descs";

const view = new ThreeView<DefaultDescriptions>();
view.addPlugin(new DefaultPlugin());
await view.init();

const stations = [
  { lng: 139.7671, lat: 35.6812 },
  { lng: 139.7006, lat: 35.6896 },
];

const handle = view.addMesh<InstancedPointMeshDesc>({
  points: {
    color: new Color().setStyle("#00aaff"),
    pixelSize: 10,
    children: stations.map(({ lng, lat }) => {
      const p = geodeticToVector3({ lng, lat, height: 20 });
      return { position: { x: p.x, y: p.y, z: p.z } };
    }),
  },
  pickable: true,
});
```
