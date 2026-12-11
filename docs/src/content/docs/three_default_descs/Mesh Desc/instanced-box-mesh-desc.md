---
title: InstancedBoxMeshDesc
description: GPU-instanced box mesh descriptor for navara_three
sidebar:
  order: 103
---

The `InstancedBoxMeshDesc` class is a mesh descriptor that renders multiple box instances using GPU instancing. All boxes share a single geometry and material, rendered in one draw call for high performance. It extends `InstancedMeshDesc`.

In addition to the properties below, all common properties from the base class (`position`, `rotation`, `scale`, `matrix`, `matrixWorld`, `geodetic`, `pickable`, `visible`) are available. See [MeshDesc](../mesh-desc-base) for details.

## Shared Material Properties

Shared material properties applied to all instances. These are specified in the `boxes` config object.

### color

**Type:** `Color`

**Description:** Specifies the base color for all instances using a `Color` instance.

**Default:** `new Color().setStyle("#ffffff")`

**Example:**

```typescript
import { Color } from "@navaramap/three";

{
  boxes: {
    color: new Color().setHex(0xff0000),
  }
}
```

### emissiveColor

**Type:** `Color`

**Description:** Specifies the emissive (self-illuminating) color using a `Color` instance.

**Default:** `new Color().setHex(0x000000)`

**Example:**

```typescript
import { Color } from "@navaramap/three";

{
  boxes: {
    emissiveColor: new Color().setHex(0x222222),
  }
}
```

### emissiveIntensity

**Type:** `number`

**Description:** Specifies the emissive intensity.

**Default:** `0`

**Example:**

```typescript
{
  boxes: {
    emissiveIntensity: 0.5,
  }
}
```

### opacity

**Type:** `number`

**Description:** Specifies the opacity. Ranges from 0.0 (fully transparent) to 1.0 (fully opaque).

**Default:** `1`

**Example:**

```typescript
{
  boxes: {
    opacity: 0.5,
  }
}
```

### transparent

**Type:** `boolean`

**Description:** Specifies whether to enable transparency.

**Default:** `false`

**Example:**

```typescript
{
  boxes: {
    transparent: true,
  }
}
```

### castShadow

**Type:** `boolean`

**Description:** Specifies whether the instances cast shadows.

**Default:** `false`

**Example:**

```typescript
{
  boxes: {
    castShadow: true,
  }
}
```

### receiveShadow

**Type:** `boolean`

**Description:** Specifies whether the instances receive shadows.

**Default:** `false`

**Example:**

```typescript
{
  boxes: {
    receiveShadow: true,
  }
}
```

## Per-Instance Properties (BoxChildConfig)

Properties for each individual box instance, specified in the `children` array.

### width

**Type:** `number`

**Description:** Specifies the width of the box (X-axis). Encoded as scale in the instance matrix. Multiplied with `scale.x` if both are specified.

**Default:** `1`

**Example:**

```typescript
{
  boxes: {
    children: [
      { width: 100 },
    ],
  }
}
```

### height

**Type:** `number`

**Description:** Specifies the height of the box (Y-axis). Encoded as scale in the instance matrix. Multiplied with `scale.y` if both are specified.

**Default:** `1`

**Example:**

```typescript
{
  boxes: {
    children: [
      { height: 100 },
    ],
  }
}
```

### depth

**Type:** `number`

**Description:** Specifies the depth of the box (Z-axis). Encoded as scale in the instance matrix. Multiplied with `scale.z` if both are specified.

**Default:** `1`

**Example:**

```typescript
{
  boxes: {
    children: [
      { depth: 100 },
    ],
  }
}
```

### color

**Type:** `Color | undefined`

**Description:** Specifies the per-instance color using a `Color` instance. Overrides the shared material `color` for this specific instance.

**Default:** `undefined` (uses shared material color)

**Example:**

```typescript
import { Color } from "@navaramap/three";

{
  boxes: {
    children: [
      { color: new Color().setHex(0xff0000) },
    ],
  }
}
```

### position

**Type:** `{ x: number, y: number, z: number } | undefined`

**Description:** Specifies the local position relative to the parent group.

**Default:** `{ x: 0, y: 0, z: 0 }`

**Example:**

```typescript
{
  boxes: {
    children: [
      { position: { x: 100, y: 0, z: 0 } },
    ],
  }
}
```

### rotation

**Type:** `{ x: number, y: number, z: number } | undefined`

**Description:** Specifies the local rotation (Euler angles in radians).

**Default:** `undefined`

**Example:**

```typescript
{
  boxes: {
    children: [
      { rotation: { x: 0, y: Math.PI / 4, z: 0 } },
    ],
  }
}
```

### scale

**Type:** `{ x: number, y: number, z: number } | undefined`

**Description:** Specifies the local scale. Multiplied with `width`, `height`, and `depth`.

**Default:** `{ x: 1, y: 1, z: 1 }`

**Example:**

```typescript
{
  boxes: {
    children: [
      { scale: { x: 2, y: 2, z: 2 } },
    ],
  }
}
```

### matrix

**Type:** `Matrix4 | undefined`

**Description:** Specifies a pre-computed transform matrix. When set, `position`, `rotation`, and `scale` are ignored.

**Default:** `undefined`

**Example:**

```typescript
import { Matrix4 } from "three";

{
  boxes: {
    children: [
      { matrix: new Matrix4().makeTranslation(100, 0, 0) },
    ],
  }
}
```

## Motion Properties :since[0.3.2]

