---
title: About
description: Tools that prepare trees for Navara forests, from tree points and detailed tree models.
sidebar:
  order: 1
since: nightly
---

## What is forest_tiles?

`@navaramap/forest-tiles` prepares trees for Navara, on the command line (Node 22 or later) or from a script. It provides:

- **Tree tilesets**: `navara-forest-tiles <config>` writes a 3D Tiles tileset of instanced trees from tree points, such as a city's tree inventory. Each tree is a feature of its own that a click picks. See [Tree Tilesets](../tree-tilesets/).
- **Levels of detail**: `navara-forest-tiles lods` turns a detailed tree model into one GLB holding its levels of detail, for [`TreesPlugin`](../../three_plugins/treesplugin/) and any [`scatter`](../../three/material/scatter-material/) layer. See [Levels of Detail](../levels-of-detail/).

The two serve different data. A tileset places each tree of a list where it stands. [`TreesPlugin`](../../three_plugins/treesplugin/) scatters trees inside forest polygons of vector tiles, at a density, so it covers forests of any size without a list of trees.

## Installation

`@navaramap/forest-tiles` is published only in [nightly builds](../../three/introduction/install/#nightly-builds):

```bash
npm install @navaramap/forest-tiles@nightly
npx navara-forest-tiles --help
```
