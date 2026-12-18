---
title: Motion Descriptor
description: 他のメッシュのインスタンスを時間とともに動かす navara_three のモーション Descriptor
sidebar:
  order: 200
since: 0.3.2
---

モーションは、他のメッシュのインスタンスを時間とともに動かします。モーション自身は何も描きません。各オブジェクトの位置と向きを GPU 上で決め、`targets` に挙げたメッシュがオブジェクトごとに 1 つのインスタンスをその位置に描きます。1 つのモーションで複数のメッシュを動かせます。例えば、各オブジェクトのプロパティによって、あるオブジェクトは glTF モデルで、残りは点で描けます。

モーションが決めるのは、オブジェクトの位置と向きだけです。地物の色やスタイルを時間とともに変えるには、[FeatureEvaluator](../../../three/api/feature-evaluator/) の transition を使います。

モーションは `view.addMotion()` で追加します。すべてのモーションに共通する API（`targets`、`view.motions`、ハンドル）と、独自のモーションやターゲットの書き方は [Motion](../../../three/core/motion/) ページを参照してください。

## 利用可能なモーション Descriptor

| Descriptor タイプ | キー | 説明 |
| ----------------- | ---- | ---- |
| [SampledPositionMotionDesc](../sampled-position-motion-desc) | `sampledPositions` | 人、車両、航空機などのオブジェクトを、時刻ごとの位置に沿って動かす |

## ターゲット

モーションが動かせるメッシュをターゲットと呼びます。それ以外のメッシュを `targets` に挙げると例外が投げられます。

| Descriptor タイプ | キー | 各オブジェクトに描くもの | `minimumPixelSize` |
| ----------------- | ---- | ------------------------ | ------------------ |
| [InstancedPointMeshDesc](../../mesh-desc/instanced-point-mesh-desc) | `points` | 直径 `pixelSize` ピクセルの円 | ❌ |
| [InstancedSphereMeshDesc](../../mesh-desc/instanced-sphere-mesh-desc) | `spheres` | メッシュの `scale` を半径（メートル）とする球 | ✅ |
| [InstancedBoxMeshDesc](../../mesh-desc/instanced-box-mesh-desc) | `boxes` | メッシュの `scale` を幅、高さ、奥行き（メートル）とする箱 | ✅ |
| [InstancedCylinderMeshDesc](../../mesh-desc/instanced-cylinder-mesh-desc) | `cylinders` | 共有の `radiusTop` と `radiusBottom`、高さ 1 の円柱に、メッシュの `scale` を掛けたもの | ✅ |
| [InstancedPlaneMeshDesc](../../mesh-desc/instanced-plane-mesh-desc) | `planes` | メッシュの `scale` の `x` と `y` を幅と高さ（メートル）とする平面 | ✅ |
| [InstancedGltfModelMeshDesc](../../mesh-desc/instanced-gltf-model-mesh-desc) | `gltfModels` | メッシュの `scale` で拡大縮小した glTF モデル | ✅ |

`minimumPixelSize` は、モーションがメッシュを動かしている間の、画面上のインスタンスのバウンディング球の直径の最小値（ピクセル）です。メッシュ自身の設定（たとえば `spheres.minimumPixelSize`）で指定します。これより小さくなるインスタンスはオブジェクトの位置を中心に大きく描かれ、遠くからでも見えます。`points` のインスタンスは常に直径 `pixelSize` ピクセルなので、`minimumPixelSize` はありません。

`targets` の各要素は、メッシュのハンドルか、次のフィールドを持つオブジェクトです。

- `mesh`: メッシュのハンドル。
- `filter`: メッシュが描くオブジェクトを選びます。[Motion](../../../three/core/motion/#targets) を参照してください。

スキンメッシュを含む glTF は動かせません。モデルが読み込み済みなら `addMotion` が例外を投げ、後から読み込まれたモデルはエラーをログに出して `children` を描き続けます。

モーションがターゲットを動かしている間は、次のようになります。

- ターゲットは `children` の代わりに、モーションが選んだオブジェクトごとに 1 つのインスタンスを描きます。`children` の変更は保持され、どのモーションにも動かされなくなると描かれます。そのときは、ほかのメッシュと同じく、同じ `position`・`rotation`・`scale` で配置されます。
- `add()`、`removeAt()`、`updateAt()`、`clear()`、`replaceAll()` は例外を投げます。
- `points` 以外では、ターゲットの `geodetic`、`matrix`、`matrixWorld` の代わりに各オブジェクトの座標系が使われ、ターゲットの `position`、`rotation`、`scale` が各インスタンスをその座標系の中に置きます（メートル）。この座標系は +Y が上、+Z がオブジェクトの向いている方向、+X がその左です。`handle.update()` で `position`、`rotation`、`scale` を更新するとインスタンスが動きます。`children` の大きさ（`radius`、`width` など）は使われません。
- インスタンスの色はターゲット自身の色（共有マテリアルの `color`、`gltfModels` ではモデル自身の色）で、オブジェクトに `color` があればそれを掛け合わせた色になります。
- `pickable` のとき、インスタンスのピックはオブジェクトの `id` を `featureId` に、オブジェクトの `properties` を、ターゲットの id を `layerId` に通知します。

## 基本的な使い方

```typescript
import ThreeView, { Color } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import type {
  InstancedSphereMeshDesc,
  SampledPositionMotionDesc,
} from "@navaramap/three-default-descs";

const view = new ThreeView<DefaultDescriptions>();
view.addPlugin(new DefaultPlugin());
await view.init();

// モーションが動かす球。オブジェクトごとに 1 つ、直径 5 m。
const spheres = view.addMesh<InstancedSphereMeshDesc>({
  scale: { x: 2.5, y: 2.5, z: 2.5 },
  spheres: {
    color: new Color().setStyle("#ff6600"),
    minimumPixelSize: 6, // どれだけ遠くても直径 6 ピクセル以上で描く
  },
});

const t0 = Date.parse("2026-01-01T09:00:00Z");
const motion = view.addMotion<SampledPositionMotionDesc>({
  sampledPositions: {
    objects: [
      {
        id: "runner",
        times: [t0, t0 + 600_000],
        positions: [139.7671, 35.6812, 0, 139.7745, 35.6866, 0],
      },
    ],
    time: t0,
  },
  targets: [spheres],
});

// 全オブジェクトを別の時刻へ動かす。
motion.update({ sampledPositions: { time: t0 + 60_000 } });
```
