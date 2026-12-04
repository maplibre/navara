---
title: Usage
description: Parse and render MapLibre Style specifications on Navara's 3D globe.
sidebar:
  order: 2
---

## Overview

`MapLibreStylePlugin` parses a [MapLibre Style](https://maplibre.org/maplibre-style-spec/) JSON specification and translates its sources and layers into Navara layer operations. This enables existing MapLibre GL JS styles to be rendered on Navara's 3D globe with minimal changes.

## Basic Usage

Pass a MapLibre Style JSON to the plugin and add it before `view.init()`:

```typescript
import ThreeView from "@navaramap/three";
import { MapLibreStylePlugin } from "@navaramap/maplibre-style";
import style from "./style.json";

const view = new ThreeView({ container });
view.addPlugin(new MapLibreStylePlugin(style));
await view.init();

// Credit data sources
view.attribution?.add([
  {
    attribution: "© OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright",
  },
]);
```

### Loading from URL

Load a style from a remote URL instead of a static JSON:

```typescript
import ThreeView from "@navaramap/three";
import { MapLibreStylePlugin } from "@navaramap/maplibre-style";

const view = new ThreeView({ container });
const styleUrl = "https://example.com/style.json";
view.addPlugin(new MapLibreStylePlugin(styleUrl));
await view.init();
```

The plugin will fetch and parse the style during initialization.

## Advanced Usage

### With Font Configuration

To render text labels from symbol layers, pre-load fonts and pass them as style overrides:

```typescript
import { MapLibreStylePlugin, fetchFontStyleOverrides } from "@navaramap/maplibre-style";

const fontOverrides = await fetchFontStyleOverrides(
  "Open Sans",
  "https://fonts.googleapis.com/css2?family=Open+Sans:wght@600&display=swap",
);

const plugin = new MapLibreStylePlugin(style, {
  overrides: fontOverrides,
});
view.addPlugin(plugin);
await view.init();
```

For multiple fonts:

```typescript
import { MapLibreStylePlugin, fetchFontStyleOverrides } from "@navaramap/maplibre-style";

const [openSans, roboto] = await Promise.all([
  fetchFontStyleOverrides("Open Sans", googleFontsUrl1),
  fetchFontStyleOverrides("Roboto", googleFontsUrl2),
]);

const plugin = new MapLibreStylePlugin(style, {
  overrides: {
    "font-faces": {
      ...openSans["font-faces"],
      ...roboto["font-faces"],
    },
  },
});
view.addPlugin(plugin);
await view.init();
```

### Style Overrides

Style overrides let you add font faces for text rendering without editing the original style JSON:

```typescript
const plugin = new MapLibreStylePlugin(style, {
  overrides: {
    // Add font-faces for text rendering
    "font-faces": {
      "Open Sans": [
        {
          url: "https://fonts.gstatic.com/.../opensans.woff2",
          "unicode-range": "U+0-7F",
        },
      ],
    },
  },
});
```

**Note:** Currently, only `font-faces` overrides are supported. Other properties (like `layers` or `sources`) are not merged.

### Models on Fill and Line Layers

A `fill` layer with a `navara:trees` or `navara:scatter` key in its `metadata` also places 3D models inside its polygons: `navara:trees` for forests, `navara:scatter` for any other model (rocks, benches, lamp posts). A layer can have both. A `line` layer with one of these keys places models in rows along its lines, with `spacing` and `offsets`. Like the style layer itself, a `fill` layer uses only the polygons of its source layer and a `line` layer only its lines: point features in the source layer get no models. MapLibre GL JS ignores `metadata`, so the same style still renders there as a flat fill.

```json
{
  "id": "wood",
  "type": "fill",
  "source": "openmaptiles",
  "source-layer": "landcover",
  "filter": ["==", ["get", "class"], "wood"],
  "paint": { "fill-color": "#3f6b3a" },
  "metadata": {
    "navara:trees": {
      "url": "https://example.com/models/broadleaf.glb",
      "density": 300,
      "size": 14
    },
    "navara:scatter": {
      "url": "https://example.com/models/rock.glb",
      "density": 5
    }
  }
}
```

On a `line` layer, the same keys line the streets:

```json
{
  "id": "street",
  "type": "line",
  "source": "openmaptiles",
  "source-layer": "transportation",
  "filter": ["==", ["get", "class"], "minor"],
  "paint": { "line-color": "#ffffff" },
  "metadata": {
    "navara:trees": {
      "url": "https://example.com/models/broadleaf.glb",
      "spacing": 12,
      "offsets": [-8, 8]
    }
  }
}
```

The models use the layer's `filter`, including zoom-dependent filters, and the layer's `paint` properties do not apply to them. The fill keeps drawing under the trees, so its `fill-color` shows as the canopy where trees are sparse. `treeCanopyColor(url)` from `@navaramap/three` resolves to the color of the model seen from above. It matches the hue of the trees, not their lit brightness.

Each value is an object with the fields of the [`scatter`](../../../three/material/scatter-material/#properties) material, and `navara:trees` takes the defaults of the [`trees`](../../../three/material/trees-material/) material:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `url` | `string` | — | URL of a glTF model, Y up, in meters, with its origin at the point that stands on the ground. Required unless `models` is set. |
| `models` | `{ url: string; weight?: number; values?: string[]; size?: number; sizeVariation?: number }[]` | — | Models of a mix. Each instance draws one of them, in proportion to the weights (default `1`). An instance keeps its model on every tile and reload. `values` lists the `modelProperty` values of the features the model is placed in (every feature when absent). `size` and `sizeVariation` replace the layer's for that model. Used instead of `url`. |
| `modelProperty` | `string` | — | Feature property whose value chooses among `models`. Numbers match in their shortest decimal form (`3`, `2.5`) and booleans as `true` or `false`. A feature whose value matches no model gets no instances. |
| `density` | `number` | `300` | Instances per hectare inside polygons. |
| `spacing` | `number` | — | Meters between instances along lines. Lines draw no models without it. |
| `offsets` | `number[]` | `[0]` | Rows beside the line in meters: right of the line's direction when positive, left when negative. |
| `heading` | `number` | — | Heading of every model in degrees clockwise, from north (from the line's direction along lines; rows on the left are turned half a turn). A random heading per model when absent. |
| `size` | `number` | `12` for trees, else the model's own height | Height in meters. |
| `sizeVariation` | `number` | `0.3` for trees, else `0` | Spread of heights around `size`, as a fraction. |
| `maxPerTile` | `number` | `4096` | Most instances one tile draws. A tile far from the camera draws an even subset. |
| `height` | `number` | `0` | Height above the ground in meters. |
| `wind` | `number` | `0` | How far the top of a model sways, as a fraction of its height. The wind blows east. Models sway only while the view renders frames, for example with `animation: true`. |
| `impostor` | `boolean` | `true` for trees, else `false` | Draws small instances as an image of the model. |
| `dither` | `boolean` | `true` | Fades instances in and out with a dither pattern. `false` switches them at once. |
| `quality` | `"low" \| "medium" \| "high" \| "ultra"` | `"ultra"` | Detail the models give up for speed ([`quality`](../../three/material/scatter-material/#quality)). Another value is dropped with a warning. |
| `clampToGround` | `boolean` | `true` | Places the models on the terrain. |
| `color` | `string` | `"#ffffff"` | CSS color multiplied into the model's colors. |
| `castShadow` | `boolean` | `false` | The models cast shadows. |
| `receiveShadow` | `boolean` | `false` | The models receive shadows. |
| `lit` | `boolean` | `undefined` | Same as `lit` on a model material. |

Requirements:

- The layer is a `fill` layer.
- The layer's source is a `vector` source.

The plugin logs a warning and adds no models when a requirement is not met or both `url` and `models` are missing. It also warns about a field with an unknown name or a wrong type and ignores that field.

## Constructor

```typescript
new MapLibreStylePlugin(
  styleOrUrl: StyleSpecification | string,
  options?: MapLibreStylePluginOptions
)
```

Creates a new MapLibre Style plugin instance.

### Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `styleOrUrl` | `StyleSpecification \| string` | MapLibre Style JSON object or URL to fetch it from |
| `options` | `MapLibreStylePluginOptions` | Optional configuration |

### Options

```typescript
type MapLibreStylePluginOptions = {
  overrides?: Partial<StyleSpecification>;
  tileJsonPlugin?: TileJsonPlugin;
  forceMapLibreFov?: boolean;
};
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `overrides` | `Partial<StyleSpecification>` | `undefined` | Partial style overrides; currently the plugin merges only `font-faces`. |
| `tileJsonPlugin` | `TileJsonPlugin` | `undefined` | Custom TileJsonPlugin instance. If not provided, a new one will be created and managed internally. |
| `forceMapLibreFov` | `boolean` | `false` | When `true`, forces MapLibre's fixed FOV (~36.87°) for camera calculations. When `false` or `undefined`, uses Navara's default FOV. |

### Example

```typescript
import { MapLibreStylePlugin } from "@navaramap/maplibre-style";

// With style object
const plugin = new MapLibreStylePlugin(styleJson);

// With style URL
const plugin = new MapLibreStylePlugin("https://example.com/style.json");

// With options
const plugin = new MapLibreStylePlugin(styleJson, {
  overrides: await fetchFontStyleOverrides("Open Sans", cssUrl),
});
```

## Methods

### setPaintProperty() :since[0.3.2]

```typescript
setPaintProperty(layerId: string, name: string, value: unknown): void
```

Sets a paint property of a style layer, as MapLibre's `map.setPaintProperty` does. `value` is a value or an expression, as in a style; `null` or `undefined` resets the property to its default. A name ending in `-transition`, such as `fill-color-transition`, sets the timing of the property's later changes. A value equal to the current one changes nothing. A missing layer, a property the layer type does not have or an invalid value logs a warning and changes nothing.

A new value of these properties blends from the value the layer shows to the new one, over the property's `-transition`, or else the style's root `transition` (300 ms with no delay by default), along the `cubic-in-out` curve. Features that appear while it blends, in new tiles or after a zoom, show the value of the same moment.

| Layer            | Properties that blend                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------- |
| `fill`           | `fill-color`, `fill-opacity`                                                                              |
| `fill-extrusion` | `fill-extrusion-color`, `fill-extrusion-opacity`, `fill-extrusion-base`, `fill-extrusion-height`          |
| `line`           | `line-color`, `line-opacity`, `line-width`                                                                |
| `circle`         | `circle-color`, `circle-opacity`                                                                          |
| `symbol`         | `text-color`, `text-opacity`, `icon-color`, `icon-opacity`                                                |

Every other paint property, every property of a `raster`, `background`, `hillshade` or `color-relief` layer, and a change to or from a value that reads feature data (`["get", ...]`, `["id"]`, ...) apply at once. A new value on a `fill`, `fill-extrusion`, `line`, `circle` or `symbol` layer re-evaluates every loaded feature of the layer once.

Where the blend differs from maplibre-gl-js:

- A change made while the same property blends starts from the value shown at that moment; maplibre-gl-js starts it from the earlier blend, which keeps moving.
- A change from a value that reads feature data applies at once; maplibre-gl-js keeps showing the old value until the transition would end.
- Colors blend in linear RGB; maplibre-gl-js blends sRGB values, so a color half way through a blend is lighter than in maplibre-gl-js.
- A change takes the `-transition` set before it. maplibre-gl-js also takes one set after it, before the next frame.
- A color's alpha and its layer's opacity property make one opacity: when both change at once with different timings, the opacity follows the timing that ends last.

```typescript
plugin.setPaintProperty("water", "fill-color-transition", { duration: 1000 });
plugin.setPaintProperty("water", "fill-color", "#3366ff");
```

### dispose()

```typescript
dispose(): void
```

Cleans up all resources when the plugin is removed. Removes event listeners, deletes layers/sources, and disposes child plugins. Call this method when removing the plugin to prevent memory leaks.

After calling `dispose()`, the plugin instance should not be reused.

```typescript
plugin.dispose();
```

## Helper Functions

### fetchFontStyleOverrides()

```typescript
async function fetchFontStyleOverrides(
  familyName: string,
  cssUrl: string | string[]
): Promise<Partial<StyleSpecification>>
```

Fetches font files from a CSS URL (e.g., Google Fonts) and returns style overrides with `font-faces` configuration.

#### Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `familyName` | `string` | Font family name to register (e.g., "Open Sans") |
| `cssUrl` | `string \| string[]` | CSS URL(s) to fetch the font from |

#### Returns

`Promise<Partial<StyleSpecification>>` - Style overrides with `font-faces` field populated.

#### Example

```typescript
import { fetchFontStyleOverrides } from "@navaramap/maplibre-style";

const overrides = await fetchFontStyleOverrides(
  "Open Sans",
  "https://fonts.googleapis.com/css2?family=Open+Sans:wght@600&display=swap"
);

const plugin = new MapLibreStylePlugin(style, { overrides });
```

### fontFamilyToStyleOverrides()

```typescript
function fontFamilyToStyleOverrides(
  fontFamilies: FontFamily[]
): Partial<StyleSpecification>
```

Converts Navara `FontFamily` objects to MapLibre Style `font-faces` format.

#### Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `fontFamilies` | `FontFamily[]` | Array of FontFamily objects to convert |

#### Returns

`Partial<StyleSpecification>` - Style overrides with `font-faces` field.

#### Example

```typescript
import { fetchFontFamilyFromCss } from "@navaramap/three";
import { fontFamilyToStyleOverrides } from "@navaramap/maplibre-style";

const openSans = await fetchFontFamilyFromCss(
  "Open Sans",
  "https://fonts.googleapis.com/css2?family=Open+Sans:wght@600&display=swap"
);

const roboto = await fetchFontFamilyFromCss(
  "Roboto",
  "https://fonts.googleapis.com/css2?family=Roboto:wght@400&display=swap"
);

const overrides = fontFamilyToStyleOverrides([openSans, roboto]);
const plugin = new MapLibreStylePlugin(style, { overrides });
```

### convertFontFacesToFontFamilies()

```typescript
function convertFontFacesToFontFamilies(
  fontFaces: FontFacesSpecification
): FontFamily[]
```

Converts MapLibre Style `font-faces` to Navara `FontFamily` objects. Useful for extracting fonts from an existing style.

#### Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `fontFaces` | `FontFacesSpecification` | MapLibre Style font-faces object |

#### Returns

`FontFamily[]` - Array of Navara FontFamily objects.

#### Example

```typescript
import { convertFontFacesToFontFamilies } from "@navaramap/maplibre-style";

// Extract fonts from a style
const fontFamilies = convertFontFacesToFontFamilies(style["font-faces"]);

// Register fonts manually
for (const family of fontFamilies) {
  view.addFontFamily(family);
}
```

## Types

### MapLibreStylePluginOptions

```typescript
type MapLibreStylePluginOptions = {
  overrides?: Partial<StyleSpecification>;
  tileJsonPlugin?: TileJsonPlugin;
};
```

Configuration options for `MapLibreStylePlugin` constructor.

See [Constructor Options](#options) for details.

### StyleSpecification

Defined by `@maplibre/maplibre-gl-style-spec`. See the [MapLibre Style Specification](https://maplibre.org/maplibre-style-spec/) for the complete schema.

### FontFacesSpecification

Part of `StyleSpecification`, defines font files for text rendering:

```typescript
type FontFacesSpecification = {
  [familyName: string]:
    | FontFaceSpecification
    | FontFaceSpecification[];
};

type FontFaceSpecification = {
  url: string;
  "unicode-range"?: string | string[];
};
```

#### Example

```json
{
  "font-faces": {
    "Open Sans": [
      {
        "url": "https://fonts.gstatic.com/.../opensans-regular.woff2",
        "unicode-range": "U+0-7F"
      },
      {
        "url": "https://fonts.gstatic.com/.../opensans-japanese.woff2",
        "unicode-range": "U+3040-309F, U+30A0-30FF"
      }
    ]
  }
}
```

## Lifecycle

The plugin follows the standard Navara plugin lifecycle:

1. **Construction** - `new MapLibreStylePlugin(style, options)`
2. **Registration** - `view.addPlugin(plugin)` (before `view.init()`)
3. **Initialization** - `await view.init()` triggers the plugin's `init()` method
   - Fetches style from URL if needed
   - Parses and validates the style
   - Registers fonts from `font-faces`
   - Initializes background handler
   - Applies camera position from root properties (center, zoom, pitch, bearing, etc.). As with MapLibre, properties the style omits keep the current camera's values; a missing `center` keeps the point directly below the camera. A style without any of them leaves the camera unchanged.
   - Adds all sources and layers
   - Sets up zoom change detection
4. **Usage** - The plugin is now active and managing the style
5. **Disposal** - `plugin.dispose()` cleans up resources

## Complete Example

```typescript
import ThreeView from "@navaramap/three";
import { DefaultPlugin } from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";
import {
  MapLibreStylePlugin,
  fetchFontStyleOverrides,
} from "@navaramap/maplibre-style";

// Load fonts
const fontOverrides = await fetchFontStyleOverrides(
  "Open Sans",
  "https://fonts.googleapis.com/css2?family=Open+Sans:wght@600&display=swap",
);

// Load style
const style = await fetch("https://example.com/style.json").then(r => r.json());

// Create plugins
const view = new ThreeView({ container });
const tileJsonPlugin = new TileJsonPlugin();
const maplibrePlugin = new MapLibreStylePlugin(style, {
  overrides: fontOverrides,
  tileJsonPlugin,
});

// Add plugins
view.addPlugin(new DefaultPlugin());
view.addPlugin(tileJsonPlugin);
view.addPlugin(maplibrePlugin);

await view.init();

// Add attribution
view.attribution?.add([
  {
    attribution: "© OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright",
  },
]);
```

## Related Resources

- [Supported Features](../supported-features/) - Complete feature matrix
- [MapLibre Style Specification](https://maplibre.org/maplibre-style-spec/) - Official spec
