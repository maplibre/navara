---
title: About
description: ポイントや詳細なモデルから、Navara のためのインスタンス化されたモデルを準備するツール。
sidebar:
  order: 1
since: 0.3.2
---

## scatter_tiles とは

`@navaramap/scatter-tiles` は、Navara のためのインスタンス化されたモデルを、コマンドライン（Node 22 以降）またはスクリプトから準備します。次の機能を提供します。

- **タイルセット**：`navara-scatter-tiles <config>` は、都市の樹木台帳のようなポイントから、インスタンス化された glTF モデルの 3D Tiles タイルセットを書き出します。[`scatter`](../../three/material/scatter-material/) レイヤーと同じように設定し、各インスタンスは個別のフィーチャーで、クリックでピックできます。[Tilesets](../tilesets/) を参照してください。
- **詳細度のレベル**：`navara-scatter-tiles lods` は、詳細なモデルを、詳細度のレベルを含む 1 つの GLB に変換します。[`TreesPlugin`](../../three_plugins/treesplugin/) の木など、任意の [`scatter`](../../three/material/scatter-material/) レイヤーで使います。[Levels of Detail](../levels-of-detail/) を参照してください。

この 2 つは扱うデータが異なります。タイルセットは一覧の各ポイントを、それが立つ場所に置きます。[`scatter`](../../three/material/scatter-material/) レイヤーはベクタータイルのポリゴンの内側に密度に従ってモデルを置くため、ポイントの一覧がなくても任意の大きさの範囲を覆えます。

## インストール

```bash
npm install @navaramap/scatter-tiles
npx navara-scatter-tiles --help
```
