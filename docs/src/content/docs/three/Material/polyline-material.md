---
title: PolylineMaterial
description: Polyline material for navara_three
sidebar:
  order: 550
---

`PolylineMaterial` represents a material for polyline geometry rendering.

## Properties

### blur :since[0.3.2]

**Type:** `number | undefined`

**Description:** Width in pixels over which the edge of the line fades out, following the `line-blur` property of the MapLibre Style Spec and drawn as MapLibre draws it: a blurred line reaches half a device pixel beyond its [`width`](#width) on each side, and its opacity rises from zero there to full over `blur` pixels plus one device pixel. On a line clamped to the ground and draped, that pixel is a drape texel, as for `width`. Unlike MapLibre, which widens every line this way, Navara does so only while `blur` is above 0, so a line grows by one device pixel (one texel when draped) as its blur leaves 0. When the fade is longer than half the drawn width, the whole line fades and its center reaches only (`width` / 2 + 0.5) / (`blur` + 1) of full opacity, with `width` and `blur` counted in device pixels (CSS pixels times the device pixel ratio), or in drape texels on a draped line, while the line is narrower than `maxWidth`. A round [`cap`](#cap) fades around its arc in the same way, while a square cap and the ends of the dashes keep a hard edge. A blurred line is blended with what lies behind it, as with [`transparent`](#transparent), whatever `transparent` is set to. Unless the line is draped, its faded edge still writes depth, so a translucent object drawn later behind it is hidden under that faint band, as with an `opacity` below 1; set [`depthWrite`](#depthwrite) to `false` when that matters more than depth-based effects on the line. `0` draws a hard edge.

**Default:** `0`

**Example:**

```typescript
{
  polyline: {
    width: 12,
    blur: 4
  }
}
```

### cap

**Type:** `"butt" | "round" | "square" | undefined`

**Description:** Shape of the ends of the line and of the dashes of its [`dashArray`](#dasharray) pattern. `"round"` adds a half circle, half a line width in radius, beyond both ends of the line and of every dash. Each dash is therefore one line width longer than its `dashArray` entry, and a dash of length `0` is drawn as a dot. `"square"` extends both ends of the line by half a line width and leaves the ends of the dashes square. A closed ring has no ends.

**Default:** `"butt"`

**Example:**

```typescript
{
  polyline: {
    // A dotted line
    dashArray: [0, 2],
    cap: "round"
  }
}
```

### castShadow

**Type:** `boolean | undefined`

**Description:** Specifies whether the polyline casts shadows.

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    castShadow: true
  }
}
```

### clampToGround

**Type:** `boolean`

**Description:** Specifies whether to clamp the polyline to the ground.

**Default:** Required

**Example:**

```typescript
{
  polyline: {
    clampToGround: true
  }
}
```

### color

**Type:** `Color`

**Description:** Specifies the polyline color as a `Color` instance.

**Default:** Required

**Example:**

```typescript
import { Color } from "@navaramap/three";

{
  polyline: {
    color: new Color().setHex(0x0066cc)
  }
}
```

### dashArray

**Type:** `number[] | undefined`

**Description:** Lengths of the alternating dashes and gaps of the line, in multiples of the line width. The pattern repeats along the line with a period equal to the sum of the entries, following the `line-dasharray` property of the MapLibre Style Spec. An array with an odd number of entries therefore ends in a dash that joins the first one: `[1, 2, 1]` draws dashes two line widths long. An empty array draws a solid line.

The pattern keeps its place on the line while the camera moves, and a dash is drawn up to twice as long as specified, depending on the camera distance. A line that is not clamped to the ground starts the pattern in the middle of its longest gap, and a line clamped with [`clampToGround`](#clamptoground) starts it with the first dash. A clamped line of a GeoJSON source continues one pattern across the tiles it is drawn in, while a line of a vector-tile source, or a [`tiled`](#tiled) line that is not clamped, restarts the pattern at every tile boundary. Picking treats the gaps as part of the line.

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    width: 4,
    // 12px dashes separated by 8px gaps
    dashArray: [3, 2]
  }
}
```

### depthWrite

**Type:** `boolean | undefined`

**Description:** Enables writing to the depth buffer. Set to `false` for transparent materials to prevent depth sorting issues.

**Default:** `true`

**Example:**

```typescript
{
  polyline: {
    depthWrite: false
  }
}
```

### effectIds

**Type:** `string[] | undefined`

