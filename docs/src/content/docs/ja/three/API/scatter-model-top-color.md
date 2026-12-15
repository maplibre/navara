---
title: Scatter Model Top Color
description: scatter のモデルを上から見た色の API リファレンス
sidebar:
  order: 1025
since: 0.3.2
---

`scatterModelTopColor()` は、[scatter](../../../three/material/scatter-material/) のモデルを上から見た色を返します。scatter が覆うポリゴンを、モデルの下に地表へ貼り付けた塗りとして描画するために使います。タイルが描画するインスタンスが少ない遠くでは、この塗りがモデルの代わりになります。[TreesPlugin](../../../three_plugins/treesplugin/#樹冠の塗り) は森の樹冠の塗りにこの関数を使います。

## 基本的な使い方

```typescript
import ThreeView, { Color, scatterModelTopColor } from "@navaramap/three";

const view = new ThreeView({ container });
await view.init();

const tiles = view.addSource({
  type: "vector-tile",
  url: "https://example.com/tiles/{z}/{x}/{y}.mvt",
  maxZoom: 14,
});
const url = "https://example.com/models/oak.glb";

view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["forest"],
  polygon: {
    clampToGround: true,
    color: (await scatterModelTopColor(url)) ?? new Color().setStyle("#3f6b3a"),
  },
});
```

## 関数

### scatterModelTopColor()

```typescript
scatterModelTopColor(url: string): Promise<Color | undefined>
```

**説明：** `url` のモデルを読み込み（scatter レイヤーが読み込むのと同じモデルで、取得は 1 回だけです）、最も細かい詳細度のレベルで上を向いた面の平均ベースカラーを返します。各面は上から見える面積で重み付けされ、傾きに応じて暗くなるため、モデルの側面や下面は数に入りません。カラーテクスチャと頂点カラーも平均に含まれます。

この色はモデルの色相に合わせたもので、ライティング後の明るさではありません。横から見た樹冠は、ほとんどのライトの下で平らな地面より暗く描画されます。ある計測したシーンでは、ライティングされた木に合う塗りは、リニア空間でこの色の約 0.45 倍でした。

#### パラメータ

| パラメータ | 型       | 説明                                           |
| ---------- | -------- | ---------------------------------------------- |
| `url`      | `string` | モデルの URL（`ScatterMaterial.url` と同じ）。 |

#### 戻り値

`Promise<Color | undefined>`：色。モデルを読み込めない場合や、上から見える面がない場合は `undefined`。

## 関連リソース

- [ScatterMaterial](../../../three/material/scatter-material/)
- [TreesPlugin](../../../three_plugins/treesplugin/)
- [Color](../../../three/api/color/)
