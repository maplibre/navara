---
title: ScatterMaterial
description: navara_three の Scatter マテリアル
sidebar:
  order: 605
since: 0.3.2
---

`ScatterMaterial` は、glTF モデルを `vector` レイヤー上にインスタンス描画します。ポリゴンの内側に散らして、ラインに沿って列状に配置し、ポイントにはそれぞれ 1 つのモデルを置きます。岩、茂み、街灯、ベンチ、駐車中の車など、どのような小物も同じように扱えます。`vector-tile` ソースの [vector レイヤー](../../../three/layer/vector-layer/) の `scatter` キーで設定します。

森には [TreesPlugin](../../../three_plugins/treesplugin/) が、木向けのデフォルトを持つ `scatter` レイヤーを追加します。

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

各インスタンスは固有の位置・向き・高さを持ち、どのタイル、どのズームレベル、何度再読み込みしても変わりません。インスタンスは地形に沿って立ち、クリックするとそのインスタンスが属するフィーチャーがピックされます。ラインには [`spacing`](#spacing) を設定したときだけインスタンスを描画します（[ラインに沿った配置](#ラインに沿った配置)を参照）。

1 つのタイルが描画するインスタンスは最大 [`maxPerTile`](#maxpertile) 個で、より細かいタイルのインスタンスを均等に間引いたものです。そのためズームインするとインスタンスが増えるだけです。マテリアルが `scatter` だけのレイヤーで、URL を持つ `vector-tile` ソースの場合は、すべてのインスタンスを描画するまで（1 ヘクタールあたり 300 個ではズーム 17）ソースの `maxZoom` を超えて細かいタイルを読み込みます。`scatter` を他のマテリアルと組み合わせたレイヤーや PMTiles ソースでは `maxZoom` で止まります。

インスタンスは距離に応じて間引かれます。同じレベルのインスタンス同士が画面上で 8 ピクセルより近づくと、そのインスタンスはディザで消えていきます（[`dither`](#dither) を `false` にすると一度に消えます）。[`impostor`](#impostor) がない場合は、画面上の高さが 2 ピクセル未満のインスタンスも消えていきます。画面外にあるインスタンスは、高さが 2 ピクセル以上で、その影がビュー内に落ちるほどビューに近い間（高さの 6 倍以内、地平線から 10° の高さにある太陽の影の長さ）だけ影を落とします。

ポリゴンには専用のフィルターがありません。一部のポリゴンにだけインスタンスを配置するには、それだけを含むソースレイヤーを使うか、[`modelProperty`](#modelproperty) で各モデルを配置するプロパティの値を列挙するか、[FeatureEvaluator](../../../three/api/feature-evaluator/) の `show` でそれ以外を非表示にします。どのモデルにも値が一致しないポリゴンは、インスタンスを配置する前に除外されます。`show` で非表示にしたポリゴンのインスタンスは構築されます。

## ラインに沿った配置

[`spacing`](#spacing) を設定すると、各ラインに `spacing` メートル間隔のインスタンスの列が、ラインから [`offsets`](#offsets) メートル離れた位置に並びます。ラインの進行方向の右側の列は正のオフセット、左側の列は負のオフセットです。次の例は、OpenMapTiles の `transportation` の道路の両側に 12 メートルごとに木を配置します：

```typescript
view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["transportation"],
  scatter: {
    modelProperty: "class",
    models: [{ url: "https://example.com/models/oak.glb", values: ["minor", "tertiary"] }],
    spacing: 12,
    offsets: [-8, 8],
    // transportation レイヤーにはポリゴン（広場、桟橋）も含まれるため、そこには配置しない。
    density: 0,
  },
});
```

```
  北 ↑
  ─┼────┼────┼────┼────┼─   地面に固定された格子線、
   │    │    │    │    │    間隔は `spacing` メートル
 ━━●━━━━●━━━━●━━━━●━━━━●━━  ライン：格子と交わる位置に 1 つずつ
   │    │    │    │    │
  縮小時: ●─────────●─────────●   2 つに 1 つ、次は 4 つに 1 つが残る…
```

インスタンスは、`spacing` メートル間隔の緯線と経線の格子とラインが交わる位置に立ちます。東西より南北に近い向きのラインは緯線と交わる位置を、それ以外のラインは経線と交わる位置を使います。そのため、タイルがラインをどう分割してもインスタンスの位置は変わりません。粗いタイルは子タイルのインスタンスを 2 つに 1 つ、さらに 4 つに 1 つと残すので、ズームインするとインスタンスが増えるだけです。まっすぐなラインでは、ラインが緯線または経線に沿う場合はインスタンスの間隔が `spacing` になり、斜めの場合は最大でその 1.4 倍になります。ラインが一方の向きからもう一方の向きへ曲がる箇所では、`spacing` の半分より近い 2 つのインスタンスのうち 1 つだけを残します。

ラインに沿った配置では、[`heading`](#heading) はラインの進行方向から測ります。ラインの左側の列は半回転させるため、モデルは両側で同じようにラインに対して向きます。たとえば `heading: 0` では、対面通行の道路の両側に停めた車が、それぞれの車線の進行方向を向きます。

## 詳細度のレベルとインポスター

モデルファイルは `MSFT_lod` として詳細度のレベルを持てます（最も細かいものが先頭）。最も粗いレベルより細かい `T` 個の三角形のレベルは、画面上で `√(T / 0.25)` ピクセル以上（[`quality`](#quality) が既定値のとき）の高さのインスタンスにだけ描画されるため、詳細なレベルは小さなインスタンスの負荷になりません。[`navara-scatter-tiles lods`](../../../scatter_tiles/levels-of-detail/) コマンドは、詳細なモデルからそのようなファイルを書き出します。

[`impostor`](#impostor) を有効にすると、高さ 64 ピクセル未満（[`quality`](#quality) が既定値のとき）のインスタンスはインポスターとして描画され、それ以上のインスタンスは三角形数にかかわらずモデルの最も粗いレベルで描画されます。カメラの方向に最も近い方向から見たモデルの平面画像で、モデルの法線でライティングされます。画像はモデルの読み込み時に最も細かいレベルから作られ、モデルごとに 1024 × 1024 ピクセルのテクスチャ 2 枚です。各パーツのベースカラー、カラーテクスチャ、頂点カラー、アルファテストと、表面全体で平均したパーツの粗さ（roughness）と金属度（metalness）を使うため、それ以外のマテリアル機能で見た目が決まるモデルは、インポスターでは見た目が異なります。隣り合うレベルとインポスターは、切り替え高さの 1.5 倍の範囲でディザにより入れ替わります。[`dither`](#dither) を `false` にすると、その範囲の中間で一度に切り替わります。

詳細度のレベルを持たない詳細なモデルは、画面上のすべてのインスタンスについて全三角形を描画します。そのようなモデルのインスタンスが多く見える場合は `impostor` を有効にしてください。5,000 三角形のモデルを 1 ヘクタールあたり 3 個、市街地の視点で配置した例では、インポスターなしで 1,600 万三角形、インポスターありで 40 万三角形を描画しました。

影は最も粗いレベルとインポスターだけから落ちます。

[`quality`](#quality) は、この詳細さを速度と引き換えにします。低いレベルほど、各詳細度のレベルをより高いインスタンスにだけ描画し、インポスターをより高いところまで使います。

| `quality`           | `T` 個の三角形のレベルを描く高さ | インポスターを使う高さ | 犠牲にするもの                                                      |
| ------------------- | -------------------------------- | ---------------------- | ------------------------------------------------------------------- |
| `"ultra"`（既定値） | `√(T / 0.25)` ピクセル以上       | 64 ピクセル未満        | なし                                                                |
| `"high"`            | `√(T / 0.0625)` ピクセル以上     | 64 ピクセル未満        | 形：中距離のモデルが粗いレベルになる                                |
| `"medium"`          | `√(T / 0.0625)` ピクセル以上     | 96 ピクセル未満        | 形と解像度：96 ピクセルまでのインポスターがぼやける                 |
| `"low"`             | `√(T / 0.03125)` ピクセル以上    | 128 ピクセル未満       | 両方をさらに：より近くで粗いレベル、128 ピクセルまでぼやけたインポスター |

各レベルは、どの `quality` でも 1 つ粗いレベルの 1.6 倍以上の高さから描画されます。詳細度のレベルを持たないモデルでは、`quality` の効果はインポスターだけです。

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

**Description:** ポリゴン内の 1 ヘクタールあたりのインスタンス数。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。 新しい値でレイヤーのタイルの細かさが変わる場合は、レイヤーのすべてのタイルを読み込み直します。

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

### dither

**Type:** `boolean | undefined`

**Description:** インスタンスをディザパターンでフェードさせるかどうか。距離に応じて間引かれるときと、詳細度のレベルやインポスターが切り替わるときに使われます。`false` にすると、本来フェードする範囲の中間で一度に切り替わります。インスタンスは急に現れたり消えたりしますが、半分だけ描画された状態にはなりません。すぐに適用されます。

**Default:** `true`

**Example:**

```typescript
{
  scatter: {
    url,
    dither: false
  }
}
```

### geometryTypes

**Type:** `("point" | "line" | "polygon")[] | undefined`

**Description:** インスタンスを配置するソースのジオメトリ。`"point"` はポイントフィーチャーごとに 1 つ、`"line"` はラインに沿って列状に（[`spacing`](#spacing) が必要）、`"polygon"` はポリゴンの内側に（[`density`](#density) に従って）インスタンスを配置します。含めない種類のジオメトリには何も配置しません。たとえばソースレイヤーにポイントとラインが混在する場合に使います。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。 新しい値でレイヤーのタイルの細かさが変わる場合は、レイヤーのすべてのタイルを読み込み直します。

**Default:** `["point", "line", "polygon"]`

**Example:**

```typescript
{
  scatter: {
    url,
    geometryTypes: ["line"],
    spacing: 25
  }
}
```

### heading

**Type:** `number | undefined`

**Description:** すべてのインスタンスの向き（度、時計回り）。ポリゴン内とポイントでは北から、ラインに沿った配置ではラインの進行方向から測ります（[ラインに沿った配置](#ラインに沿った配置)を参照）。glTF モデルは +Z 方向を向いているため、`heading: 0` ではモデルの +Z 軸が北（ラインに沿った配置ではラインの進行方向）を向きます。未設定の場合、各インスタンスに固定のランダムな向きが付きます。`undefined` または `null` で更新すると未設定に戻ります。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

**Default:** `undefined`（インスタンスごとにランダムな向き）

**Example:**

```typescript
{
  scatter: {
    url,
    spacing: 25,
    offsets: [5],
    heading: 90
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

**Default:** `false`（[TreesPlugin](../../../three_plugins/treesplugin/) では `true`）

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

**Description:** 1 つのタイルが描画するインスタンスの最大数。カメラから遠いタイルは、より細かいタイルのインスタンスを均等に間引いて描画します。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。 新しい値でレイヤーのタイルの細かさが変わる場合は、レイヤーのすべてのタイルを読み込み直します。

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

**Type:** `string | string[] | undefined`

**Description:** [`models`](#models) の中から選ぶためのフィーチャーのプロパティ。キー、またはネストしたオブジェクトへのキーのパスです。モデルは値が自分の `values` にあるフィーチャーに配置され、`values` のないモデルはすべてのフィーチャーに配置されます。どのモデルにも値が一致しないフィーチャーにはインスタンスが配置されません。数値は最短の 10 進表記（`3`、`2.5`）、真偽値は `true` または `false` として照合します。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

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

別のプロパティの中にあるプロパティを読むには、キーのパスを指定します。ベクタータイルにはネストしたオブジェクトがないため、tippecanoe などのツールはそれを JSON テキストとして保存します。パスはそのテキストの中も読みます。文字列、数値、真偽値に届かないパスは、どのモデルにも一致しません。

```typescript
// { "attrs": { "species": "oak" } }、または "attrs" がその JSON テキストであるフィーチャー。
{
  scatter: {
    modelProperty: ["attrs", "species"],
    models: [{ url: "https://example.com/models/oak.glb", values: ["oak"] }]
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

### offsets

**Type:** `number[] | undefined`

**Description:** ラインに沿ったインスタンスの列。それぞれラインから指定したメートル数だけ離れ、正の値はラインの進行方向の右側、負の値は左側です。どの列も、ライン上の各位置に 1 つずつインスタンスを持ちます。[`spacing`](#spacing) と組み合わせて使います。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。

**Default:** `[0]`（ライン上に 1 列）

**Example:**

```typescript
{
  scatter: {
    url,
    spacing: 10,
    offsets: [-6, 6]
  }
}
```

### quality

**Type:** `"low" | "medium" | "high" | "ultra" | undefined`

**Description:** モデルが速度と引き換えに犠牲にする詳細さ。低いレベルほど、画面上でより高いインスタンスでも粗い詳細度のレベルやインポスターに切り替えるため、描画する三角形が減ります（[詳細度のレベルとインポスター](#詳細度のレベルとインポスター)の表を参照）。すぐに適用されます。

**Default:** `"ultra"`

**Example:**

```typescript
{
  scatter: {
    url,
    quality: "medium"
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

**Default:** `undefined`（モデルの元の高さ。[TreesPlugin](../../../three_plugins/treesplugin/) では `12`）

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

**Default:** `0`（[TreesPlugin](../../../three_plugins/treesplugin/) では `0.3`）

**Example:**

```typescript
{
  scatter: {
    url,
    sizeVariation: 0.1
  }
}
```

### spacing

**Type:** `number | undefined`

**Description:** ラインに沿って隣り合うインスタンスの間隔（メートル）。[ラインに沿った配置](#ラインに沿った配置)を参照してください。未設定の場合、ラインにはインスタンスを描画しません。`undefined` または `null` で更新すると未設定に戻ります。[`layer.update()`](../../../three/layer/about/#更新と削除) の後に読み込まれるタイルに適用されます。 新しい値でレイヤーのタイルの細かさが変わる場合は、レイヤーのすべてのタイルを読み込み直します。

**Default:** `undefined`

**Example:**

```typescript
{
  scatter: {
    url,
    spacing: 25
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

**Description:** 風でモデルの先端が揺れる幅（モデルの高さに対する割合）。風は東に向かって吹きます。モデルは高い部分ほど大きく曲がり、その傾きを中心に揺れます。インポスターを使う高さの 1.5 倍以上で完全に揺れ、それ未満の高さでは静止します（[`quality`](#quality) が既定値のとき、96 ピクセル以上と 64 ピクセル未満）。ビューは変化があるときだけ描画するため、モデルが動くのはフレームを描画している間だけです（`new ThreeView({ animation: true })` のとき、またはカメラが動いている間）。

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
- [TreesPlugin](../../../three_plugins/treesplugin/)
- [モデルの LOD](../../../scatter_tiles/levels-of-detail/)
