---
title: Globe Class
description: API Reference for Globe Class - a class for managing globe display settings
sidebar:
  order: 1000
---

The Globe class provides an interface for accessing and modifying properties related to globe display. It manages globe display settings shared across different material types such as VectorTile, RasterTile, and RasterTerrain.

## How to Access

The Globe instance is accessed through the `globe` property of ThreeView.

```typescript
import ThreeView from "@navaramap/three";

const view = new ThreeView();

await view.init();

// Access the Globe instance
const globe = view.globe;

// Modify properties
globe.wireframe = true;
globe.opacity = 0.8;
```

## Properties

### maxSse

**Type:** `number`

**Description:** Screen space error threshold for LOD (Level of Detail) calculations. Smaller values load more detailed tiles.

**Default:** `2.0`

:::warning
This property is only effective at initialization time. Set it in the ThreeView constructor.
:::

**Example:**

```typescript
// Set in the constructor
const view = new ThreeView({
  maxSse: 1,
});

// Get the current value
console.log(view.globe.maxSse);
```

---

### segments

**Type:** `number`

**Description:** Minimum number of segments per side of each tile's mesh, for tiles drawn without terrain. A tile at a low zoom level covers a large part of the globe, so it is split further when this value is too small to keep the globe's outline round. The split doubles this value until the outline is round, so a value above the default can give slightly fewer segments than the default at the lowest zoom levels: `32` gives 128, 64 and 32 at zoom levels 0 to 2, and `10` gives 160, 80 and 40. Larger values add triangles to the many tiles of close views and have a performance impact.

**Default:** `10`

:::warning
This property is only effective at initialization time. Set it in the ThreeView constructor.
:::

**Example:**

```typescript
// Set in the constructor
const view = new ThreeView({
  segments: 32,
});

// Get the current value
console.log(view.globe.segments);
```

---

### color

**Type:** `Color | undefined`

**Description:** The base color of the globe surface. Sets the color displayed before tiles are loaded or in areas without tiles.

**Example:**

```typescript
import ThreeView, { Color } from "@navaramap/three";

const view = new ThreeView();

await view.init();

// Set the color
view.globe.color = new Color().setHex(0x1a1a2e);

// Set from a CSS color string
view.globe.color = new Color().setStyle("#2d3436");
```

---

### hideUnderground

**Type:** `boolean`

**Description:** Whether to hide underground geometry. Controls the display when the camera goes below the globe surface. The camera goes below the loaded terrain only with the camera option [`enableCollisionDetection`](../camera/#options) set to `false`, or in [`cameraFreeLook()`](../threeview-functions/#camerafreelook), which is not lifted: with `true`, it otherwise stays above the terrain, and wheel and pinch zoom never pass the surface at the center of the view. To see models below the terrain, set both `enableCollisionDetection` and `hideUnderground` to `false`. Below the loaded terrain under the camera (the ellipsoid where none is loaded there), a zoom-out moves the camera back in the same steps as a zoom-in, unless a surface is measured nearer ahead: then the distance to it scales the step. :since[0.3.2]

**Default:** `true`

:::warning
Disabling this value may cause unexpected behavior when using effect descriptors.
:::

**Example:**

```typescript
// Enable underground display (e.g., for underground model visualization)
view.globe.hideUnderground = false;

// Disable underground display (default)
view.globe.hideUnderground = true;
```

---

### useNormal

**Type:** `boolean`

**Description:** Whether to use normals. Affects lighting calculations.

**Default:** `false`

:::warning
This property is only effective at initialization time. Set it in the ThreeView constructor.
:::

**Example:**

```typescript
// Set in the constructor
const view = new ThreeView({
  useNormal: true,
});
```

---

### transparent

**Type:** `boolean`

**Description:** Whether to make the material transparent. When set to `true`, transparency can be adjusted using the `opacity` property.

**Default:** `false`

:::note
Blending only works with resource layers.
:::

**Example:**

```typescript
// Enable transparency
view.globe.transparent = true;
view.globe.opacity = 0.7;
```

---

### opacity

**Type:** `number`

**Description:** Global material opacity (0.0-1.0). Only takes effect when `transparent` is `true`.

**Default:** `1.0`

**Example:**

```typescript
// Set to semi-transparent
view.globe.transparent = true;
view.globe.opacity = 0.5;

// Restore to fully opaque
view.globe.opacity = 1.0;
```

---

### wireframe

**Type:** `boolean`

**Description:** Whether to render the material in wireframe mode. Used for debugging and visualization purposes.

**Default:** `false`

**Example:**

```typescript
// Enable wireframe mode
view.globe.wireframe = true;

// Disable wireframe mode
view.globe.wireframe = false;
```

## Setting Initialization-Time Properties

Some properties can only be set at initialization time. These are specified in the ThreeView constructor options.

```typescript
import ThreeView, { Color } from "@navaramap/three";

const view = new ThreeView({
  // Properties that can only be set at initialization
  maxSse: 1,
  segments: 32,
  useNormal: true,
  // Properties that can be changed at runtime
  color: new Color().setHex(0x1a1a2e),
  hideUnderground: true,
  transparent: false,
  opacity: 1.0,
  wireframe: false,
});

await view.init();

// After initialization, only runtime properties can be changed
view.globe.wireframe = true;
view.globe.opacity = 0.8;
```

## See Also

- [Color Class](../../../three/api/color/) - A class for representing colors
- [ThreeView Class](../../../three/api/threeview-class/) - Main view class
