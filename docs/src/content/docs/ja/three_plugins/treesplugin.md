---
title: TreesPlugin
description: 木向けのデフォルトを持つ scatter マテリアルで、navara_three に森と街路樹を描画します。
sidebar:
  order: 9
since: 0.3.2
---

## 概要

`TreesPlugin` は森と街路樹を描画します。glTF の木のモデルを `vector-tile` ソース上にインスタンス描画し、ポリゴンの内側に散らして、ラインに沿って列状に配置し、ポイントにはそれぞれ 1 本の木を置きます。`addLayer()` は、[`scatter`](../../three/material/scatter-material/) マテリアルが木向けのデフォルトから始まる [vector レイヤー](../../three/layer/vector-layer/) を追加し、木の下に地表へ貼り付けた塗りを追加することもできます。

このプラグインは公開 API だけを使います。岩や街灯など、ほかのモデル向けのプリセットも同じ形のプラグインとして作れます。ユーザーの `scatter` フィールドの下にデフォルトを置くだけです。

## 使い方

```typescript
import ThreeView from "@navaramap/three";
import { TreesPlugin } from "@navaramap/three-plugins";

const view = new ThreeView({ container });
const trees = new TreesPlugin();
view.addPlugin(trees);
await view.init();

const tiles = view.addSource({
  type: "vector-tile",
  url: "https://example.com/tiles/{z}/{x}/{y}.mvt",
  maxZoom: 14,
});

trees.addLayer({
  source: tiles,
  sourceLayers: ["forest"],
  trees: {
    url: "https://example.com/models/oak.glb",
    density: 300,
    size: 14,
  },
});
```

木のモデルは glTF または GLB ファイルで、Y が上、単位はメートル、原点は幹の根元です。

## 木向けのデフォルト

