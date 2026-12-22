---
title: API
description: CZMLPlugin と CZMLDocument のコンストラクタ、メソッド、プロパティ、型。
sidebar:
  order: 8
since: 0.3.2
---

## コンストラクタ

```typescript
new CZMLPlugin();
```

プラグインは `view.init()` の**前**に `view.addPlugin()` で登録してください。コンストラクタはオプションを取りません。

## メソッド

### load(options)

```typescript
load(options: CZMLLoadOptions): Promise<CZMLDocument>
```

CZML ドキュメントを読み込み、そのポリゴン、ポリライン、ラベル、ポイント、ビルボードと、移動するポイントとモデルを表示します。`view.init()` の**後**に呼び出してください。それ以外の場合、呼び出しは reject されます。

`options` は `url` と `data` のどちらか 1 つと、省略可能な `model` を持ちます。

| プロパティ | 型                      | 説明                                         |
| ---------- | ----------------------- | -------------------------------------------- |
| `url`      | `string`                | 取得する CZML ドキュメントの URL。           |
| `data`     | `readonly CZMLPacket[]` | パース済みの CZML ドキュメントのパケット。   |
| `model`    | `CZMLModelOptions \| undefined` | 位置がサンプルされたパケットの `model` の上書き（[CZMLModelOptions](#czmlmodeloptions) を参照）。 |

ドキュメントの形状は `vector` レイヤーになります。レイヤーは、同じ方法で描画される形状のグループごとに 1 つです。

- `extrudedHeight` を持つポリゴン、`perPositionHeight` を持つポリゴン、その両方を持つポリゴン
- 各位置の高さに描かれるポリラインと、`clampToGround` を持つポリライン
- ラベル。フォントファミリーと背景色の組み合わせごとに 1 グループ
- ポイント
- ビルボードと、`sizeInMeters` を持つビルボード

`position` が時刻ごとにサンプルされ、`point` か `model` を描くパケットは、レイヤーではなく [`sampledPositions`](../../../three_default_descs/motion-desc/sampled-position-motion-desc/) モーションで動かされます。モーションは、`pixelSize` が同じポイントのグループと、向きの決め方が同じモデルのグループごとに 1 つです。各モーションは、ポイント用の [`points`](../../../three_default_descs/mesh-desc/instanced-point-mesh-desc/) メッシュと、モデルの glTF ごとの [`gltfModels`](../../../three_default_descs/mesh-desc/instanced-gltf-model-mesh-desc/) メッシュを動かします（[移動するポイントとモデル](../showing-czml/#移動するポイントとモデル) を参照）。

`polygon`、`polyline`、`label`、`point`、`billboard` のうち複数を持つパケットは、それぞれのグループに形状を追加します。プラグインが表示できないものは除外され、理由ごとに 1 回、除外されたパケットの数を示す `console.warn` が出ます。`availability` やサンプル時刻をパースできないパケットも同じように除外されます。パースできない clock の `interval` や `currentTime` も同様に無視されます。

次の場合、呼び出しは reject されます。

- ドキュメントを取得できない
- ドキュメント内の 2 つのサンプル値が異なるサンプル時刻を使っている
- サンプル時刻が増加していない
- `url` で指定したドキュメントを取得する前にプラグインが dispose された

[`CZMLDocument`](#czmldocument) を返します。ドキュメントは最初に `clock.currentTime` の状態を表示します。`clock.currentTime` がない場合は [`clock.interval`](#clock) の開始時刻の状態を、interval もない場合は最初のサンプル時刻の状態を表示します。

### dispose()

```typescript
dispose(): void
```

このプラグインが読み込んだすべてのドキュメントを、レイヤーとソースごと削除します。

## CZMLDocument

ビューに表示された CZML ドキュメントです。[`load()`](#loadoptions) が返します。

### name

**Type:** `string | undefined`

**Description:** document パケットの `name`。

### clock

**Type:** `CZMLClock`

**Description:** document パケットの `clock`。[`play()`](#playoptions) はこれに従います。

| プロパティ    | 型                                         | 説明                                         |
| ------------- | ------------------------------------------ | -------------------------------------------- |
| `interval`    | `{ start: Date; stop: Date } \| undefined` | clock が動く時間の範囲。document パケットに指定がない場合は、表示されるパケットの availability のうち最も早い開始から最も遅い終了までの範囲。 |
| `currentTime` | `Date \| undefined`                        | ドキュメントが開始する時刻。                 |
| `multiplier`  | `number \| undefined`                      | 1 ミリ秒あたりのドキュメントのミリ秒数。`play()` の `speed` のデフォルト。 |
| `range`       | `"UNBOUNDED" \| "CLAMPED" \| "LOOP_STOP" \| undefined` | `interval` の終わりでの再生の扱い。最初から再生し直す（`LOOP_STOP`、デフォルト）、一時停止する（`CLAMPED`）、再生を続ける（`UNBOUNDED`）。 |

### times

**Type:** `readonly Date[]`

**Description:** ドキュメントの値がサンプルされている時刻を昇順に並べたものです。等間隔とは限りません。サンプルされた値がドキュメントにない場合は空です。

### time

**Type:** `Date | undefined`

**Description:** ドキュメントが表示している時刻で、再生中は進みます。ドキュメントに `clock` もサンプルも `availability` もない場合、最初の `setTime()` までは `undefined` です。

### sample

**Type:** `number | undefined`

**Description:** ドキュメントが表示している位置を、[`times`](#times) への小数インデックスで表します。`2.5` は 3 番目と 4 番目のサンプル時刻の中間です。サンプルされた値がドキュメントにない場合は `undefined` です。

### playing

**Type:** `boolean`

**Description:** ドキュメントが再生中かどうか。読み込んだ時点では一時停止しています。

### bounds

**Type:** `CZMLBounds | undefined`

**Description:** ドキュメントの形状の範囲を、度単位の `{ west, south, east, north }` で表します。プラグインが表示する形状がドキュメントにない場合は `undefined` です。

**Example:**

```typescript
const doc = await czml.load({ url: "https://example.com/population.czml" });

if (doc.bounds) {
  const { west, south, east, north } = doc.bounds;
  view.setCamera({
    lng: (west + east) / 2,
    lat: (south + north) / 2,
    height: 0,
    distance: 5000,
    heading: 0,
    pitch: -45,
    roll: 0,
  });
}
```

### layers

**Type:** `readonly Layer[]`

**Description:** ドキュメントを表示している [`Layer`](../../../three/api/desc-types/#layer) ハンドルです。[`load()`](#loadoptions) に挙げた形状のグループごとに 1 つです。

### motions

**Type:** `readonly MotionHandle<SampledPositionMotionDesc>[]`

**Description:** 位置がサンプルされたパケットを動かす [`sampledPositions`](../../../three_default_descs/motion-desc/sampled-position-motion-desc/) モーションです。[`load()`](#loadoptions) に挙げたグループごとに 1 つです。ドキュメントは再生中と時刻を動かしたときに、モーションへ自身の時刻を渡します。`motion.ref.getPosition(id)` は、その `id` のパケットの位置を返します。

**Example:**

```typescript
// ドキュメントが表示している時刻での、パケット "bus-1" の位置。
const p = doc.motions
  .map((motion) => motion.ref.getPosition("bus-1"))
  .find((position) => position !== undefined);
if (p) view.setCamera({ lng: p.lng, lat: p.lat, height: 300, heading: p.heading, pitch: -30, roll: 0 });
```

### meshes

**Type:** `readonly MeshHandle[]`

**Description:** 位置がサンプルされたパケットを描くメッシュです。モーションごとに、[`points`](../../../three_default_descs/mesh-desc/instanced-point-mesh-desc/) メッシュと、glTF ごとの [`gltfModels`](../../../three_default_descs/mesh-desc/instanced-gltf-model-mesh-desc/) メッシュがあります。`pixelSize`、`castShadow`、`minimumPixelSize`、モデルの `scale` など、ポイントやモデルの描き方を変えるのに使います。

### play(options)

```typescript
play(options?: CZMLPlayOptions): void
```

ドキュメントを表示している時刻から再生します。速さは次の 2 通りで指定します。

- `{ speed }`: 1 ミリ秒あたりのドキュメントのミリ秒数。デフォルトは clock の `multiplier`、なければ 1 です。0 以下ではトランジションを始めず、評価した時刻の値をそのまま与えます。
- `{ sampleDuration }`: サンプル時刻の間隔にかかわらず、あるサンプル時刻から次のサンプル時刻までにかけるミリ秒数。サンプル時刻が等間隔でないときに使います。サンプルのあるドキュメントでのみ使えます。

clock の `interval` の終わり（`sampleDuration` では最後のサンプル）に達すると、clock の `range` に従って、最初から再生し直すか、一時停止するか、再生を続けます。再生中に `play()` を呼ぶと速さが変わります。

**Example:**

```typescript
// サンプル時刻の間隔にかかわらず、1 秒に 2 サンプル進める
doc.play({ sampleDuration: 500 });

// サンプルがなく、パケットが availability に従って順に表示される
// ドキュメントを、clock の interval に沿って 20 秒で再生する
const { interval } = doc.clock;
if (doc.times.length === 0 && interval) {
  const span = interval.stop.getTime() - interval.start.getTime();
  doc.play({ speed: span / 20_000 });
}
```

### pause()

```typescript
pause(): void
```

ドキュメントを表示している時刻で止めます。

### setTime(time)

```typescript
setTime(time: TimeInput): void
```

ドキュメントを `time` の時点の状態で表示します。`time` は [`TimeInput`](../../../three/api/atmosphere/#timeinput)（`Date`、Unix エポックからのミリ秒、`Temporal` の瞬間）で指定します。値は `time` の前後 2 つのサンプルの間で線形に補間されます。最初のサンプルより前の時刻は最初のサンプルを、最後のサンプルより後の時刻は最後のサンプルを表示します。`availability` を持つパケットは、その区間の外では非表示になり、開始時刻と終了時刻では表示されます。再生中のドキュメントは `time` から再生を続けます。 :since[0.4.1]

**Example:**

```typescript
// clock の interval の開始時刻へ移る
const { interval } = doc.clock;
if (interval) doc.setTime(interval.start);
```

### setSample(sample)

```typescript
setSample(sample: number): void
```

ドキュメントを `sample` の時点の状態で表示します。`sample` は [`times`](#times) への小数インデックスで、`2.5` は 3 番目と 4 番目のサンプル時刻の中間です。0 未満のインデックスは最初のサンプルを、最後のサンプルを超えるインデックスは最後のサンプルを表示します。サンプルのないドキュメントでは何も起こりません。再生中のドキュメントはその位置から再生を続けます。

**Example:**

```typescript
// 0 から 1 のスライダーでサンプルの間を移動する
slider.addEventListener("input", () => {
  doc.setSample(Number(slider.value) * (doc.times.length - 1));
});
```

### delete()

```typescript
delete(): void
```

ドキュメントのレイヤー、ソース、モーション、メッシュをビューから削除します。

## 型

### CZMLLoadOptions

```typescript
type CZMLLoadOptions = ({ url: string } | { data: readonly CZMLPacket[] }) & {
  model?: CZMLModelOptions;
};
```

### CZMLModelOptions

| プロパティ  | 型                    | 説明                                                                       |
| ----------- | --------------------- | -------------------------------------------------------------------------- |
| `url`       | `string \| undefined` | 各パケットの `gltf` の代わりに描く glTF の URL。                           |
| `color`     | `Color \| undefined`  | 各パケットの `color` の代わりに掛ける色。                                  |
| `pixelSize` | `number \| undefined` | glTF を読み込めなかったパケットを描く点の直径（ピクセル）。既定値 `8`。    |

### CZMLPacket

```typescript
type CZMLPacket = Record<string, unknown>;
```

CZML ドキュメントの 1 つのパケットです。JSON をパースしたままの形です。

### CZMLClock

```typescript
type CZMLClock = {
  interval?: { start: Date; stop: Date };
  currentTime?: Date;
  multiplier?: number;
  range?: "UNBOUNDED" | "CLAMPED" | "LOOP_STOP";
};
```

### CZMLPlayOptions

```typescript
type CZMLPlayOptions = { speed?: number } | { sampleDuration: number };
```

### CZMLBounds

```typescript
type CZMLBounds = {
  west: number;
  south: number;
  east: number;
  north: number;
};
```
