---
title: PolylineMaterial
description: Polyline material for navara_three
sidebar:
  order: 550
---

`PolylineMaterial`は、ポリラインジオメトリレンダリング用のマテリアルを表します。

## Properties

### blur :since[0.3.2]

**Type:** `number | undefined`

**Description:** ラインの縁をぼかします。縁に向かって `blur` ピクセルかけて不透明度が下がります。太くぼかしたラインの上に細いラインを重ねると、光っているように見せられます。`0` で縁がくっきりします。

**Default:** `0`

**Example:**

```typescript
{
  polyline: {
    width: 12,
    blur: 4
  }
}
```

### cap

**Type:** `"butt" | "round" | "square" | undefined`

**Description:** 線の両端と、[`dashArray`](#dasharray) のパターンを構成する各ダッシュの端の形状を指定します。`"round"` は、線の両端とすべてのダッシュの両端の外側に、線幅の半分を半径とする半円を追加します。そのため各ダッシュは `dashArray` の値より線幅ひとつ分長くなり、長さ `0` のダッシュは点として描画されます。`"square"` は線の両端を線幅の半分だけ延ばし、ダッシュの端は直角のままにします。閉じたリングには端がありません。

**Default:** `"butt"`

**Example:**

```typescript
{
  polyline: {
    // 点線
    dashArray: [0, 2],
    cap: "round"
  }
}
```

### castShadow

**Type:** `boolean | undefined`

**Description:** ポリラインが影を投影するかどうかを指定します。

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    castShadow: true
  }
}
```

### clampToGround

**Type:** `boolean`

**Description:** 地面に沿わせるかどうかを指定します。

**Default:** Required

**Example:**

```typescript
{
  polyline: {
    clampToGround: true
  }
}
```

### color

**Type:** `Color`

**Description:** ポリラインの色を`Color`インスタンスで指定します。

**Default:** Required

**Example:**

```typescript
import { Color } from "@navaramap/three";

{
  polyline: {
    color: new Color().setHex(0x0066cc)
  }
}
```

### dashArray

**Type:** `number[] | undefined`

**Description:** 線を構成するダッシュと隙間の長さを、線幅の倍数で交互に指定します。パターンは線に沿って繰り返され、その周期は配列の値の合計です。これは MapLibre Style Spec の `line-dasharray` プロパティと同じ挙動です。そのため要素数が奇数の配列では、最後のダッシュが最初のダッシュにつながります。`[1, 2, 1]` は線幅 2 つ分の長さのダッシュを描画します。空の配列を指定すると実線になります。

カメラが動いても、パターンは線上の同じ位置にとどまります。ダッシュは、カメラからの距離に応じて、指定した長さの最大 2 倍まで長く描画されます。地面にクランプされていない線のパターンはいちばん長い隙間の中央から始まり、[`clampToGround`](#clamptoground) でクランプされた線のパターンは最初のダッシュから始まります。GeoJSON ソースのクランプされた線は、描画されるタイルをまたいで 1 つのパターンが続きます。一方、vector-tile ソースの線と、クランプされていない [`tiled`](#tiled) の線では、タイルの境界ごとにパターンが最初から始まります。ピッキングでは、隙間も線の一部として扱われます。

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    width: 4,
    // 12px のダッシュと 8px の隙間
    dashArray: [3, 2]
  }
}
```

### depthWrite

**Type:** `boolean | undefined`

**Description:** 深度バッファへの書き込みを有効にします。透明なマテリアルの場合は `false` に設定して、深度ソートの問題を防ぎます。

**Default:** `true`

**Example:**

```typescript
{
  polyline: {
    depthWrite: false
  }
}
```

### effectIds

**Type:** `string[] | undefined`

**Description:** 適用する Selective Effect の ID を指定します（例: "bloom", "outline"）。SelectiveBloomEffectDesc や SelectiveOutlineEffectDesc と連携して使用します。

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    effectIds: ["bloom", "outline"]
  }
}
```

### emissiveColor

**Type:** `Color | undefined`

**Description:** 発光色を`Color`インスタンスで指定します。

**Default:** `undefined`

**Example:**

```typescript
import { Color } from "@navaramap/three";

