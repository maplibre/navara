---
title: About
description: 木のポイントや詳細な木のモデルから、Navara の森のための木を準備するツール。
sidebar:
  order: 1
since: nightly
---

## forest_tiles とは

`@navaramap/forest-tiles` は、Navara のための木をコマンドライン（Node 22 以降）またはスクリプトから準備します。次の機能を提供します。

- **木のタイルセット**：`navara-forest-tiles <config>` は、都市の樹木台帳のような木のポイントから、インスタンス化された木の 3D Tiles タイルセットを書き出します。各木は個別のフィーチャーで、クリックでピックできます。[Tree Tilesets](../tree-tilesets/) を参照してください。
- **詳細度のレベル**：`navara-forest-tiles lods` は、詳細な木のモデルを、詳細度のレベルを含む 1 つの GLB に変換します。[`TreesPlugin`](../../three_plugins/treesplugin/) や任意の [`scatter`](../../three/material/scatter-material/) レイヤーで使います。[Levels of Detail](../levels-of-detail/) を参照してください。

この 2 つは扱うデータが異なります。タイルセットは一覧の各木を、それが立つ場所に置きます。[`TreesPlugin`](../../three_plugins/treesplugin/) はベクタータイルの森のポリゴンの内側に密度に従って木を散らすため、木の一覧がなくても任意の大きさの森を覆えます。

## インストール

`@navaramap/forest-tiles` は [nightly ビルド](../../three/introduction/install/#nightly-ビルド)でのみ公開されています。

```bash
npm install @navaramap/forest-tiles@nightly
npx navara-forest-tiles --help
```
