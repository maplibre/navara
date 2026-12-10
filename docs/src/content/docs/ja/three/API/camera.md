---
title: ThreeViewCamera クラス
description: ThreeViewCamera クラスの API リファレンス - カメラの位置・向き・操作動作を管理するクラス
sidebar:
  order: 1010
---

`ThreeViewCamera` クラスは、カメラの位置・向き・投影・インタラクティブ操作動作を管理します。`ThreeView` インスタンスの `camera` プロパティ経由でアクセスします。

## アクセス方法

```typescript
import ThreeView from "@navaramap/three";

const view = new ThreeView({ container: element });
await view.init();

const camera = view.camera;
```

## Properties

### raw

**Type:** `PerspectiveCamera`

**Read-only**

Three.js の `PerspectiveCamera` インスタンス。カメラ行列やワールド座標の読み取りなど、Three.js API との**読み取り専用**の連携に使用します。

`raw.fov`（およびその他のフラスタムフィールド）への直接書き込みは避けてください。エンジンは内部フラスタム状態から `raw.fov` を同期するため、直接書き込みは上書きされ、Rust 側のカリング状態が不整合になる恐れがあります。FOV の変更には `fov` セッターを使用してください。

**Example:**

```typescript
// カメラのワールド座標を取得
const position = view.camera.raw.position;

// ThreeViewCamera のセッター経由で FOV を設定（エンジンのフラスタムと同期が保たれる）
view.camera.fov = 60;
```

---

### positionECEF

**Type:** `{ x: number; y: number; z: number }`

**Read-only**

カメラの現在位置（ECEF 座標、メートル単位）。

**Example:**

```typescript
const pos = view.camera.positionECEF;
console.log(`ECEF: ${pos.x}, ${pos.y}, ${pos.z}`);
```

---

### positionGeographic

**Type:** `{ lng: number; lat: number; height: number }`

**Read-only**

カメラの現在位置（地理座標）。

- `lng`: 経度（度）
- `lat`: 緯度（度）
- `height`: 楕円体からの高さ（メートル）

**Example:**

```typescript
const pos = view.camera.positionGeographic;
console.log(`経度: ${pos.lng}, 緯度: ${pos.lat}, 高度: ${pos.height}m`);
```

---

### orientation

**Type:** `{ heading: number; pitch: number; roll: number }`

**Read-only**

カメラの現在の向き。

- `heading`: 方位角（度、0 = 北、時計回り）
- `pitch`: 仰俯角（度、負の値 = 下方向）
- `roll`: ロール角（度）

**Example:**

```typescript
const { heading, pitch, roll } = view.camera.orientation;
console.log(`方位: ${heading}°, 仰俯角: ${pitch}°, ロール: ${roll}°`);
```

---

### fov

**Type:** `number | undefined` (getter) / `number` (setter)

垂直視野角（度）。水平方向の広がりはビューポートのアスペクト比から決まります。

設定時の有効範囲は `1`〜`179` で、範囲外の値（および `NaN`）は無視されます。読み取りはエンジン未初期化の場合 `undefined` を返します。

**Example:**

```typescript
// 望遠効果（狭い視野角）
view.camera.fov = 30;

// パノラマ効果（広い視野角）
view.camera.fov = 90;

console.log(`視野角: ${view.camera.fov}°`);
```

---

### near

**Type:** `number` (getter / setter)

ニアクリッピングプレーンの距離（メートル）。`0` より大きい値である必要があります。

**Example:**

```typescript
// 現在の値を取得
console.log(view.camera.near);

// 値を設定
view.camera.near = 0.5;
```

---

### far

**Type:** `number` (getter / setter)

ファークリッピングプレーンの距離（メートル）。`near` より大きい値である必要があります。

**Example:**

```typescript
// 現在の値を取得
console.log(view.camera.far);

// 値を設定
view.camera.far = 1e9;
```

---

### options

**Type:** `CameraOptions` (setter)

