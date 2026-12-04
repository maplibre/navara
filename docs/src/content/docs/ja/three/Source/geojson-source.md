---
title: GeoJSON Source
description: geojson の Source（URL またはインライン）
sidebar:
  order: 310
---

`geojson` Source は、URL から取得するか、インラインで指定した GeoJSON からベクターデータを提供します。[`vector`](../../../three/layer/vector-layer/) レイヤーで描画します。

## プロパティ

| プロパティ | 型                                          | デフォルト    | 説明                                                                 |
| -------- | --------------------------------------------- | ---------- | -------------------------------------------------------------------------- |
| `type`   | `"geojson"`                                   | （必須） | Source のタイプ。                                                          |
| `url`    | `string`                                      | —          | GeoJSON を取得する URL。`data` とは排他的で、両方指定した場合はこちらが優先されます。 |
| `data`   | `FeatureCollection \| Feature \| Geometry`    | —          | インラインの GeoJSON データ。`url` が指定されていない場合に使用されます。 |
| `crs`    | `string`                                      | —          | データの座標参照系。                                                       |
| `tiled`  | `boolean`                                     | `false`    | 大規模データセット向けにタイル化された空間インデックス（GeoJSON-VT）を構築します。 |
| `lineMetrics` :since[0.3.2] | `boolean`                      | `false`    | ラインの各点がライン全体のどこにあるかを測ります。ポリラインの [`gradient`](../../../three/material/polyline-material/#gradient) に必要です。指定しない場合、ラインは gradient ではなく `color` で描画されます。すべてのラインの処理とメモリが増えるため、gradient を持つレイヤーがない Source では指定しないでください。 |
| `maxZoom` :since[0.3.2] | `number`                      | `18`       | タイルとして描画するライン・ポリゴン（`clampToGround` または `tiled` を指定した `polygon` / `polyline`）をタイルに分割する最大のズームレベルです。MapLibre の `maxzoom` に当たります。これより近づくと、このレベルのタイルが描画されます。このレベル以降ではデータのすべての頂点が描画されるため、この値で変わるのは構築するタイルの数と大きさで、描画される形状の細かさではありません。小数は切り捨てられ、`0` から `24` の範囲外の値は範囲内に収められます。Source はレイヤーを構築するときにこの値を読み取ります。[`update()`](../../../three/source/about/#update) で値を変えると、レイヤーが読み込み直されます。 |

## 使用例

```typescript
import ThreeView from "@navaramap/three";

// URL から
const roads = view.addSource({
  type: "geojson",
  url: "https://example.com/roads.geojson",
});
view.addLayer({ type: "vector", source: roads, polyline: { color: 0xffffff } });

// インライン
const pins = view.addSource({
  type: "geojson",
  data: {
    type: "FeatureCollection",
    features: [
      { type: "Feature", geometry: { type: "Point", coordinates: [139.767, 35.681] }, properties: {} },
    ],
  },
});
view.addLayer({ type: "vector", source: pins, point: { color: 0xff0000, size: 8 } });
```

### ラインに沿ったグラデーション :since[0.3.2]

ポリラインの [`gradient`](../../../three/material/polyline-material/#gradient) には、Source の `lineMetrics: true` が必要です。Source はレイヤーを構築するときにこの値を読み取ります。[`update()`](../../../three/source/about/#update) で値を変えると、レイヤーが読み込み直されます。

```typescript
import ThreeView, { Color } from "@navaramap/three";

const route = view.addSource({
  type: "geojson",
  url: "https://example.com/route.geojson",
  lineMetrics: true,
});
view.addLayer({
  type: "vector",
  source: route,
  polyline: {
    width: 6,
    gradient: [
      { progress: 0, color: new Color().setStyle("#2979ff") },
      { progress: 1, color: new Color().setStyle("#d50000") },
    ],
  },
});
```

## 関連リソース

- [About Source](../../../three/source/about/)
- [Vector Layer](../../../three/layer/vector-layer/): `point`, `polyline`, `polygon`, `text`, `billboard`
