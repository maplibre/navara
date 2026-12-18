---
title: SampledPositionMotionDesc
description: Motion descriptor that moves objects along positions sampled over time
sidebar:
  order: 201
since: 0.3.2
---

The `SampledPositionMotionDesc` class moves objects that travel over time, such as people, vehicles or aircraft, each along its own list of timed positions. Every object's samples are loaded once. Changing [`time`](#time) moves all objects at once, with no work per object on the CPU, so tens of thousands of objects can play smoothly.

The meshes in [`targets`](#targets) draw the objects. Each target can draw all objects or select a subset. See [Motion Descriptor](../about/) for the meshes that can be targets.

It is registered as `sampledPositions` by [DefaultPlugin](../../../three_default_plugin/about/).

```typescript
import ThreeView, { Color } from "@navaramap/three";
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

// Buses are drawn as a glTF model.
const buses = view.addMesh<InstancedGltfModelMeshDesc>({
  scale: { x: 1.5, y: 1.5, z: 1.5 },
  gltfModels: { url: "/models/bus.glb" },
  pickable: true,
});

// People and bicycles are drawn as points.
const points = view.addMesh<InstancedPointMeshDesc>({
  points: { color: new Color().setStyle("#ffd400"), pixelSize: 8 },
  pickable: true,
});

const t0 = Date.parse("2026-01-01T09:00:00Z");
const motion = view.addMotion<SampledPositionMotionDesc>({
  sampledPositions: {
    objects: [
      {
        id: "bus-1",
        times: [t0, t0 + 600_000],
        positions: [139.7671, 35.6812, 0, 139.7745, 35.6866, 0],
        properties: { kind: "bus" },
      },
      {
        id: "walker-1",
        times: [t0, t0 + 300_000, t0 + 600_000],
        positions: [139.766, 35.681, 0, 139.768, 35.682, 0, 139.769, 35.684, 0],
        properties: { kind: "walk" },
      },
    ],
    time: t0 + 150_000,
  },
  targets: [
    {
      mesh: buses,
      filter: ({ properties }) => properties.kind === "bus",
      minimumPixelSize: 24,
    },
    {
      mesh: points,
      filter: ({ properties }) =>
        properties.kind === "walk" || properties.kind === "bike",
    },
  ],
});

// Move every object to another time, for example once per frame while playing.
motion.update({ sampledPositions: { time: t0 + 160_000 } });

view.on("featureClick", (info) => {
  // `featureId` is the object's `id`, `layerId` the id of the mesh that drew it.
  if (info) console.log(info.featureId, info.properties, info.layerId);
});
```

## Where an object is shown

An object is shown from its first sample to its last, and only within its [`availability`](#sampledpositionobject). Between two samples it moves in a straight line, at constant speed, from one to the other. At a sample's time exactly it is at that sample. Its samples are sorted by time, and of two samples with the same time the later one in the list is used. A sample with a value that is not a finite number is left out. An object whose `positions` do not hold three values per time is not shown, and a warning is logged.

Positions are taken as given: an object is not placed on the terrain.

When the samples of all objects are more than the GPU can hold, or the device cannot render to float textures (`EXT_color_buffer_float`), an error is logged and the targets draw their own `children`.

## Properties

Specified in the `sampledPositions` config object.

### objects

**Type:** `SampledPositionObject[] | undefined`

**Description:** The objects and their samples (see [SampledPositionObject](#sampledpositionobject)). Between two samples an object moves in a straight line, placed to within about 6 cm on a 1,000 km segment and closer on a shorter one.

**Default:** `[]`

**Example:**

```typescript
{
  sampledPositions: {
    objects: [
      { id: 1, times: [t0, t1], positions: [139.7, 35.6, 0, 139.8, 35.6, 0] },
    ];
  }
}
```

### time

**Type:** `number | Date | undefined`

**Description:** The time the objects are shown at, as a `Date` or milliseconds since the Unix epoch. Times are resolved to well under a millisecond, however long the samples span.

**Default:** The time `objects` were last set (`Date.now()` then). It does not advance by itself: set `time` to move the objects.

**Example:**

```typescript
{
  sampledPositions: {
    time: new Date("2026-01-01T09:05:00Z");
  }
}
```

### heading

**Type:** `number | "direction" | undefined`

**Description:** The way the objects face: a heading in degrees clockwise from north, or `"direction"` to face the way each object moves. An object that stops keeps the heading it had.

**Default:** `"direction"`

**Example:**

```typescript
{
  sampledPositions: {
    heading: 90;
  }
}
```

### targets

**Type:** `MotionTargetConfig[] | undefined`

**Description:** The meshes that draw the objects. Each mesh can draw all objects or use a `filter` callback to select a subset, and `minimumPixelSize` keeps its instances at least that many pixels across on screen. Set `targets` alongside `sampledPositions`. See [Motion](../../../three/core/motion/#targets) for the selection rules and [Motion Descriptor](../about/#targets) for `minimumPixelSize`.

**Default:** `[]`

**Example:**

```typescript
{
  sampledPositions: { objects },
  targets: [
    { mesh: buses, filter: ({ properties }) => properties.kind === "bus" },
    {
      mesh: points,
      filter: ({ properties }) =>
        properties.kind === "walk" || properties.kind === "bike",
    },
  ],
}
```

### visible

**Type:** `boolean | undefined`

**Description:** Whether the objects are shown. While it is `false`, every instance the motion moves is hidden. Set next to `sampledPositions`, or with `motion.visible`.

**Default:** `true`

## SampledPositionObject

| Field          | Type                                   | Description                                                                         |
| -------------- | -------------------------------------- | ----------------------------------------------------------------------------------- |
| `id`           | `string \| number`                     | Identifies the object in picks and in `getPosition()`.                              |
| `times`        | `ArrayLike<number>`                    | Sample times, milliseconds since the Unix epoch.                                    |
| `positions`    | `ArrayLike<number>`                    | Longitude, latitude (degrees) and height above the ellipsoid (meters) per sample.   |
| `availability` | `[number, number] \| undefined`        | Start and end, in milliseconds since the Unix epoch, outside which it is not shown. |
| `properties`   | `Record<string, unknown> \| undefined` | Reported by picks, and available to the target’s `filter`.                          |
| `color`        | `Color \| undefined`                   | Color of the instance that draws it, over the color of the target.                  |

## Updating

`handle.update()` merges the given fields into the config. What it costs depends on what changes:

| Change                     | What happens                                                                                                                                                           |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sampledPositions.time`    | Every object moves on the GPU. The work on the CPU does not grow with the number of objects.                                                                           |
| `sampledPositions.heading` | Every object turns. The samples are not loaded again.                                                                                                                  |
| `sampledPositions.objects` | Every sample is loaded again, and every target draws the new objects.                                                                                                  |
| `targets`                  | New targets and targets whose selection or `minimumPixelSize` changed are bound again. A new `filter` function counts as a selection change. A mesh left out draws its own `children` again. |
| `visible`                  | Every instance the motion moves is shown or hidden.                                                                                                                    |

## Methods

### getPosition

**Signature:** `getPosition(id: string | number, time?: number | Date): MovingObjectPosition | undefined`

**Description:** The position of an object at `time` (default: the shown time), as `{ lng, lat, height, heading }` with `heading` in degrees clockwise from north, or `undefined` while it is not shown. It follows the same rules as the drawing, for example to move the camera with an object. When several objects share `id`, it returns the position of the first of them in `objects`; each is still drawn and picked on its own.

**Example:**

```typescript
const p = motion.ref.getPosition("bus-1");
if (p)
  view.setCamera({
    lng: p.lng,
    lat: p.lat,
    height: 300,
    heading: p.heading,
    pitch: -30,
    roll: 0,
  });
```