`trees` は [ScatterMaterial](../../three/material/scatter-material/#properties) のすべてのフィールドを受け取ります。設定しなかったフィールドは次の値になります（`TREE_DEFAULTS`）：

| フィールド | 木 | `scatter` のデフォルト |
| --- | --- | --- |
| [`size`](../../three/material/scatter-material/#size) | `12`（メートル） | モデルの元の高さ |
| [`sizeVariation`](../../three/material/scatter-material/#sizevariation) | `0.3` | `0` |
| [`impostor`](../../three/material/scatter-material/#impostor) | `true` | `false` |

追加されるのは `scatter` マテリアルを持つ通常の `vector` レイヤーです。そのため後からの更新には `scatter` キーを使い、更新で指定しなかったフィールドはそのまま残ります：

```typescript
const forest = trees.addLayer({ source: tiles, trees: { url } });
forest.trees.update({ type: "vector", scatter: { quality: "medium" } });
```

## 混交林

[`models`](../../three/material/scatter-material/#models) に複数のモデルを並べると混ぜて配置でき、[`modelProperty`](../../three/material/scatter-material/#modelproperty) で地物のプロパティによって選べます。OpenMapTiles の `landcover` は、管理された森林（`subclass` が `forest`）と自然林（`wood`）を区別します：

```typescript
trees.addLayer({
  source: tiles,
  sourceLayers: ["landcover"],
  trees: {
    modelProperty: "subclass",
    models: [
      { url: "https://example.com/models/pine.glb", weight: 3, size: 16, values: ["forest"] },
      { url: "https://example.com/models/oak.glb", weight: 1, size: 14, values: ["wood"] },
    ],
  },
});
```

## 遠くの森

遠くの木はインポスターとして描画されます（[詳細度のレベルとインポスター](../../three/material/scatter-material/#詳細度のレベルとインポスター)を参照）。詳細な木のモデルには詳細度のレベルも必要で、[`navara-scatter-tiles lods`](../../scatter_tiles/levels-of-detail/) コマンドがそれを書き出します。詳細なモデルの密な森はカメラの近くで数百万の三角形を描画し、[`quality`](../../three/material/scatter-material/#quality) を下げるとその数が減ります。

浅い角度から見た森では、高さ 48 ピクセル未満の木が 1 ピクセルあたり約 6 層の樹冠になるまで間引かれます。それでも背後にあるものは隠れます。

木は距離に応じて間引かれるため、遠くの森はほとんどがその下の地面になります。木の下に樹冠の塗りを追加してください（次のセクション）。

## 樹冠の塗り

`canopy` は、同じソースレイヤーに対する 2 つ目の `vector` レイヤーとして、地表に貼り付けたポリゴンの塗りを追加します。そうすると遠くの森がベースマップ上の点ではなく森として見えます。

```typescript
const forest = trees.addLayer({
  source: tiles,
  sourceLayers: ["landcover"],
  trees: {
    modelProperty: "class",
    models: [{ url: "https://example.com/models/oak.glb", values: ["wood"] }],
  },
  canopy: true,
});
```

- `canopy: true` は、木を上から見た色で塗ります。各モデルの [`scatterModelTopColor()`](../../three/api/scatter-model-top-color/) を重みで混ぜた色です。塗りはモデルが読み込まれるまで非表示で、どのモデルも読み込めない場合は非表示になります。塗りの `show` を自分で設定した後は、プラグインは `show` を変えません。
- `canopy: { color }` は色を指定します。
- 塗りは木が生えるポリゴンだけに表示されます。`geometryTypes` に `"polygon"` がない場合や `density` が 0 の場合は表示されず、`modelProperty` がある場合はいずれかのモデルが生える地物だけに表示されます（ネストしたパスも含みます）。
- 塗りは `trees.update()` に従います。木が生える場所が変わると塗りも更新され、モデルが変わると色も変わります。

塗りが専用のレイヤーなのは、`maxZoom` を超えてタイルを読み込むのが、マテリアルが `scatter` だけのレイヤーだからです。

## 街路樹

街路樹はラインに沿った列として配置します。[`spacing`](../../three/material/scatter-material/#spacing) と [`offsets`](../../three/material/scatter-material/#offsets) を設定してください（[ラインに沿った配置](../../three/material/scatter-material/#ラインに沿った配置)を参照）。

```typescript
trees.addLayer({
  source: tiles,
  sourceLayers: ["transportation"],
  trees: { url, spacing: 12, offsets: [-8, 8], density: 0 },
});
```

## 風

[`wind`](../../three/material/scatter-material/#wind) は木の先端を揺らします（木の高さに対する割合）。木が動くのはフレームを描画している間だけなので、`animation: true` でビューを作成します：

```typescript
const view = new ThreeView({ container, animation: true });
// ...
trees.addLayer({ source: tiles, sourceLayers: ["forest"], trees: { url, wind: 0.03 } });
```

## API

### `addLayer(desc)`

```typescript
addLayer(desc: TreesLayerDescription): TreesLayers
```

木と、`canopy` がある場合はその下の塗りを追加します。`view.init()` の後に呼び出してください。

`TreesLayerDescription` は、`type` とマテリアルを除いた `vector` レイヤーの記述に、次のフィールドを加えたものです：

| フィールド | 型 | 説明 |
| --- | --- | --- |
| `trees` | `ScatterMaterial` | 木向けのデフォルトの上に置く `scatter` のフィールド。 |
| `canopy` | `boolean \| { color?: Color }` | 樹冠の塗りを追加します。デフォルト：なし。 |

戻り値は `{ trees, canopy }` で、木のレイヤーと、`canopy` を設定した場合は塗りのレイヤーです。どちらも通常のレイヤーなので、それぞれ更新・削除できます。

### `TREE_DEFAULTS`

上の表の木向けのデフォルトを、`scatter` マテリアルとして表したものです。

### `treesGrowIn(trees, properties)`

```typescript
treesGrowIn(trees: ScatterMaterial, properties: Record<string, unknown> | undefined): boolean
```

`properties` を持つ地物に木が生えるかどうかを、エンジンの配置と同じ規則で返します。モデルが 1 つ（または `url`）で `modelProperty` がなければ、すべての地物に生えます。それ以外では、重みが正のモデルが地物の `modelProperty` の値を `values` に含むとき、またはそのモデルに `values` がないときに生えます。`modelProperty` がない場合、地物には `values` と比べる値がありません。`modelProperty` のパスは、エンジンと同じくネストしたオブジェクトと JSON テキストの中を読みます。ベクタータイルが 32 ビット浮動小数点数で保存した数値は、JavaScript では拡張された値（`0.1` は `0.10000000149011612`）になるため、そのようなプロパティはテキストか整数の値で照合してください。2^53 を超える整数も、JavaScript では同じように桁が失われます。

## 関連リソース

- [ScatterMaterial](../../three/material/scatter-material/)
- [Vector Layer](../../three/layer/vector-layer/)
- [scatterModelTopColor()](../../three/api/scatter-model-top-color/)
- [モデルの LOD](../../scatter_tiles/levels-of-detail/)