**Description:** Specifies the IDs of selective effects to apply (e.g., "bloom", "outline"). Used in conjunction with SelectiveBloomEffectDesc or SelectiveOutlineEffectDesc.

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    effectIds: ["bloom", "outline"]
  }
}
```

### emissiveColor

**Type:** `Color | undefined`

**Description:** Specifies the emissive color as a `Color` instance.

**Default:** `undefined`

**Example:**

```typescript
import { Color } from "@navaramap/three";

{
  polyline: {
    emissiveColor: new Color().setHex(0xff0000)
  }
}
```

### emissiveIntensity

**Type:** `number | undefined`

**Description:** Specifies the emissive intensity.

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    emissiveIntensity: 0.5
  }
}
```

### geodesic :since[0.3.2]

**Type:** `boolean | undefined`

**Description:** Specifies whether edges drawn through the tiled path (`clampToGround` or `tiled`) of a GeoJSON source follow the geodesic. When `true`, two consecutive vertices more than 180° apart in longitude are also joined the short way, across the antimeridian; a closed ring that would then no longer close, such as one around a pole, is kept as given. When `false`, edges are straight lines in Web Mercator and longitudes are used as given, so a longitude of 190° lies east of 180°, as in MapLibre. Edges outside the tiled path and edges from vector tile sources are not affected.

The option applies to the whole layer: its tiled `polygon` and `polyline` share one geometry, which follows the geodesic unless both set `geodesic: false`. It is read when the layer's tiles are first built, so changing it on an existing layer has no effect.

**Default:** `true`

**Example:**

```typescript
{
  polyline: {
    clampToGround: true,
    geodesic: false
  }
}
```

### geometryTypes

**Type:** `("line" | "polygon")[] | undefined`

**Description:** Source geometry categories this material consumes. When set to include `"polygon"`, polygon boundary rings (the outer ring and any holes) render as closed polylines at the ring's base height. Extruded side edges are not included, so use the polygon material's [`outline`](../polygon-material/#outline) for extruded polygons. Setting the array replaces the default, so include `"line"` when line geometry should keep rendering. This option applies when the layer's geometry is built: set it at layer creation. `layer.update()` applies a new value only to tiles loaded afterwards, so already-loaded tiles keep their previous geometry until the layer is re-created.

**Default:** `["line"]`

**Example:**

```typescript
{
  polyline: {
    geometryTypes: ["line", "polygon"]
  }
}
```

### height

**Type:** `number | undefined`

**Description:** Specifies the height of the polyline. The unit is meters.

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    height: 1
  }
}
```

### lit

**Type:** `boolean | undefined`

**Description:** Applies the lighting equation to the color output. When `false`, the polyline renders as plain albedo. The rest of the lit pipeline still runs, so normals and the shadow G-buffer keep being written. Leaving it unset follows the scene default, [`view.lit`](../../../three/api/threeview-properties/#lit). Setting it explicitly overrides that default in either direction.

**Default:** `undefined` (follows `view.lit`)

**Example:**

```typescript
{
  polyline: {
    lit: false // Plain albedo output, e.g. for a deferred lighting pass
  }
}
```

### maxWidth

**Type:** `number | undefined`

**Description:** Maximum line width in pixels, clamping the rendered width regardless of zoom level. Smaller values are cheaper to render as they reduce fragment shader overdraw.

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    maxWidth: 10
  }
}
```

### receiveShadow

**Type:** `boolean | undefined`

**Description:** Specifies whether the polyline receives shadows.

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    receiveShadow: true
  }
}
```

### show

**Type:** `boolean | undefined`

**Description:** Specifies whether to show the polyline.

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    show: true
  }
}
```

### transparent

**Type:** `boolean | undefined`

**Description:** Enables transparency and alpha blending. This allows the polyline to be rendered with opacity.

**Default:** `false`

**Example:**

```typescript
{
  polyline: {
    transparent: true
  }
}
```

:::note
Enabling `transparent` might cause unexpected behavior when using selective effects.
:::

### tiled

**Type:** `boolean | undefined`

**Description:** Splits the polyline into XYZ vector tiles for rendering, even when the data source is not an MVT layer. This can improve performance for large polylines. Enabling `clampToGround` implicitly forces `tiled` to `true`.

**Default:** `false`

**Example:**

```typescript
{
  polyline: {
    tiled: true
  }
}
```

### width

**Type:** `number`

**Description:** Specifies the width of the polyline. The unit is pixels.

**Default:** Required

**Example:**

```typescript
{
  polyline: {
    width: 3
  }
}
```
