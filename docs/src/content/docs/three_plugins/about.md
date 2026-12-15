---
title: About
description: Overview and features of three_plugins.
sidebar:
  order: 1
---

## What is three_plugins?

`three_plugins` is a collection of use-case specific plugins for `navara_three`. While the core library provides the `Plugin` base class and `three_default_plugin` handles descriptor registration, `three_plugins` provides higher-level plugins that solve specific use cases out of the box.

## Relationship with Other Packages

```text
navara_three (core: ThreeView, Plugin, addPlugin)
  ├── three_default_descs (descriptor implementations)
  ├── three_default_plugin (DefaultPlugin: bulk descriptor registration)
  └── three_plugins (use-case specific plugins)
        ├── PersonViewPlugin (keyboard-driven first/third-person view controller)
        ├── OverlayPlugin (world-to-screen HTML overlay projection)
        ├── CesiumIonPlugin (Cesium Ion quantized-mesh terrain)
        ├── TileJsonPlugin (TileJSON 3.0.0 tile source registration)
        ├── StreetLightsPlugin (street lamps, roof beacons and traffic at night)
        ├── TreesPlugin (forests and street trees over vector tiles)
        ├── CZMLPlugin (CZML documents whose style changes over time)
        ├── DevtoolsPlugin (development tools: profiler, layer and camera inspectors)
        └── MaterialSchemaPlugin (layer materials and styles as JSON for style UIs;
                                  the schema itself is @navaramap/material-schema)
```

`three_plugins` depends on `navara_three` for the `Plugin` base class and core APIs, and on `three_default_plugin` for the `DefaultDescriptions` type. Each plugin is independent. You can use one without the other.

## Installation

```typescript
import {
  PersonViewPlugin,
  OverlayPlugin,
  moveOverlayElement,
  CesiumIonPlugin,
  TileJsonPlugin,
  StreetLightsPlugin,
  TreesPlugin,
  CZMLPlugin,
  DevtoolsPlugin,
  MaterialSchemaPlugin,
} from "@navaramap/three-plugins";
```

## Available Plugins

### PersonViewPlugin

A keyboard-driven first-/third-person view controller. Drives a virtual position on the globe with WASD / arrow keys and follows it with a chase camera (TPV) or eye camera (FPV). Optionally attaches a GLTF character whose animations cross-fade between idle and dash. See [PersonViewPlugin](../personviewplugin/) for details.

### OverlayPlugin

Projects geographic positions (lat/lng/alt) to screen coordinates on every render frame, enabling HTML overlays that track world positions. See [OverlayPlugin](../overlayplugin/) for details.

### CesiumIonPlugin

Resolves a Cesium Ion asset endpoint at `init()` time and registers it as a quantized-mesh terrain layer via `addTerrain()`. See [CesiumIonPlugin](../cesiumionplugin/) for details.

### TileJsonPlugin

Fetches a TileJSON 3.0.0 document and registers it as a single raster, vector, or raster-DEM (elevation) tile source via `addSource()`, deriving the tile URL, zoom range, scheme, attribution (and, for raster-DEM, the MapLibre-compatible `tileSize` / `encoding`) from the document. See [TileJsonPlugin](../tilejsonplugin/) for details.

### StreetLightsPlugin :since[0.3.2]

Takes the roads and the buildings of a vector tile set, each with its source and a reader for its properties, draws the road surfaces, and streams the zoom 14 tiles in around a position to place street lamps along the roads, red beacons on the roofs the reader picks and cars that drive the road segments. The lamps and beacons take part in the selective effects given to `start()`, such as the built-in bloom. See [StreetLightsPlugin](../streetlightsplugin/) for details.

### TreesPlugin :since[0.3.2]

Adds a vector layer of glTF tree models over a vector tile source, from the `scatter` material with tree defaults: scattered inside polygons, in rows along lines and one at each point. It can add a draped canopy fill under the trees, colored like the models seen from above. See [TreesPlugin](../treesplugin/) for details.

### CZMLPlugin :since[0.3.2]

Reads a CZML document whose shapes stay in place while their style or visibility changes over time, and shows its polygons, polylines and labels as layers. While the document plays, each sampled height and color moves from one sample to the next as a transition blended on the GPU, and `setTime()` or `setSample()` moves it to another point in time. See [CZMLPlugin](../czmlplugin/) for details, and [Supported CZML](../czmlplugin/supported-features/) for the supported properties.

### DevtoolsPlugin :since[0.3.2]

Development tools on one panel: a profiler (frame time, memory, downloads, render buffers) a layer inspector (each layer's cost, visibility and a style form) and a camera inspector (position, orientation and field of view, with copy and paste). For development builds only. See [DevtoolsPlugin](../devtoolsplugin/) for details.

### MaterialSchemaPlugin :since[0.3.2]

Describes every layer material the engine accepts as JSON: the materials of each layer type, and each field's kind, documentation, default, accepted values and whether a change applies at once or only after the layer is added again. `describeLayer()` adds a layer's own values, for building a style UI. See [MaterialSchemaPlugin](../materialschemaplugin/) for details.

## Usage

All plugins follow the standard plugin lifecycle: create an instance, register it with `view.addPlugin()` before `view.init()`, and then use plugin-specific methods after initialization.

```typescript
import ThreeView from "@navaramap/three";
import { DefaultPlugin } from "@navaramap/three-default-plugin";
import { PersonViewPlugin, OverlayPlugin } from "@navaramap/three-plugins";

const view = new ThreeView({ container, animation: true });

const defaultPlugin = new DefaultPlugin();
const personView = new PersonViewPlugin({
  character: {
    modelUrl: "/glTF/bird/scene.gltf",
    animation: {
      idleClip: "Gliding",
      dashClip: "Flapping",
      speed: 1.0,
      crossfadeDuration: 0.3,
    },
  },
});
const overlay = new OverlayPlugin({ maxDistance: 100_000 });

view.addPlugin(defaultPlugin);
view.addPlugin(personView);
view.addPlugin(overlay);

await view.init();

personView.start();
```

## Related Resources

- [About Plugin](../../three/introduction/about-plugin/): Plugin system concepts
- [Plugin API](../../three/core/plugin/): How to implement plugins
- [three_default_plugin](../../three_default_plugin/about/): DefaultPlugin details