カメラのインタラクティブ操作動作を設定します。すべてのフィールドはオプションで、指定したフィールドのみが更新されます。

```typescript
type CameraOptions = {
  autoAdjustNearFar?: boolean;
  minimumZoomDistance?: number;
  maximumZoomDistance?: number;
  spinSpeed?: number;
  zoomSpeed?: number;
  spinDuration?: number;
  zoomDuration?: number;
  translateDuration?: number;
  enableSpin?: boolean;
  enableZoom?: boolean;
  enableTilt?: boolean;
  enableCollisionDetection?: boolean;
};
```

| オプション | 型 | デフォルト | 説明 |
|---|---|---|---|
| `autoAdjustNearFar` | `boolean` | `true` | カメラの高度に応じてニア/ファークリッピングプレーンを自動調整する |
| `minimumZoomDistance` | `number` | 約6,356,752 | ズーム、移動、チルトでカメラが近づける、地球中心からの最小距離（メートル）。ソースを持つ地形レイヤーがあるときは、楕円体の下 11,034 m（地球で最も深いチャレンジャー海淵より下）の地面を [`exaggeration`](../../../three/material/terrain-material/#exaggeration) で描いた深さの分だけこの距離が下がり（exaggeration なしでは 11,034 m）、どの海底にもカメラが届きます。それ以外では、`exaggeration` によって海面が楕円体より下に移る場合、この距離も同じだけ下がります。 |
| `maximumZoomDistance` | `number` | 約63,567,523 | ズームや移動でカメラが離れられる、地球中心からの最大距離（メートル） |
| `spinSpeed` | `number` | `2.0` | マウスドラッグによる回転速度の倍率 |
| `zoomSpeed` | `number` | `0.6` | スクロールホイールとピンチによるズーム速度の倍率。follow モード以外では、1 回の入力でカメラが近づくのは、画面中央の地表までの距離の半分までです。ズームアウトでも、その距離は最大 2 倍までしか伸びません。ズームインは、その地表からニアプレーンの距離で止まります。画面中央で何も計測されないとき（空や、タイルの読み込み中の穴）は、カメラの真下に読み込まれた地形を水平な地表とみなし（そこに地形が読み込まれていなければ楕円体）、画面中央がその地表から外れるときは真下のその地表までの距離を使い、そのときのズームインはカメラを地表から遠ざけるので、少なくとも地表から 10 m 上にいるときと同じだけ動きます。その地表から外れる向きのズームアウトはカメラを地表へ下げるため、前方で計測された地表より真下の地表が近いときは、真下までの距離に応じて動きます。その地表より下では、1 回の入力で少なくとも地表から 10 m のときと同じだけ動き、ズームアウトはズームインと同じだけ戻ります。ただし、前方でそれより近い地表が計測されたときは、その地表までの距離が 1 回の移動量を決めます。`enableCollisionDetection` を `false` にすると、地表付近と地表より下ではこの動きが変わります。 |
| `spinDuration` | `number` | `500` | マウスドラッグを離した後のスピン慣性の持続時間（ミリ秒） |
| `zoomDuration` | `number` | `100` | スクロールホイールまたはピンチ 1 回の入力でカメラが移動する時間（ミリ秒）。移動する距離は変わりません。`0` 以下ではすぐに移動します。 |
| `translateDuration` | `number` | `500` | 移動慣性の持続時間（ミリ秒） |
| `enableSpin` | `boolean` | `true` | ドラッグ／スワイプによる回転（スピン）を有効にするかどうか |
| `enableZoom` | `boolean` | `true` | スクロールホイールおよびピンチ／スプレッドによるズームを有効にするかどうか |
| `enableTilt` | `boolean` | `true` | Ctrl+左ドラッグ、右クリックドラッグ、ダブルスワイプ、回転ジェスチャーによるチルトを有効にするかどうか |
| `enableCollisionDetection` :since[0.3.2] | `boolean` | `true` | カメラを地面より上に保つかどうか。`true` のとき、カメラは経緯度の位置で読み込まれた地形から少なくともニアプレーンの距離（赤道で高度約 29 km、緯度 35° で約 36 km、極で 50 km より下では 1 m）上に保たれます。ドラッグとその慣性、飛行、follow モード、[`setCamera()`](../threeview-functions/#setcamera)、[`lookAt()`](../threeview-functions/#lookat)、[`flyTo()`](../threeview-functions/#flyto)、[`moveCamera()`](../threeview-functions/#movecamera)、[`rotateAroundAxis()`](../threeview-functions/#rotatearoundaxis) がそれより低い位置へ動かすときは、向きを保ったまま真上に持ち上げます。この持ち上げは地面が必要とするあいだだけです。ドラッグは尾根を越えたあと元の高さに戻り、follow モードはオフセットを保ち、低すぎる位置に置かれたカメラは、より細かい地形で地面が下がると指定された高さまで下ります。follow モード以外では、ホイールやピンチのズーム、新しいドラッグ（前のドラッグの慣性中も含む）、`moveCamera()` は表示中のカメラから動き、[`positionGeographic`](#positiongeographic) もその位置を返します。対象は地形だけで、3D Tiles やモデルは含みません。地形レイヤーがないときと [`cameraFreeLook()`](../threeview-functions/#camerafreelook) のあいだは持ち上げません。follow モード中にこのオプションを `false` にすると、カメラはオフセットの位置に戻ります。スクロールホイールとピンチのズームは画面中央の地表からニアプレーンの距離で止まります。`false` のときはカメラを持ち上げず、ホイールとピンチのズームは地形や模型を通り抜けて地表の下まで動きます。視線上の地表（カメラの前方または後方）から約 10 m 以内では、1 回の入力で 10 m 離れているときと同じだけ動きます。通り抜けた地表の下では、ズームインもズームアウトもその地表までの距離（10 m 以上）に応じて動くため、深くなるにつれて 1 回の移動量が少しずつ大きくなり、ズームアウトも同じように戻ります。前方で計測された地表のほうが近いときは、ズームインはその地表までの距離に応じて動きます。そこでのチルトは同じ距離だけ前方の点を中心に回り、ドラッグの移動量もその距離に応じます。通り抜けた地表が視線の延長線から、その地表までの距離の 10%（地表から 10 m 以内では 0.5 m とその距離の 5% の和）より離れると、その地表は使われなくなります。約 3° を超えるチルトやひねり、カメラをそれだけ横に動かすドラッグの後がこれにあたります。`flyTo`、`moveCamera`、`rotateAroundAxis` などのメソッドでカメラが動いたときも同じです。その後は前方の模型か、カメラの真下に読み込まれた地形（そこに地形が読み込まれていなければ楕円体）までの距離で 1 回の移動量が決まります。カメラは `minimumZoomDistance` で止まります。既定値では、緯度 35° で楕円体の下約 14 km までで、極に近いほど浅くなり、ソースを持つ地形レイヤーがあるときはさらに深くなります（`minimumZoomDistance` を参照）。より深く行くには `minimumZoomDistance` を下げてください。地形の下の模型を表示するには、[`hideUnderground`](../globe/#hideunderground) も `false` にしてください。 |

**Example:**

```typescript
// すべてのインタラクティブ操作を無効化（プログラム制御専用の場合など）
view.camera.options = {
  enableSpin: false,
  enableZoom: false,
  enableTilt: false,
};

// 慣性の感触を調整
view.camera.options = {
  spinDuration: 1000,
  zoomDuration: 50,
  translateDuration: 800,
};

// カメラを地表から約 500 km 以内に保つ
// （ズーム距離は地球中心から測る）
view.camera.options = {
  maximumZoomDistance: 6_378_137 + 500_000,
};

// カメラを地面の下まで動かして地下の模型を見る
view.camera.options = {
  enableCollisionDetection: false,
};
view.globe.hideUnderground = false;
```

## Events

`ThreeViewCamera` は `EventHandler` を継承し、以下のイベントを発行します。`on()` でサブスクライブし、`off()` でアンサブスクライブします。

ユーザー操作とカメラ移動メソッドは、いずれもイベントを発行します。[`enableCollisionDetection`](#options) だけがカメラを動かしたフレーム（静止したカメラの下で地形が読み込まれ、カメラを持ち上げたり元の高さに下ろしたりしたとき）も、`move` と `moveend` をまとめて発行します。瞬時に完了する呼び出し（`setCamera()`、`lookAt()`、`rotateAroundAxis()`、`duration: 0` の `flyTo()`）は 1 フレーム内で完了するため、`move` と `moveend` をまとめて発行し、`movestart` は発行しません。各イベントは 1 フレームにつき最大 1 回発行されます。

ただし follow モードは例外です。`cameraFollow()` または `cameraFreeLook()` が有効な間、カメラは毎フレーム再配置されますが、これらのイベントは発行されません。追従中のカメラを追跡するには、`positionGeographic` / `orientation` をポーリングしてください（view の `preRender` などで）。

### movestart

連続的な移動（ユーザー操作、その慣性、アニメーション付きの `flyTo()`）が開始したときに一度発行されます。瞬時に完了する変更では、開始すべき移動が存在しないため発行されません。

**Handler type:** `() => void`

**Example:**

```typescript
view.camera.on("movestart", () => {
  console.log("カメラが移動を開始しました");
});
```

---

### move

カメラが移動中の毎フレームに発行されます。また、瞬時に完了する変更ごとに一度発行されます。カメラ位置の表示をあらゆる変更に追従させたい場合は、このイベントを購読してください。

**Handler type:** `() => void`

**Example:**

```typescript
view.camera.on("move", () => {
  const pos = view.camera.positionGeographic;
  console.log(`移動中 — 高度: ${pos.height.toFixed(0)}m`);
});
```

---

### moveend

カメラが停止したとき、および瞬時に完了する変更ごとに一度発行されます。

**Handler type:** `() => void`

**Example:**

```typescript
view.camera.on("moveend", () => {
  const pos = view.camera.positionGeographic;
  console.log(`停止: 経度=${pos.lng.toFixed(4)}, 緯度=${pos.lat.toFixed(4)}`);
});
```

---

### frustumChanged

カメラのフラスタムパラメータ（FOV・ニア・ファー）が変更されたときに発行されます。

**Handler type:** `() => void`

**Example:**

```typescript
view.camera.on("frustumChanged", () => {
  console.log(`FOV: ${view.camera.fov}°`);
});
```

## イベントメソッド

### on()

カメライベントをサブスクライブします。

**Syntax:**

```typescript
on(event: CameraEventName, handler: () => void): void
```

**Example:**

```typescript
const handler = () => console.log("カメラが移動しました");
view.camera.on("move", handler);
```

---

### off()

登録済みのハンドラーをアンサブスクライブします。

**Syntax:**

```typescript
off(event: CameraEventName, handler: () => void): void
```

**Example:**

```typescript
view.camera.off("move", handler);
```

---

### once()

イベントに一度だけ反応するハンドラーを登録します（実行後は自動的にアンサブスクライブされます）。

**Syntax:**

```typescript
once(event: CameraEventName, handler: () => void): void
```

**Example:**

```typescript
view.camera.once("moveend", () => {
  console.log("最初の移動が完了しました");
});
```

## 関連項目

- [ThreeView プロパティ](../../../three/api/threeview-properties/): `view.camera` やその他のビュープロパティ
- [ThreeView 関数](../../../three/api/threeview-functions/): `setCamera()`、`flyTo()`、`fitBounds()`、`lookAt()` などのカメラ移動メソッド
