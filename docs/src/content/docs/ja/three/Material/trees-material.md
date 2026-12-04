---
title: TreesMaterial
description: navara_three の Trees マテリアル
sidebar:
  order: 610
since: 0.3.2
---

`TreesMaterial` は森と街路樹を描画します。glTF の木のモデルを `vector` レイヤー上にインスタンス描画し、ポリゴンの内側に散らして、ラインに沿って列状に配置し、ポイントにはそれぞれ 1 本の木を置きます。`vector-tile` ソースの [vector レイヤー](../../../three/layer/vector-layer/) の `trees` キーで設定します。

`trees` は、木向けのデフォルトを持つ [`scatter`](../../../three/material/scatter-material/) です。同じフィールドを受け取り、木を同じ方法で配置します。異なるのは次のデフォルトだけです：

| フィールド                                                                 | `trees`                       | `scatter`              |
| -------------------------------------------------------------------------- | ----------------------------- | ---------------------- |
| [`size`](../../../three/material/scatter-material/#size)                   | `12`（メートル）              | モデルの元の高さ       |
| [`sizeVariation`](../../../three/material/scatter-material/#sizevariation) | `0.3`                         | `0`                    |
| [`impostor`](../../../three/material/scatter-material/#impostor)           | `true`                        | `false`                |

すべてのフィールドは [ScatterMaterial](../../../three/material/scatter-material/#properties) を参照してください。

```typescript
import ThreeView from "@navaramap/three";

const view = new ThreeView({ container });
await view.init();

const tiles = view.addSource({
  type: "vector-tile",
  url: "https://example.com/tiles/{z}/{x}/{y}.mvt",
  maxZoom: 14,
});

view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["forest"],
  trees: {
    url: "https://example.com/models/oak.glb",
    density: 300,
    size: 14,
  },
});
```

木のモデルは glTF または GLB ファイルで、Y 軸が上、単位はメートル、原点は幹の根元です。

## 樹種が混ざった森

[`models`](../../../three/material/scatter-material/#models) に複数のモデルを列挙すると混ぜて配置でき、[`modelProperty`](../../../three/material/scatter-material/#modelproperty) でフィーチャーのプロパティによってモデルを選べます。OpenMapTiles の `landcover` は、人工林（`subclass` が `forest`）と自然林（`wood`）を区別します：

```typescript
{
  trees: {
    modelProperty: "subclass",
    models: [
      { url: "https://example.com/models/pine.glb", weight: 3, size: 16, values: ["forest"] },
      { url: "https://example.com/models/oak.glb", weight: 1, size: 14, values: ["wood"] }
    ]
  }
}
```

## 遠くの森

遠くの木はインポスターとして描画されます（[詳細度のレベルとインポスター](../../../three/material/scatter-material/#詳細度のレベルとインポスター)を参照）。詳細な木のモデルには詳細度のレベルも必要です。[`navara-forest-tiles lods`](../../../forest_tiles/levels-of-detail/) コマンドがそれを書き出します。詳細なモデルの密な森はカメラの近くで数百万の三角形を描画します。[`quality`](../../../three/material/scatter-material/#quality) を下げると、その数が減ります。

浅い角度から見た森では、高さ 48 ピクセル未満の木が 1 ピクセルあたり約 6 層の樹冠になるまで間引かれます。それでも背後にあるものは隠れます。

木は距離に応じて間引かれるため、遠くの森はほとんどがその下の地面になります。木の下に森の塗りを描画してください（次のセクション）。

## 森の塗り

同じソースレイヤーに対する 2 つ目の `vector` レイヤーで、森のポリゴンを地表に貼り付けた塗りとして描画します。そうすると遠くの森がベースマップ上の点ではなく森として見えます。[`treeCanopyColor()`](../../../three/api/tree-canopy-color/) は、モデルを上から見た色を返します。

```typescript
import ThreeView, { Color, treeCanopyColor } from "@navaramap/three";

const view = new ThreeView({ container });
await view.init();

const tiles = view.addSource({
  type: "vector-tile",
  url: "https://example.com/tiles/{z}/{x}/{y}.mvt",
  maxZoom: 14,
});
const url = "https://example.com/models/oak.glb";

// 木の下の塗り。
view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["forest"],
  polygon: {
    clampToGround: true,
    color: (await treeCanopyColor(url)) ?? new Color().setStyle("#3f6b3a"),
  },
});
// 木は専用のレイヤーで。
view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["forest"],
  trees: { url },
});
```

塗りは別のレイヤーにする必要があります。`maxZoom` を超えてタイルを読み込むのは、マテリアルが `trees` だけのレイヤーです。

## 街路樹

街路樹はラインに沿った列として配置します。[`spacing`](../../../three/material/scatter-material/#spacing) と [`offsets`](../../../three/material/scatter-material/#offsets) を設定してください（[ラインに沿った配置](../../../three/material/scatter-material/#ラインに沿った配置)を参照）。

```typescript
view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["transportation"],
  trees: { url, spacing: 12, offsets: [-8, 8], density: 0 },
});
```

## 風

[`wind`](../../../three/material/scatter-material/#wind) は木の先端を揺らします（木の高さに対する割合）。木が動くのはフレームを描画している間だけなので、`animation: true` でビューを作成します：

```typescript
const view = new ThreeView({ container, animation: true });

view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["forest"],
  trees: { url, wind: 0.03 },
});
```

## 関連リソース

- [ScatterMaterial](../../../three/material/scatter-material/)
- [Vector Layer](../../../three/layer/vector-layer/)
- [treeCanopyColor()](../../../three/api/tree-canopy-color/)
- [モデルの LOD](../../../forest_tiles/levels-of-detail/)
- [MapLibre スタイル：fill レイヤーと line レイヤーにモデルを配置する](../../../maplibre_style/maplibre-style-plugin/#fill-レイヤーと-line-レイヤーにモデルを配置する)
