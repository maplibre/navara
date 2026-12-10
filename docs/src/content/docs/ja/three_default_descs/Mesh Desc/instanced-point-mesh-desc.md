---
title: InstancedPointMeshDesc
description: 画面上で一定の大きさの円を、指定した位置かモーションが置く位置に描くメッシュ Descriptor
sidebar:
  order: 108
since: 0.3.2
---

`InstancedPointMeshDesc` クラスは、画面上で一定の大きさの円を 1 回の描画コールで描きます。[`children`](#children) の位置に描くか、[モーション](../../motion-desc/about/)に動かされている間は、モーションが置く位置にオブジェクトごとに 1 つの円を描きます。

[DefaultPlugin](../../../three_default_plugin/about/) が `points` として登録します。

## プロパティ

`points` 設定オブジェクト内で指定します。いずれかを変える `handle.update()` は、新しい設定ですべての点を描き直します。

### color

**Type:** `Color | undefined`

**Description:** 自身の色を持たない点の色。

**Default:** 白

**Example:**

```typescript
import { Color } from "@navaramap/three";

{
  points: {
    color: new Color().setStyle("#ffd400"),
  }
}
```

### pixelSize

**Type:** `number | undefined`

**Description:** 画面上の各点の直径（ピクセル）。距離によらず一定です。

**Default:** `8`

### children

**Type:** `PointChildConfig[] | undefined`

**Description:** モーションに動かされていない間に描く点（[PointChildConfig](#pointchildconfig) を参照）。

**Default:** `[]`

**Example:**

```typescript
import { geodeticToVector3 } from "@navaramap/three";

const p = geodeticToVector3({ lng: 139.7671, lat: 35.6812, height: 10 });

{
  points: {
    children: [{ position: { x: p.x, y: p.y, z: p.z } }],
  }
}
```

## PointChildConfig

| フィールド | 型                                                   | 説明                                                         |
| ---------- | ---------------------------------------------------- | ------------------------------------------------------------ |
| `position` | [`XYZ`](../../../three/api/types/#xyz) \| `undefined` | 点の位置（ECEF、メートル）。                                 |
| `color`    | `Color \| undefined`                                 | 点の色。既定値は `points` の [`color`](#color)。             |

## Config

### pickable

**Type:** `boolean` (optional)

**Description:** 各点のピッキングを有効にします。`points` の中ではなく、その隣に指定します。

**Default:** `false`

## モーションで動かされている間

モーションが `targets` にこのメッシュを含めている間、メッシュは `children` の代わりに、モーションが選んだオブジェクトごとに点を 1 つ、モーションがそのオブジェクトを置く位置に描きます。

- オブジェクト自身の `color` は [`color`](#color) より優先されます。
- `handle.update()` で渡した `children` は保持されますが、描かれません。
- `pickable` のとき、点のピックはオブジェクトの `id` を `featureId` に、オブジェクトの `properties` を、このメッシュの id を `layerId` に通知します。

モーションが削除されるか、`targets` からこのメッシュを外すと、メッシュは再び `children` を描きます。例は [SampledPositionMotionDesc](../../motion-desc/sampled-position-motion-desc/) を参照してください。

## インスタンスへのアクセス

### handle.ref.count

描いている点の数。

### handle.ref.batchIds

`pickable` が `true` のとき、描いている各点のバッチ ID（順番どおり）。それ以外では空です。

## 使用例

```typescript
import ThreeView, { Color, geodeticToVector3 } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import type { InstancedPointMeshDesc } from "@navaramap/three-default-descs";

const view = new ThreeView<DefaultDescriptions>();
view.addPlugin(new DefaultPlugin());
await view.init();

const stations = [
  { lng: 139.7671, lat: 35.6812 },
  { lng: 139.7006, lat: 35.6896 },
];

const handle = view.addMesh<InstancedPointMeshDesc>({
  points: {
    color: new Color().setStyle("#00aaff"),
    pixelSize: 10,
    children: stations.map(({ lng, lat }) => {
      const p = geodeticToVector3({ lng, lat, height: 20 });
      return { position: { x: p.x, y: p.y, z: p.z } };
    }),
  },
  pickable: true,
});
```