Specified in the `boxes` config object. They are used only while a [motion](../../motion-desc/about/) moves this mesh (see [Moved by a motion](#moved-by-a-motion)).

### motionInstance

**Type:** `BoxChildConfig | undefined`

**Description:** The box drawn for each object. Its fields are those of `children`: `width`, `height`, `depth` and `color`, and `position`, `rotation`, `scale` and `matrix` in the object's frame (meters), where +Y is up, +Z points the way the object faces and +X to its left. An object's own `color` takes precedence over the `color` given here.

**Default:** `{}` (the default box at the object's position)

**Example:**

```typescript
{
  boxes: {
    motionInstance: { width: 2, height: 1.5, depth: 4.5 },
  }
}
```

### minimumPixelSize

**Type:** `number | undefined`

**Description:** While a motion moves this mesh, the smallest diameter, in pixels, of a box on screen. A box that would be smaller is scaled up about its object's position, so it stays visible from far away.

**Default:** `0`

## Moved by a motion :since[0.3.2]

While a [motion](../../motion-desc/about/) lists this mesh in its `targets`, the mesh draws one box per object the motion selects for it, where the motion places that object, instead of its `children`:

- Each box is [`motionInstance`](#motioninstance), at least [`minimumPixelSize`](#minimumpixelsize) across. The shared material properties still apply.
- `add()`, `removeAt()`, `updateAt()`, `clear()` and `replaceAll()` throw, and `handle.ref.movedByMotion` is `true`.
- `children` given to `handle.update()` are kept but not drawn.
- The mesh's own `position`, `rotation`, `scale`, `matrix`, `matrixWorld` and `geodetic` are not used.
- With `pickable`, a pick of a box reports the object's `id` as `featureId`, the object's `properties`, and this mesh's id as `layerId`.

Once the motion is deleted, or drops this mesh from its `targets`, the mesh draws its `children` again. See [SampledPositionMotionDesc](../../motion-desc/sampled-position-motion-desc/) for an example.

## Config

### effectIds

**Type:** `string[]` (optional)

**Description:** Specifies an array of selective effect descriptor IDs to apply to this mesh.

**Example:**

```typescript
{
  boxes: {
    effectIds: ["bloom-effect", "outline-effect"],
  }
}
```

## Instance Management

Methods inherited from [InstancedMeshDesc](../../../three/core/custom-desc/#custom-instanced-mesh-desc) for dynamic instance management:

### handle.ref.add(config)

Adds a new instance. Returns the index of the added instance.

```typescript
const index = handle.ref.add({
  position: { x: 100, y: 0, z: 0 },
  width: 20,
  height: 20,
  depth: 20,
  color: new Color().setHex(0xffff00),
});
```

### handle.ref.removeAt(index)

Removes an instance by index. Uses swap-with-last for O(1) removal. Instance order is not preserved.

```typescript
handle.ref.removeAt(1);
```

### handle.ref.updateAt(index, config)

Updates an instance at the given index with partial config.

```typescript
handle.ref.updateAt(0, {
  color: new Color().setHex(0xff00ff),
  height: 50,
});
```

### handle.ref.clear()

Removes all instances.

```typescript
handle.ref.clear();
```

### handle.ref.replaceAll(configs)

Batch replaces all instances. More efficient than `clear()` + multiple `add()` calls as it emits a single update notification.

```typescript
handle.ref.replaceAll([
  { position: { x: 0, y: 0, z: 0 }, width: 10, height: 10, depth: 10 },
  { position: { x: 20, y: 0, z: 0 }, width: 10, height: 10, depth: 10 },
]);
```

### handle.ref.count

Gets the number of active instances.

```typescript
console.log("Instance count:", handle.ref.count);
```

## Usage Examples

### Basic Usage

```typescript
import ThreeView, { Color } from "@navaramap/three";
import { InstancedBoxMeshDesc } from "@navaramap/three-default-descs";

const view = new ThreeView();
view.registerMesh("boxes", InstancedBoxMeshDesc);
await view.init();

const handle = view.addMesh<InstancedBoxMeshDesc>({
  boxes: {
    color: new Color().setHex(0xffffff),
    castShadow: true,
    children: [
      { position: { x: 0, y: 0, z: 0 }, width: 10, height: 20, depth: 10, color: new Color().setHex(0xff0000) },
      { position: { x: 30, y: 0, z: 0 }, width: 15, height: 10, depth: 15, color: new Color().setHex(0x00ff00) },
      { position: { x: 60, y: 0, z: 0 }, width: 5, height: 40, depth: 5, color: new Color().setHex(0x0000ff) },
    ],
  },
  position: { x: 0, y: 0, z: 6378137 },
});
```

### Dynamic Instance Management

```typescript
// Add a new instance
const index = handle.ref.add({
  position: { x: 90, y: 0, z: 0 },
  width: 20,
  height: 20,
  depth: 20,
  color: new Color().setHex(0xffff00),
});

// Update instance at index 0
handle.ref.updateAt(0, {
  color: new Color().setHex(0xff00ff),
  height: 50,
});

// Remove instance at index 1
handle.ref.removeAt(1);

// Replace all instances
handle.ref.replaceAll([
  { position: { x: 0, y: 0, z: 0 }, width: 10, height: 10, depth: 10 },
  { position: { x: 20, y: 0, z: 0 }, width: 10, height: 10, depth: 10 },
]);
```

### Updating Shared Material

```typescript
handle.update({
  boxes: {
    color: new Color().setHex(0x333333),
    emissiveColor: new Color().setHex(0xff0000),
    emissiveIntensity: 0.5,
    opacity: 0.8,
    transparent: true,
  },
});
```
