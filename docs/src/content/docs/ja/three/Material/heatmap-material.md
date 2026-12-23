---
title: HeatmapMaterial
description: navara_three のポイント密度ヒートマップ マテリアル
since: 0.3.2
sidebar:
  order: 595
---

`HeatmapMaterial` は、MapLibre の `heatmap` レイヤーと同様に、[`vector`](../../../three/layer/vector-layer/) レイヤーのポイントを密度のヒートマップとして描画します。各ポイントはレイヤーの密度にガウスカーネルを加算し、その密度をカラーランプで色付けします。`heatmap` キーで設定します。

DEM の標高をヒートマップで表示する場合は、代わりに [ElevationHeatmapMaterial](../../../three/material/elevation-heatmap-material/) を使います。

## ユースケース

- 事象（事故、目撃、センサーの値など）が集中している場所を示す
- マーカーでは互いに重なって見えなくなる多数のポイントをまとめて表す

## プロパティ

### radius

**型:** `number | undefined`

**デフォルト:** `30`

**説明:** 各ポイントの影響半径（スクリーンピクセル）。MapLibre の `heatmap-radius` に相当し、カーネルはポイントからこの距離でピークの約 1% まで減衰するため、1 点の塊の幅はおよそこの 2 倍になります。MapLibre と同じく、カーネルは地表に置かれ、すべて画面中心の地表の地上解像度で大きさが決まります。真上から見るとこの半径になり、傾けた視点では遠くのカーネルが小さく、近くのカーネルが大きくなります（最大でこの半径の 2 倍）。この地表は画面中心に描画されている地形ですが、カメラの地面からの高さを sin 15° で割った距離より遠くには取らないため、地平線に近い視点でも画面中心までの距離に合わせてカーネルが大きくなりすぎることはありません。ドラッグでカメラが動いている間は大きさが保たれます。チルトでは視線が地平線から 15° 以内に入るまで保たれ、そこからはカメラが下がるにつれて小さくなります。ピンチやホイールでのズーム中はズームに合わせて変わり、カメラが止まると測り直されます。

### weight

**型:** `number | undefined`

**デフォルト:** `1`

**説明:** 1 つのポイントが密度に加える量。`heatmap-weight` に相当します。weight が `0` のポイントは何も加えません。

### intensity

**型:** `number | undefined`

**デフォルト:** `1`

**説明:** すべてのカーネルに掛ける係数。`heatmap-intensity` に相当します。大きくすると、少ないポイントでランプの上端に届きます。

### opacity

**型:** `number | undefined`

**デフォルト:** `1`

**説明:** 色付けしたヒートマップの不透明度（`0` から `1`）。

### colorMap

**型:** `Float32Array | undefined`

**デフォルト:** MapLibre のデフォルトの `heatmap-color`。密度 0 で透明、その後ロイヤルブルー、シアン、ライム、黄色と続き、密度 1 で赤になります。

**説明:** 密度 0 から 1 にわたるカラーランプ。ストレートアルファの RGBA（1 エントリにつき 4 つの数値、各 `0` から `1`）を平坦化した配列で、エントリは等間隔に並びます。[`ColorMap.flatten()`](../../../three/api/colormap/) はこの形式で出力しますが、アルファはすべて 1 になります。密度が 1 を超える部分は最後のエントリの色になります。ポイントがない場所で地図が透けて見えるよう、最初のエントリのアルファは `0` にしてください。

### geometryTypes

**型:** `("point" | "line" | "polygon")[] | undefined`

**デフォルト:** `["point"]`

**説明:** 頂点をカーネルにする Source のジオメトリ。MapLibre と同様に、ポリゴンのリングのすべての位置がカーネルになります。閉じたリングは最初の位置を末尾で繰り返すため（ベクタータイルのリングは常に閉じています）、その頂点の重みは 2 倍になります。[geometryTypes による表現の派生](../../../three/layer/vector-layer/#geometrytypes-による表現の派生)を参照してください。

## フィーチャーごとの radius と weight

`radius` と `weight` は、[フィーチャー評価](../../../three/api/feature-evaluator/)で `radius` と `weight` を返すことでフィーチャーごとに設定できます。これらを返さないフィーチャーと、負の `radius` を返したフィーチャーには、マテリアルの値が使われます。

## 制限事項

- ヒートマップはレイヤーの順序に関係なく、半透明のもの以外のすべてのレイヤーの上に描画されます。
- 地形上では、各カーネルはポイントの地表の高さにある平らな円盤で、斜面には沿いません。
- 地形に隠れたポイントは密度に何も加えません。

## 使用例

```typescript
import ThreeView from "@navaramap/three";

const view = new ThreeView({ container: document.getElementById("map") });
await view.init();

const points = view.addSource({
  type: "geojson",
  data: "https://example.com/sightings.geojson",
});
view.addLayer({
  type: "vector",
  source: points,
  heatmap: {
    radius: 40,
    intensity: 2,
    opacity: 0.85,
  },
});
```

## 関連リソース

- [Vector Layer](../../../three/layer/vector-layer/): このマテリアルの使い方
- [ElevationHeatmapMaterial](../../../three/material/elevation-heatmap-material/): DEM を標高で色付けする
- [MapLibre Style のサポート状況](../../../maplibre_style/supported-features/): MapLibre スタイルの `heatmap` レイヤーとこのマテリアルの対応
