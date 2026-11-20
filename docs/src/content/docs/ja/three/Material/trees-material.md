---
title: TreesMaterial
description: Trees material for navara_three
sidebar:
  order: 610
since: 0.3.2
---

`TreesMaterial` は、glTF の木のモデルを `vector` レイヤー上にインスタンス描画します。ポリゴンの内側に散らして配置し、ポイントにはそれぞれ 1 本の木を置きます。`vector-tile` ソースの [vector レイヤー](../../../three/layer/vector-layer/) の `trees` キーで設定します。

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

## 木の配置

各木は固有の位置・向き・高さを持ち、どのタイル、どのズームレベル、何度再読み込みしても変わりません。木は地形に沿って立ち、クリックするとその木が属するポリゴンまたはポイントのフィーチャーがピックされます。

1 つのタイルが描画する木は最大 [`maxPerTile`](#maxpertile) 本で、より細かいタイルの木を均等に間引いたものです。そのためズームインすると木が増えるだけです。マテリアルが `trees` だけのレイヤーで、URL を持つ `vector-tile` ソースの場合は、すべての木を描画するまで（デフォルトではズーム 17）ソースの `maxZoom` を超えて細かいタイルを読み込みます。`trees` を他のマテリアルと組み合わせたレイヤーや PMTiles ソースでは `maxZoom` で止まります。

木は距離に応じて間引かれます。同じレベルの木同士が画面上で 8 ピクセルより近づくと、その木はディザで消えていきます。そのため遠くの森はほとんどがその下の地面になるので、木の下に森の塗りを描画してください（[森の塗り](#森の塗り)を参照）。

ポリゴンには専用のフィルターがありません。森のポリゴンだけを残すには、それだけを含むソースレイヤーを使うか、[FeatureEvaluator](../../../three/api/feature-evaluator/) の `show` でそれ以外を非表示にします。非表示にしたポリゴンの木も構築はされます。

## 詳細度のレベル

モデルファイルは `MSFT_lod` として詳細度のレベルを持てます（最も細かいものが先頭）。`T` 個の三角形のレベルは、画面上で `√(T / 0.25)` ピクセル以上の高さの木にだけ描画されるため、詳細なレベルは小さな木の負荷になりません。[`navara-forest-tiles lods`](../../../forest_tiles/levels-of-detail/) コマンドは、詳細なモデルからそのようなファイルを書き出します。

高さ 64 ピクセル未満の木（最も粗いレベルの切り替え高さの方が大きい場合はそれ未満の木）はインポスターとして描画されます。カメラの方向に最も近い方向から見たモデルの平面画像で、モデルの法線でライティングされます。画像はモデルの読み込み時に最も細かいレベルから作られ、モデルごとに 1024 × 1024 ピクセルのテクスチャ 2 枚です。各パーツのベースカラー、カラーテクスチャ、頂点カラー、アルファテストを使うため、それ以外のマテリアル機能で見た目が決まるモデルは、インポスターでは見た目が異なります。隣り合うレベルとインポスターは、切り替え高さの 1.5 倍の範囲でディザにより入れ替わります。

影は最も粗いレベルとインポスターだけから落ちます。浅い角度から見た森では、高さ 48 ピクセル未満の木が 1 ピクセルあたり約 6 層の樹冠になるまで間引かれます。それでも背後にあるものは隠れます。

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

## Properties

### castShadow

**Type:** `boolean | undefined`

**Description:** 木が影を落とすかどうか。影は最も粗い詳細度のレベルとインポスターから落ちます。`shadow: true` で作成したビューと、影を落とすライトが必要です。

**Default:** `false`

**Example:**

```typescript
{
  trees: {
    url,
    castShadow: true
  }
}
```

### clampToGround

**Type:** `boolean | undefined`

**Description:** 木を地形の上に立てるかどうか。`false` の場合は楕円体の上に立ちます。

**Default:** `true`

**Example:**

```typescript
{
  trees: {
    url,
    clampToGround: false
  }
}
```

### color

**Type:** `Color | undefined`

**Description:** モデルの色に乗算する色。

**Default:** 白

**Example:**

```typescript
{
  trees: {
    url,
    color: new Color().setStyle("#c8d8a0")
  }
}
```

### density

**Type:** `number | undefined`

**Description:** ポリゴン内の 1 ヘクタールあたりの木の本数。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

**Default:** `300`

**Example:**

```typescript
{
  trees: {
    url,
    density: 150
  }
}
```

### height

**Type:** `number | undefined`

**Description:** 地面から各木の根元までの高さ（メートル）。

**Default:** `0`

**Example:**

```typescript
{
  trees: {
    url,
    height: 2
  }
}
```

### lit

**Type:** `boolean | undefined`

**Description:** 木の色出力にライティング計算を適用します。`false` の場合、木はアルベドのまま描画されます。未設定の場合はシーンのデフォルト [`view.lit`](../../../three/api/threeview-properties/#lit) に従います。

**Default:** `undefined`（`view.lit` に従う）

**Example:**

```typescript
{
  trees: {
    url,
    lit: false
  }
}
```

### maxPerTile

**Type:** `number | undefined`

**Description:** 1 つのタイルが描画する木の最大数。カメラから遠いタイルは、より細かいタイルの木を均等に間引いて描画します。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

**Default:** `4096`

**Example:**

```typescript
{
  trees: {
    url,
    maxPerTile: 2048
  }
}
```

### models

**Type:** `TreeSpecies[] | undefined`

**Description:** 複数の樹種が混ざった森のモデルで、[`url`](#url) の代わりに使われます。各木は、木ごとに固定の乱数で重みの比率に従って選ばれた 1 つのモデルを描画します。そのため 1 つのポリゴンに樹種が混ざり、木のモデルはどのタイルでも再読み込みしても変わりません。[`speciesProperty`](#speciesproperty) を使うと、モデルはその値を一覧に持つフィーチャーにだけ生えます。読み込みに失敗したモデルの木は描画されません。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

| Field           | Type                    | Description                                                                                           |
| --------------- | ----------------------- | ----------------------------------------------------------------------------------------------------- |
| `url`           | `string`                | モデルの URL（[`url`](#url) と同じ）。                                                                 |
| `weight`        | `number \| undefined`   | 他のモデルの重みに対する木の割合。デフォルト `1`。                                                    |
| `values`        | `string[] \| undefined` | モデルが生えるフィーチャーの [`speciesProperty`](#speciesproperty) の値。省略時はすべてのフィーチャー。 |
| `size`          | `number \| undefined`   | このモデルの木の高さ（メートル）。[`size`](#size) の代わりに使われます。                              |
| `sizeVariation` | `number \| undefined`   | このモデルの高さのばらつき。[`sizeVariation`](#sizevariation) の代わりに使われます。                  |

**Default:** `undefined`

**Example:**

```typescript
{
  trees: {
    models: [
      { url: "https://example.com/models/oak.glb", weight: 3, size: 18 },
      { url: "https://example.com/models/birch.glb", weight: 1, size: 14 }
    ]
  }
}
```

### receiveShadow

**Type:** `boolean | undefined`

**Description:** 木が影を受けるかどうか。`shadow: true` で作成したビューと、影を落とすライトが必要です。

**Default:** `false`

**Example:**

```typescript
{
  trees: {
    url,
    receiveShadow: true
  }
}
```

### show

**Type:** `boolean | undefined`

**Description:** 木を描画するかどうか。

**Default:** `true`

**Example:**

```typescript
{
  trees: {
    url,
    show: false
  }
}
```

### size

**Type:** `number | undefined`

**Description:** 木の高さ（メートル）。モデルはこの高さに拡大縮小されます。

**Default:** `12`

**Example:**

```typescript
{
  trees: {
    url,
    size: 20
  }
}
```

### sizeVariation

**Type:** `number | undefined`

**Description:** [`size`](#size) を中心とした木の高さのばらつき（割合）。各木の高さは `size × (1 ± sizeVariation)` です。

**Default:** `0.3`

**Example:**

```typescript
{
  trees: {
    url,
    sizeVariation: 0.1
  }
}
```

### speciesProperty

**Type:** `string | undefined`

**Description:** [`models`](#models) の中から選ぶためのフィーチャーのプロパティ。モデルは値が自分の `values` にあるフィーチャーに生え、`values` のないモデルはすべてのフィーチャーに生えます。どのモデルにも一致しないフィーチャーの木は描画されません。数値は最短の 10 進表記（`3`、`2.5`）、真偽値は `true` または `false` として照合します。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

**Default:** `undefined`（重みだけでモデルを選ぶ）

**Example:**

```typescript
{
  trees: {
    speciesProperty: "leaf_type",
    models: [
      { url: "https://example.com/models/oak.glb", values: ["broadleaved", "mixed"] },
      { url: "https://example.com/models/fir.glb", values: ["needleleaved", "mixed"] }
    ]
  }
}
```

### url

**Type:** `string | undefined`

**Description:** 木のモデルの URL。glTF または GLB ファイルで、Y 軸が上、単位はメートル、原点は幹の根元です。[`models`](#models) を設定しない場合は必須です。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

**Default:** `undefined`

**Example:**

```typescript
{
  trees: {
    url: "https://example.com/models/oak.glb"
  }
}
```

### wind

**Type:** `number | undefined`

**Description:** 風で木の先端が揺れる幅（木の高さに対する割合）。風は東に向かって吹きます。木は高い部分ほど大きく曲がり、その傾きを中心に揺れます。高さ 96 ピクセル以上で完全に揺れ、64 ピクセル未満では静止します。ビューは変化があるときだけ描画するため、木が動くのはフレームを描画している間だけです（`new ThreeView({ animation: true })` のとき、またはカメラが動いている間）。

**Default:** `0`

**Example:**

```typescript
{
  trees: {
    url,
    wind: 0.03
  }
}
```

## 関連リソース

- [Vector Layer](../../../three/layer/vector-layer/)
- [treeCanopyColor()](../../../three/api/tree-canopy-color/)
- [木のモデルの LOD](../../../forest_tiles/levels-of-detail/)
- [MapLibre スタイル：fill レイヤーに木を配置する](../../../maplibre_style/maplibre-style-plugin/#fill-レイヤーに木を配置する)
