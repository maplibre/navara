---
title: Tree Canopy Color
description: 木のモデルを上から見た色の API リファレンス
sidebar:
  order: 1025
since: 0.3.2
---

`treeCanopyColor()` は、木のモデルを上から見た色を返します。森のポリゴンを木の下に地表へ貼り付けた塗りで描画するために使います（[TreesMaterial：森の塗り](../../../three/material/trees-material/#森の塗り)を参照）。遠くのタイルは描画する木が少ないため、そこでは塗りが森を表します。

## 基本的な使い方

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

view.addLayer({
  type: "vector",
  source: tiles,
  sourceLayers: ["forest"],
  polygon: {
    clampToGround: true,
    color: (await treeCanopyColor(url)) ?? new Color().setStyle("#3f6b3a"),
  },
});
```

## 関数

### treeCanopyColor()

```typescript
treeCanopyColor(url: string): Promise<Color | undefined>
```

**Description:** `url` のモデルを読み込み（木が読み込むのと同じモデルで、取得は 1 回だけです）、最も細かい詳細度のレベルのうち上を向いた面のベースカラーの平均を返します。各面は上から見える面積で重み付けされ、傾きに応じて暗くなるため、幹の側面や樹冠の下面は数に入りません。カラーテクスチャと頂点カラーも平均に含まれます。

この色は木の色相に合いますが、ライティング後の明るさには合いません。横から見た樹冠は、多くのライトの下で平らな地面より暗く描画されます。ある計測したシーンでは、ライティング後の木に合う塗りの色は、この色のおよそ 0.45 倍（リニア空間）でした。

#### パラメータ

| パラメータ | 型       | 説明                                              |
| ---------- | -------- | ------------------------------------------------- |
| `url`      | `string` | 木のモデルの URL（`TreesMaterial.url` と同じ）。 |

#### 戻り値

`Promise<Color | undefined>`：色。モデルを読み込めない場合、または上から見える面がない場合は `undefined`。

## 関連リソース

- [TreesMaterial](../../../three/material/trees-material/)
- [Color](../../../three/api/color/)
