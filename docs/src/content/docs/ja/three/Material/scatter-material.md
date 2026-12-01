---
title: ScatterMaterial
description: navara_three の Scatter マテリアル
sidebar:
  order: 605
since: 0.3.2
---

`ScatterMaterial` は、glTF モデルを `vector` レイヤー上にインスタンス描画します。ポリゴンの内側に散らし、ポイントにはそれぞれ 1 つのモデルを置きます。岩、茂み、街灯、ベンチなど、どのような小物も同じように扱えます。`vector-tile` ソースの [vector レイヤー](../../../three/layer/vector-layer/) の `scatter` キーで設定します。

森には `trees` キーを使います。同じフィールドを木向けのデフォルトで受け取ります（[TreesMaterial](../../../three/material/trees-material/) を参照）。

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
  sourceLayers: ["parks"],
  scatter: {
    url: "https://example.com/models/lamp-post.glb",
    density: 3,
  },
});
```

## インスタンスの配置

各インスタンスは固有の位置・向き・高さを持ち、どのタイル、どのズームレベル、何度再読み込みしても変わりません。インスタンスは地形に沿って立ち、クリックするとそのインスタンスが属するポリゴンまたはポイントのフィーチャーがピックされます。ラインにはインスタンスを描画しません。

1 つのタイルが描画するインスタンスは最大 [`maxPerTile`](#maxpertile) 個で、より細かいタイルのインスタンスを均等に間引いたものです。そのためズームインするとインスタンスが増えるだけです。マテリアルが `scatter`（または `trees`）だけのレイヤーで、URL を持つ `vector-tile` ソースの場合は、すべてのインスタンスを描画するまで（1 ヘクタールあたり 300 個ではズーム 17）ソースの `maxZoom` を超えて細かいタイルを読み込みます。`scatter` を他のマテリアルと組み合わせたレイヤーや PMTiles ソースでは `maxZoom` で止まります。

インスタンスは距離に応じて間引かれます。同じレベルのインスタンス同士が画面上で 8 ピクセルより近づくと、そのインスタンスはディザで消えていきます。[`impostor`](#impostor) がない場合は、画面上の高さが 2 ピクセル未満のインスタンスも消えていき、画面外にあるときはその影も消えます。

ポリゴンには専用のフィルターがありません。一部のポリゴンにだけインスタンスを配置するには、それだけを含むソースレイヤーを使うか、[`modelProperty`](#modelproperty) で各モデルを配置するプロパティの値を列挙するか、[FeatureEvaluator](../../../three/api/feature-evaluator/) の `show` でそれ以外を非表示にします。どのモデルにも値が一致しないポリゴンは、インスタンスを配置する前に除外されます。`show` で非表示にしたポリゴンのインスタンスは構築されます。

## 詳細度のレベルとインポスター

モデルファイルは `MSFT_lod` として詳細度のレベルを持てます（最も細かいものが先頭）。`T` 個の三角形のレベルは、画面上で `√(T / 0.25)` ピクセル以上の高さのインスタンスにだけ描画されるため、詳細なレベルは小さなインスタンスの負荷になりません。[`navara-forest-tiles lods`](../../../forest_tiles/levels-of-detail/) コマンドは、詳細なモデルからそのようなファイルを書き出します。

[`impostor`](#impostor) を有効にすると、高さ 64 ピクセル未満のインスタンス（最も粗いレベルの切り替え高さの方が大きい場合はそれ未満のインスタンス）はインポスターとして描画されます。カメラの方向に最も近い方向から見たモデルの平面画像で、モデルの法線でライティングされます。画像はモデルの読み込み時に最も細かいレベルから作られ、モデルごとに 1024 × 1024 ピクセルのテクスチャ 2 枚です。各パーツのベースカラー、カラーテクスチャ、頂点カラー、アルファテストを使うため、それ以外のマテリアル機能で見た目が決まるモデルは、インポスターでは見た目が異なります。隣り合うレベルとインポスターは、切り替え高さの 1.5 倍の範囲でディザにより入れ替わります。

詳細度のレベルを持たない詳細なモデルは、画面上のすべてのインスタンスについて全三角形を描画します。そのようなモデルのインスタンスが多く見える場合は `impostor` を有効にしてください。5,000 三角形のモデルを 1 ヘクタールあたり 3 個、市街地の視点で配置した例では、インポスターなしで 1,600 万三角形、インポスターありで 40 万三角形を描画しました。

影は最も粗いレベルとインポスターだけから落ちます。

## Properties

### castShadow

**Type:** `boolean | undefined`

**Description:** インスタンスが影を落とすかどうか。影は最も粗い詳細度のレベルとインポスターから落ちます。`shadow: true` で作成したビューと、影を落とすライトが必要です。

**Default:** `false`

**Example:**

```typescript
{
  scatter: {
    url,
    castShadow: true
  }
}
```

### clampToGround

**Type:** `boolean | undefined`

**Description:** インスタンスを地形の上に立てるかどうか。`false` の場合は楕円体の上に立ちます。

**Default:** `true`

**Example:**

```typescript
{
  scatter: {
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
  scatter: {
    url,
    color: new Color().setStyle("#c8d8a0")
  }
}
```

### density

**Type:** `number | undefined`

**Description:** ポリゴン内の 1 ヘクタールあたりのインスタンス数。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

**Default:** `300`

**Example:**

```typescript
{
  scatter: {
    url,
    density: 5
  }
}
```

### height

**Type:** `number | undefined`

**Description:** 地面から各インスタンスの原点までの高さ（メートル）。

**Default:** `0`

**Example:**

```typescript
{
  scatter: {
    url,
    height: 2
  }
}
```

### impostor

**Type:** `boolean | undefined`

**Description:** 小さなインスタンスを、モデルの三角形ではなくモデルの画像として描画します（[詳細度のレベルとインポスター](#詳細度のレベルとインポスター)を参照）。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

**Default:** `false`（`trees` では `true`）

**Example:**

```typescript
{
  scatter: {
    url,
    impostor: true
  }
}
```

### lit

**Type:** `boolean | undefined`

**Description:** インスタンスの色出力にライティング計算を適用します。`false` の場合、インスタンスはアルベドのまま描画されます。未設定の場合はシーンのデフォルト [`view.lit`](../../../three/api/threeview-properties/#lit) に従います。

**Default:** `undefined`（`view.lit` に従う）

**Example:**

```typescript
{
  scatter: {
    url,
    lit: false
  }
}
```

### maxPerTile

**Type:** `number | undefined`

**Description:** 1 つのタイルが描画するインスタンスの最大数。カメラから遠いタイルは、より細かいタイルのインスタンスを均等に間引いて描画します。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

**Default:** `4096`

**Example:**

```typescript
{
  scatter: {
    url,
    maxPerTile: 2048
  }
}
```

### modelProperty

**Type:** `string | undefined`

**Description:** [`models`](#models) の中から選ぶためのフィーチャーのプロパティ。モデルは値が自分の `values` にあるフィーチャーに配置され、`values` のないモデルはすべてのフィーチャーに配置されます。どのモデルにも値が一致しないフィーチャーにはインスタンスが配置されません。数値は最短の 10 進表記（`3`、`2.5`）、真偽値は `true` または `false` として照合します。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

**Default:** `undefined`（重みだけでモデルを選ぶ）

**Example:**

```typescript
{
  scatter: {
    modelProperty: "subclass",
    models: [
      { url: "https://example.com/models/bench.glb", values: ["park"] },
      { url: "https://example.com/models/rock.glb", values: ["scrub", "heath"] }
    ]
  }
}
```

### models

**Type:** `ScatterModel[] | undefined`

**Description:** 複数のモデルを混ぜて配置するためのモデルで、[`url`](#url) の代わりに使われます。各インスタンスは、インスタンスごとに固定の乱数で重みの比率に従って選ばれた 1 つのモデルを描画します。そのため 1 つのポリゴンにモデルが混ざり、インスタンスのモデルはどのタイルでも再読み込みしても変わりません。[`modelProperty`](#modelproperty) を使うと、モデルはその値を一覧に持つフィーチャーにだけ配置されます。読み込みに失敗したモデルのインスタンスは描画されません。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

| Field           | Type                    | Description                                                                                                     |
| --------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| `url`           | `string`                | モデルの URL（[`url`](#url) と同じ）。                                                                           |
| `weight`        | `number \| undefined`   | 他のモデルの重みに対するインスタンスの割合。デフォルト `1`。                                                    |
| `values`        | `string[] \| undefined` | モデルを配置するフィーチャーの [`modelProperty`](#modelproperty) の値。省略時はすべてのフィーチャー。            |
| `size`          | `number \| undefined`   | このモデルの高さ（メートル）。[`size`](#size) の代わりに使われます。                                            |
| `sizeVariation` | `number \| undefined`   | このモデルの高さのばらつき。[`sizeVariation`](#sizevariation) の代わりに使われます。                            |

**Default:** `undefined`

**Example:**

```typescript
{
  scatter: {
    models: [
      { url: "https://example.com/models/rock-a.glb", weight: 3 },
      { url: "https://example.com/models/rock-b.glb", weight: 1, size: 2 }
    ]
  }
}
```

### receiveShadow

**Type:** `boolean | undefined`

**Description:** インスタンスが影を受けるかどうか。`shadow: true` で作成したビューと、影を落とすライトが必要です。

**Default:** `false`

**Example:**

```typescript
{
  scatter: {
    url,
    receiveShadow: true
  }
}
```

### show

**Type:** `boolean | undefined`

**Description:** インスタンスを描画するかどうか。

**Default:** `true`

**Example:**

```typescript
{
  scatter: {
    url,
    show: false
  }
}
```

### size

**Type:** `number | undefined`

**Description:** インスタンスの高さ（メートル）。モデルはこの高さに拡大縮小されます。未設定の場合、モデルは元の高さのままです。`undefined` または `null` で更新すると未設定に戻ります。

**Default:** `undefined`（モデルの元の高さ。`trees` では `12`）

**Example:**

```typescript
{
  scatter: {
    url,
    size: 4
  }
}
```

### sizeVariation

**Type:** `number | undefined`

**Description:** [`size`](#size) を中心とした高さのばらつき（割合）。各インスタンスの高さは `size × (1 ± sizeVariation)` です。

**Default:** `0`（`trees` では `0.3`）

**Example:**

```typescript
{
  scatter: {
    url,
    sizeVariation: 0.1
  }
}
```

### url

**Type:** `string | undefined`

**Description:** モデルの URL。glTF または GLB ファイルで、Y 軸が上、単位はメートル、原点は地面に接する点です。[`models`](#models) を設定しない場合は必須です。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

**Default:** `undefined`

**Example:**

```typescript
{
  scatter: {
    url: "https://example.com/models/lamp-post.glb"
  }
}
```

### wind

**Type:** `number | undefined`

**Description:** 風でモデルの先端が揺れる幅（モデルの高さに対する割合）。風は東に向かって吹きます。モデルは高い部分ほど大きく曲がり、その傾きを中心に揺れます。高さ 96 ピクセル以上で完全に揺れ、64 ピクセル未満では静止します。ビューは変化があるときだけ描画するため、モデルが動くのはフレームを描画している間だけです（`new ThreeView({ animation: true })` のとき、またはカメラが動いている間）。

**Default:** `0`

**Example:**

```typescript
{
  scatter: {
    url,
    wind: 0.03
  }
}
```

## 関連リソース

- [Vector Layer](../../../three/layer/vector-layer/)
- [TreesMaterial](../../../three/material/trees-material/)
- [モデルの LOD](../../../forest_tiles/levels-of-detail/)
- [MapLibre スタイル：fill レイヤーにモデルを配置する](../../../maplibre_style/maplibre-style-plugin/#fill-レイヤーにモデルを配置する)