{
  polyline: {
    emissiveColor: new Color().setHex(0xff0000)
  }
}
```

### emissiveIntensity

**Type:** `number | undefined`

**Description:** 発光の強度を指定します。

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    emissiveIntensity: 0.5
  }
}
```

### geodesic :since[0.3.2]

**Type:** `boolean | undefined`

**Description:** GeoJSON ソースのうちタイル分割された描画パス（`clampToGround` または `tiled`）で描かれる辺を測地線に沿わせるかどうかを指定します。`true` の場合、経度が 180° より離れた連続する 2 頂点も、日付変更線をまたぐ近い側の経路で結ばれます。ただし、そうすると閉じなくなるリング（極を囲むリングなど）は指定されたとおりに扱われます。`false` の場合、辺は Web メルカトル上の直線になり、経度は指定されたとおりに扱われます。つまり MapLibre と同じく、経度 190° は 180° の東にあります。タイル分割されない描画パスの辺と、vector tile ソースの辺には影響しません。

このオプションはレイヤー全体に適用されます。タイル分割された `polygon` と `polyline` は 1 つのジオメトリを共有し、両方が `geodesic: false` を指定しない限り、そのジオメトリは測地線に沿います。値はレイヤーのタイルを最初に構築するときに読み取られるため、既存のレイヤーで変更しても効果はありません。

**Default:** `true`

**Example:**

```typescript
{
  polyline: {
    clampToGround: true,
    geodesic: false
  }
}
```

### geometryTypes

**Type:** `("line" | "polygon")[] | undefined`

