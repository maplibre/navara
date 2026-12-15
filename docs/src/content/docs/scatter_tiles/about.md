---
title: About
description: Tools that prepare instanced models for Navara, from points and detailed models.
sidebar:
  order: 1
since: 0.3.2
---

## What is scatter_tiles?

`@navaramap/scatter-tiles` prepares instanced models for Navara, on the command line (Node 22 or later) or from a script. It provides:

- **Tilesets**: `navara-scatter-tiles <config>` writes a 3D Tiles tileset of instanced glTF models from points, such as a city's tree inventory. It is configured like a [`scatter`](../../three/material/scatter-material/) layer, and each instance is a feature of its own that a click picks. See [Tilesets](../tilesets/).
- **Levels of detail**: `navara-scatter-tiles lods` turns a detailed model into one GLB holding its levels of detail, for any [`scatter`](../../three/material/scatter-material/) layer, such as the trees of [`TreesPlugin`](../../three_plugins/treesplugin/). See [Levels of Detail](../levels-of-detail/).

The two serve different data. A tileset places each point of a list where it stands. A [`scatter`](../../three/material/scatter-material/) layer places models inside the polygons of vector tiles, at a density, so it covers areas of any size without a list of points.

## Installation

```bash
npm install @navaramap/scatter-tiles
npx navara-scatter-tiles --help
```
