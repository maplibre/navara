---
title: SampledPositionMotionDesc
description: 時刻ごとの位置に沿ってオブジェクトを動かすモーション Descriptor
sidebar:
  order: 201
since: 0.3.2
---

`SampledPositionMotionDesc` クラスは、人、車両、航空機など、時間とともに移動するオブジェクトを、それぞれの時刻つきの位置のリストに沿って動かします。全オブジェクトの標本は一度だけ読み込まれます。[`time`](#time) を変えると全オブジェクトが一度に動き、CPU でオブジェクトごとの処理は行わないため、数万個でも滑らかに再生できます。

[`targets`](#targets) の各メッシュが、全オブジェクトまたはその一部を選んで描きます。ターゲットにできるメッシュは [Motion Descriptor](../about/) を参照してください。

[DefaultPlugin](../../../three_default_plugin/about/) が `sampledPositions` として登録します。

```typescript
import ThreeView, { Color } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import type {
  InstancedGltfModelMeshDesc,
  InstancedPointMeshDesc,
  SampledPositionMotionDesc,
} from "@navaramap/three-default-descs";

const view = new ThreeView<DefaultDescriptions>();
view.addPlugin(new DefaultPlugin());
await view.init();

// バスは glTF モデルで描く。
const buses = view.addMesh<InstancedGltfModelMeshDesc>({
  scale: { x: 1.5, y: 1.5, z: 1.5 },
  gltfModels: { url: "/models/bus.glb" },
  pickable: true,
});

// 歩行者と自転車は点で描く。
const points = view.addMesh<InstancedPointMeshDesc>({
  points: { color: new Color().setStyle("#ffd400"), pixelSize: 8 },
  pickable: true,
});

const t0 = Date.parse("2026-01-01T09:00:00Z");
const motion = view.addMotion<SampledPositionMotionDesc>({
  sampledPositions: {
    objects: [
      {
        id: "bus-1",
        times: [t0, t0 + 600_000],
        positions: [139.7671, 35.6812, 0, 139.7745, 35.6866, 0],
        properties: { kind: "bus" },
      },
      {
        id: "walker-1",
        times: [t0, t0 + 300_000, t0 + 600_000],
        positions: [139.766, 35.681, 0, 139.768, 35.682, 0, 139.769, 35.684, 0],
        properties: { kind: "walk" },
      },
    ],
    time: t0 + 150_000,
  },
  targets: [
    {
      mesh: buses,
      filter: ({ properties }) => properties.kind === "bus",
      minimumPixelSize: 24,
    },
    {
      mesh: points,
      filter: ({ properties }) =>
        properties.kind === "walk" || properties.kind === "bike",
    },
  ],
});

// 例えば再生中は毎フレーム、全オブジェクトを別の時刻へ動かす。
motion.update({ sampledPositions: { time: t0 + 160_000 } });

view.on("featureClick", (info) => {
  // `featureId` はオブジェクトの `id`、`layerId` はそれを描いたメッシュの id。
  if (info) console.log(info.featureId, info.properties, info.layerId);
});
```

## オブジェクトが表示される時刻と位置

オブジェクトは最初の標本から最後の標本まで、かつ [`availability`](#sampledpositionobject) の範囲内でだけ表示されます。2 つの標本の間では、一方から他方へ一定の速さで直線上を動きます。標本の時刻ちょうどでは、その標本の位置にあります。標本は時刻順に並べ替えられ、同じ時刻の標本が 2 つあるときはリストで後のものが使われます。有限の数でない値を含む標本は使われません。`positions` が時刻ごとに 3 つの値を持たないオブジェクトは表示されず、警告がログに出ます。

位置は与えられたとおりに使われ、地形の上には置かれません。

全オブジェクトの標本が GPU に収まらないとき、または端末が float テクスチャに描画できない（`EXT_color_buffer_float` がない）ときは、エラーがログに出て、ターゲットは自身の `children` を描きます。

## プロパティ

`sampledPositions` 設定オブジェクト内で指定します。

### objects

**Type:** `SampledPositionObject[] | undefined`

**Description:** オブジェクトとその標本（[SampledPositionObject](#sampledpositionobject) を参照）。 2 つの標本の間は直線で動き、位置の誤差は 1,000 km の区間で約 6 cm、それより短い区間ではさらに小さくなります。

**Default:** `[]`

**Example:**

```typescript
{
  sampledPositions: {
    objects: [
      { id: 1, times: [t0, t1], positions: [139.7, 35.6, 0, 139.8, 35.6, 0] },
    ];
  }
}
```

### time

**Type:** `number | Date | undefined`

**Description:** オブジェクトを表示する時刻。`Date` か Unix エポックからのミリ秒で指定します。時刻の分解能は、標本の期間の長さによらず 1 ミリ秒よりずっと細かくなります。

**Default:** `objects` を最後に設定した時刻（そのときの `Date.now()`）。ひとりでには進まないので、物体を動かすには `time` を設定してください。

**Example:**

```typescript
{
  sampledPositions: {
    time: new Date("2026-01-01T09:05:00Z");
  }
}
```

### heading

**Type:** `number | "direction" | undefined`

**Description:** オブジェクトの向き。北から時計回りの度数で指定するか、`"direction"` で各オブジェクトが進む方向を向きます。止まったオブジェクトは、それまでの向きを保ちます。

**Default:** `"direction"`

**Example:**

```typescript
{
  sampledPositions: {
    heading: 90;
  }
}
```

### targets

**Type:** `MotionTargetConfig[] | undefined`

**Description:** オブジェクトを描くメッシュ。メッシュごとに全オブジェクトを描くか、`filter` で絞り込めます。`minimumPixelSize` を指定すると、そのメッシュのインスタンスは画面上で少なくともそのピクセル数の大きさで描かれます。`targets` は `sampledPositions` の隣に指定します。選択の規則は [Motion](../../../three/core/motion/#targets) を、`minimumPixelSize` は [Motion Descriptor](../about/#ターゲット) を参照してください。

**Default:** `[]`

**Example:**

```typescript
{
  sampledPositions: { objects },
  targets: [
    { mesh: buses, filter: ({ properties }) => properties.kind === "bus" },
    {
      mesh: points,
      filter: ({ properties }) =>
        properties.kind === "walk" || properties.kind === "bike",
    },
  ],
}
```

### visible

**Type:** `boolean | undefined`

**Description:** オブジェクトを表示するかどうか。`false` の間は、モーションが動かすすべてのインスタンスが隠れます。`sampledPositions` の隣に指定するか、`motion.visible` で設定します。

**Default:** `true`

## SampledPositionObject

| フィールド     | 型                                     | 説明                                                                 |
| -------------- | -------------------------------------- | -------------------------------------------------------------------- |
| `id`           | `string \| number`                     | ピックと `getPosition()` でオブジェクトを表す値。                    |
| `times`        | `ArrayLike<number>`                    | 標本の時刻（Unix エポックからのミリ秒）。                            |
| `positions`    | `ArrayLike<number>`                    | 標本ごとの経度、緯度（度）と楕円体からの高さ（メートル）。           |
| `availability` | `[number, number] \| undefined`        | 表示する期間の開始と終了（Unix エポックからのミリ秒）。              |
| `properties`   | `Record<string, unknown> \| undefined` | ピックで通知され、ターゲットの `filter` から参照できる値。                 |
| `color`        | `Color \| undefined`                   | オブジェクトを描くインスタンスの色。ターゲットの色より優先されます。 |

## 更新

`handle.update()` は渡したフィールドを設定にマージします。何が変わるかによって処理量が異なります。

| 変更                       | 起こること                                                                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sampledPositions.time`    | 全オブジェクトが GPU 上で動きます。CPU の処理量はオブジェクト数によらず一定です。                                                                                        |
| `sampledPositions.heading` | 全オブジェクトの向きが変わります。標本は読み込み直しません。                                                                                                             |
| `sampledPositions.objects` | 全標本を読み込み直し、全ターゲットが新しいオブジェクトを描きます。                                                                                                       |
| `targets`                  | 新しく加わったターゲットと、選択条件か `minimumPixelSize` が変わったターゲットを割り当て直します。新しい `filter` 関数を渡すと条件が変わります。外したメッシュは自身の `children` を描きます。 |
| `visible`                  | モーションが動かすすべてのインスタンスを表示、または非表示にします。                                                                                                     |

## メソッド

### getPosition

**Signature:** `getPosition(id: string | number, time?: number | Date): MovingObjectPosition | undefined`

**Description:** `time`（省略時は表示中の時刻）におけるオブジェクトの位置を `{ lng, lat, height, heading }` で返します。`heading` は北から時計回りの度数です。表示されていない時刻では `undefined` を返します。描画と同じ規則で求めるので、例えばカメラをオブジェクトに追従させるのに使えます。同じ `id` のオブジェクトが複数あるときは、`objects` で最初のオブジェクトの位置を返します。描画とピックは、それぞれのオブジェクトごとに行われます。

**Example:**

```typescript
const p = motion.ref.getPosition("bus-1");
if (p)
  view.setCamera({
    lng: p.lng,
    lat: p.lat,
    height: 300,
    heading: p.heading,
    pitch: -30,
    roll: 0,
  });
```