**Description:** このマテリアルが消費するソースジオメトリのカテゴリーです。`"polygon"` を含めると、ポリゴンの境界リング（外周と穴）がリングの基準高度で閉じたポリラインとして描画されます。押し出しの側面エッジは含まれないため、押し出しポリゴンにはポリゴンマテリアルの [`outline`](../polygon-material/#outline) を使用してください。配列を指定するとデフォルトは置き換えられるため、ラインジオメトリも描画し続けたい場合は `"line"` を含めてください。このオプションはジオメトリ構築時に適用されます。レイヤー作成時に指定してください。`layer.update()` で変更しても読み込み済みのタイルには反映されず、変更後に読み込まれたタイルにのみ適用されます（すべてに反映するにはレイヤーを作り直してください）。

**Default:** `["line"]`

**Example:**

```typescript
{
  polyline: {
    geometryTypes: ["line", "polygon"]
  }
}
```

### gradient :since[0.3.2]

**Type:** `{ progress: number; color: Color; opacity?: number }[] | undefined`

**Description:** MapLibre Style Spec の `line-gradient` プロパティにならい、[`color`](#color) の代わりに各ラインを長さ方向に色付けします。各ストップは、ライン上の `progress`（最初の位置で `0`、最後の位置で `1`）における色と不透明度を指定します。2つのストップの間では色と不透明度が線形に変化し、最初のストップより前と最後のストップより後ではそのストップの値を保ちます。同じ progress に2つのストップを置くと、そこで色が切り替わります。ストップの不透明度はラインの不透明度に掛け合わされます。グラデーションはレイヤーのすべてのラインに共通で、フィーチャーごとの `color` も置き換えます。

progress は MapLibre が `line-progress` を測るのと同じく、ソースのライン全体の Web メルカトル上の長さで測ります。そのため、タイルごとに分割されたラインの各部分は1つのグラデーションとしてつながります。progress を測れるのは [`lineMetrics: true`](../../../three/source/geojson-source/) を指定した `geojson` ソースだけです。`lineMetrics` のない `geojson` ソースや `vector-tile` ソースのラインは `color` で描画され、警告がログに出ます。`lineMetrics` を指定したソースでは、[`geometryTypes`](#geometrytypes) で描画するポリゴンの輪郭には progress がなく、MapLibre と同じくグラデーションの progress `0` の色になります。それ以外のソースでは、輪郭もラインと同じく `color` で描画されます。[`PolylineMeshDesc` の `gradient`](../../../three_default_descs/mesh-desc/polyline-mesh-desc/#gradient) は progress をメートルで測ります。

MapLibre と同じく、グラデーションはタイルが持つラインの範囲にわたる256色のランプから描画されます。近接したストップは、長いラインの上でも位置を保てるよう最大4096色を使います。ストップは `progress` の昇順で、progress と不透明度は `0` から `1` の範囲である必要があり、そうでない場合 `addLayer()` と `update()` は例外を投げます。`[]` でグラデーションを解除します。

**Default:** `undefined`

**Example:**

```typescript
import { Color } from "@navaramap/three";

view.addLayer({
  type: "vector",
  source: view.addSource({
    type: "geojson",
    url: "https://example.com/route.geojson",
    // gradient は各点がライン上のどこにあるかを読み取ります
    lineMetrics: true,
  }),
  polyline: {
    width: 6,
    // 各ラインの始点で青、終点で赤
    gradient: [
      { progress: 0, color: new Color().setStyle("#2979ff") },
      { progress: 1, color: new Color().setStyle("#d50000") }
    ]
  }
});
```

### height

**Type:** `number | undefined`

**Description:** ポリラインの高さを指定します。単位はメートルです。

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    height: 1
  }
}
```

### lit

**Type:** `boolean | undefined`

**Description:** カラー出力にライティング計算を適用するかどうかを指定します。`false` の場合、ポリラインはアルベドのみで描画されます。lit パイプライン自体は動き続けるため、法線とシャドウ G-buffer は書き込まれたままです。未設定の場合はシーン既定値 [`view.lit`](../../../three/api/threeview-properties/#lit) に従い、明示的に指定するとその既定値をどちらの方向にも上書きします。

**Default:** `undefined`（`view.lit` に従う）

**Example:**

```typescript
{
  polyline: {
    lit: false // アルベドのみを出力（ディファードライティングパス向けなど）
  }
}
```

### maxWidth

**Type:** `number | undefined`

**Description:** ピクセル単位の最大線幅。ズームレベルに関係なくレンダリング幅を制限します。小さい値はフラグメントシェーダーのオーバードローを削減し、パフォーマンスが向上します。

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    maxWidth: 10
  }
}
```

### receiveShadow

**Type:** `boolean | undefined`

**Description:** ポリラインが影を受けるかどうかを指定します。

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    receiveShadow: true
  }
}
```

### show

**Type:** `boolean | undefined`

**Description:** ポリラインを表示するかどうかを指定します。

**Default:** `undefined`

**Example:**

```typescript
{
  polyline: {
    show: true
  }
}
```

### transparent

**Type:** `boolean | undefined`

**Description:** 透明度とアルファブレンディングを有効にします。これにより、ポリラインを不透明度付きでレンダリングできます。

**Default:** `false`

**Example:**

```typescript
{
  polyline: {
    transparent: true
  }
}
```

:::note
`transparent` を有効にすると、Selective Effect を使用する際に予期しない動作を引き起こす可能性があります。
:::

### tiled

**Type:** `boolean | undefined`

**Description:** データソースがMVTレイヤーでない場合でも、ポリラインをXYZベクトルタイルに分割してレンダリングします。大きなポリラインのパフォーマンスを向上させることができます。`clampToGround`を有効にすると、`tiled`は暗黙的に`true`に強制されます。

**Default:** `false`

**Example:**

```typescript
{
  polyline: {
    tiled: true
  }
}
```

### width

**Type:** `number`

**Description:** ポリラインの幅を指定します。単位はピクセルです。

[`clampToGround`](#clamptoground) で地表に貼り付けた線は、MapLibre の `line-width` と同じく、画面中央のズームレベルでの幅と [`blur`](#blur) のピクセル数で地表に描画されます。このズームレベルは、画面中央に描画されている地形（海面下の海底など）までの距離で測られ、地形より下にあるカメラでは、その上の地形までの距離で測られます。そのため傾けた視点では、遠い部分ほど細く描画されます。ドラッグや傾けでカメラが動いている間は、カメラが止まるまで、ズームレベルは動き始めたときの地形の高さまでの距離で測られるため、谷や斜面の上を見渡しても幅は変わりません。ホイールでのズームやコードからのカメラ移動では、そのつど地形までの距離で測られます。幅はズームレベルの 0.5 刻みで追従するため、ズームレベルが次の刻みに達するまでは最大で約 23% 太くまたは細く描画されます。地形の描画に使うテクスチャの 1 テクセルより細い部分では、線は 1 テクセルの幅で、細さに応じて薄く描画されます。

**Default:** Required

**Example:**

```typescript
{
  polyline: {
    width: 3
  }
}
```
