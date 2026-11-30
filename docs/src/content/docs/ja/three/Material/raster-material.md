---
title: RasterMaterial
description: raster レイヤーの表示オプション（画像、陰影起伏、標高ヒートマップ）
sidebar:
  order: 570
---

`RasterMaterial` は、[`raster`](../../../three/layer/raster-layer/) レイヤーの表示オプションを保持します。対象は画像、または陰影起伏や標高ヒートマップです。`raster` キーで設定します。取得・タイリングの設定（ズーム範囲、TMS など）はすべて、参照する [`raster-tile`](../../../three/source/raster-tile-source/) の Source 側にあり、ここにはありません。

## プロパティ

### show

**型:** `boolean | undefined`

**説明:** レイヤーを表示するかどうか。`false` にすると陰影起伏や標高ヒートマップも非表示になります。

```typescript
{ raster: { show: true } }
```

### color

**型:** `Color`

**説明:** ラスター画像に適用するティント色。`Color` インスタンスで指定します。陰影起伏と標高ヒートマップには適用されません。

```typescript
import { Color } from "@navaramap/three";

{ raster: { color: new Color().setHex(0xffffff) } }
```

### opacity

**型:** `number | undefined`

**説明:** ラスター画像または標高ヒートマップの不透明度。`0.0` から `1.0` まで。

陰影起伏のレイヤーでは、陰影起伏が地形に陰影を付ける強さを設定します。`0.0` では陰影起伏がない場合と同じ陰影になります。 :since[0.3.2]

```typescript
{ raster: { opacity: 0.8 } }
```

### showBoundingBox

**型:** `boolean | undefined`

**説明:** タイルごとのバウンディングボックスを表示するかどうか。デバッグ用です。

```typescript
{ raster: { showBoundingBox: true } }
```

:::note
`maxSse` や `segments` のようなグローブ全体の設定は、このマテリアルではなく [Globe](../../api/globe/) API で設定します。
:::

## 関連リソース

- [Raster Layer](../../../three/layer/raster-layer/): このマテリアルの使い方
- [Raster Tile Source](../../../three/source/raster-tile-source/): 画像の Source（URL、ズーム、TMS）
