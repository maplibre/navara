---
title: Common Types
description: navara_three の複数の API で共有される型の API リファレンス
sidebar:
  order: 1030
---

このページでは、`navara_three` の複数の API で共有される型について説明します。

## Vec2

2D ベクトルを表すプレーンオブジェクト型です。

```typescript
type Vec2 = { x: number; y: number };
```

### Properties

#### x

**Type:** `number`

**Description:** X 座標値。

#### y

**Type:** `number`

**Description:** Y 座標値。

## XYZ

3D のベクトルや座標を表すプレーンオブジェクト型です。

```typescript
type XYZ = { x: number; y: number; z: number };
```

### Properties

#### x

**Type:** `number`

**Description:** X 座標値。

#### y

**Type:** `number`

**Description:** Y 座標値。

#### z

**Type:** `number`

**Description:** Z 座標値。

## TimeInput :since[0.4.1]

ある瞬間を表す値です。次のオプションとメソッドに渡せます：

- `atmosphere.date`、[`AtmosphereOptions.date`](../../../three/api/atmosphere/#atmosphereoptions)
- [SampledPositionMotionDesc](../../../three_default_descs/motion-desc/sampled-position-motion-desc/#time) の `time` と `getPosition()`
- [CZMLDocument](../../../three_plugins/czmlplugin/api/#settimetime) の `setTime()`
- `@navaramap/three-flood-mesh` の [`timeToFrame()`](../../../three_flood_mesh/api/series-functions/#timetoframe--frametotime)

```typescript
type TimeInput = Date | number | Temporal.Instant | Temporal.ZonedDateTime;
```

数値は Unix エポックからのミリ秒です。`Temporal.Instant` と `Temporal.ZonedDateTime` は [Temporal API](https://developer.mozilla.org/ja/docs/Web/JavaScript/Reference/Global_Objects/Temporal) のもので、ブラウザー組み込みのものでも、[`temporal-polyfill`](https://www.npmjs.com/package/temporal-polyfill) のものでも使えます。Navara にポリフィルは含まれません。`TimeInput` のために `tsconfig.json` を設定する必要はありません。ブラウザー組み込みの `Temporal` を自分のコードで使うには、`lib` に `esnext.temporal` を追加してください。`@js-temporal/polyfill` など、型が一致しないポリフィルでは、代わりに `instant.epochMilliseconds` を渡してください。`Temporal.PlainDateTime` はタイムゾーンを持たないため、型エラーになります。先に `toZonedDateTime()` で変換してください。

`toEpochMilliseconds(time)` は、`TimeInput` を Unix エポックからのミリ秒に変換します。時刻を受け取る Descriptor を自作するときなどに使えます。
