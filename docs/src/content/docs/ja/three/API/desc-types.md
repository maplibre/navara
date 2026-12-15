---
title: Descriptor Types
description: API Reference for Layer, BaseHandle, and BaseDesc types
sidebar:
  order: 950
---

navara_three では、レイヤーは以下の 4 種類に分類されます：

1. **リソースレイヤー** - 外部データソースから地理データを読み込んで表示するレイヤー（ラスタータイル、地形、GeoJSON、3D Tiles など）
2. **メッシュ Descriptor** - 3D メッシュオブジェクトをシーンに追加する Descriptor
3. **エフェクト Descriptor** - ポストプロセッシングエフェクトを適用する Descriptor
4. **ライト Descriptor** - シーンの照明を管理する Descriptor

リソースレイヤーと Descriptor（メッシュ・エフェクト・ライト）では、返却されるハンドルクラスが異なります。

## Layer

リソースレイヤー（imagery、terrain、GeoJSON、3D Tiles など）を制御するためのハンドルクラスです。`ThreeView.addLayer()` でリソースレイヤーを追加した際に返されます。

### Properties

#### id

**Type:** `string`

**Description:** レイヤーの一意な識別子。

#### tileset

**Type:** `Tiles3dTileset | undefined`

**Description:** `3d-tiles` レイヤーのルート tileset JSON（読み込み後。[`tilesetLoaded`](#tilesetloaded) を参照）。読み込み前、ソースの更新による再読み込み中、他の種類のレイヤーでは `undefined`。[3D Tiles のメタデータ](../../source/3d-tiles-source/#メタデータ)を参照。

### Methods

#### update()

レイヤーの設定を更新します。

**Syntax:**

```typescript
update(l: LayerDescription): void
```

**Parameters:**

- `l`: 新しいレイヤー設定

**Example:**

```typescript
const geoJsonSource = view.addSource({
  type: "geojson",
  url: "https://example.com/data.geojson",
});

const geoJsonHandle = view.addLayer({
  type: "vector",
  source: geoJsonSource,
  point: { color: 0xff0000 },
});

// レイヤー設定を更新
geoJsonHandle.update({
  type: "vector",
  source: geoJsonSource,
  point: { color: 0x00ff00 },
});
```

#### delete()

シーンからレイヤーを削除し、リソースを解放します。削除後はレイヤーを使用しないでください。

**Syntax:**

```typescript
delete(): void
```

**Example:**

```typescript
geoJsonHandle.delete();
```

#### forceUpdate()

次のフレームでレイヤーの更新をマークします。レイヤーのすべてのフィーチャーセットで `featureUpdated` が発火し、evaluate コールバックが再び実行されます。

**Syntax:**

```typescript
forceUpdate(options?: { batchIds?: readonly (number | undefined)[] }): void
```

**Parameters:**

- `options.batchIds` :since[0.3.2]: 指定した地物だけを再評価します。地物は evaluate コールバックとピックした地物が持つ `batchId` で指定します。`featureUpdated` はそれらを含むフィーチャーセットでだけ発火し、`evaluate()` はそれらの地物についてだけコールバックを呼びます。`undefined` の要素と、すでに読み込まれていない地物は無視します。ポインタに追従するハイライトは、レイヤーの地物数によらず 2 地物分の評価で済みます。evaluate コールバックは毎回すべての値を返してください。地物がすでに持っている値はアップロードされません。評価の間で状態を持つリスナーは、状態を地物ごとに持ちます。`batchIds` を指定した評価は、セットの一部の地物しか対象にしないためです。

**Example:**

```typescript
// スタイル変更後に再評価をトリガー
layer.forceUpdate();

// ポインタが離れた地物と入った地物だけを再評価
let hovered: number | undefined;
view.on("featureHover", (info) => {
  if (info?.batchId === hovered) return;
  layer.forceUpdate({ batchIds: [hovered, info?.batchId] });
  hovered = info?.batchId;
});
```

#### getFeatureSetContent()

フィーチャーセットの読み込み元コンテンツを返します。値は [`featureCreated`](#featurecreated) イベントの `content` と同じです。読み込み元コンテンツの情報がないフィーチャーセットや、削除済みのフィーチャーセットでは `undefined` を返します。

**Syntax:**

```typescript
getFeatureSetContent(featureSetId: FeatureSetId): FeatureSetContent | undefined
```

**Example:**

```typescript
view.on("featureClick", (info) => {
  if (info?.featureSetId === undefined) return;
  const content = layer.getFeatureSetContent(info.featureSetId);
  if (content?.type === "3d-tiles") {
    console.log(content.credit, content.metadata?.tile);
  }
});
```

### Events

:::note
これらのイベントの背景にあるデータ構造（Layer、FeatureSet、Feature、Batch）については [レイヤーと Descriptor](../../introduction/about-layer/#レイヤーのデータ構造) を参照してください。イベントコールバックで使用する `FeatureEvaluator` クラスについては [FeatureEvaluator](../feature-evaluator/) を参照してください。
:::

#### featureCreated

**Description:** レイヤー内で新しいフィーチャーセットが作成されたときに発火します。

**Handler Type:**

```typescript
(params: FeatureCreatedParams) => void
```

**FeatureCreatedParams:**

| Property       | Type                  | Description                                |
| -------------- | --------------------- | ------------------------------------------ |
| `featureSetId` | `FeatureSetId`        | 作成されたフィーチャーセットの一意な識別子 |
| `evaluator`    | `FeatureEvaluator`    | 地物のスタイリングに使用する評価クラス     |
| `content`      | `FeatureSetContent \| undefined` | フィーチャーセットの読み込み元コンテンツ。`type` で種類を見分けます。3D Tiles では `{ type: "3d-tiles", credit?, metadata?, featureIdSets? }` で、`credit` は glTF の `asset.copyright`、`metadata` はタイル・コンテンツ・グループの 3D Tiles メタデータ（[3D Tiles のメタデータ](../../source/3d-tiles-source/#メタデータ)を参照）、`featureIdSets` は glTF が宣言する Feature ID セットの `{ label, featureCount }` の一覧です（[Feature ID セット](../../source/3d-tiles-source/#feature-id-セット)を参照）:since[0.3.2]。その他のレイヤーでは `undefined` |

**Example:**

```typescript
layer.on("featureCreated", ({ evaluator }) => {
  console.log("フィーチャーセットが作成されました:", evaluator.featureSetId);
});
```

#### featureUpdated

**Description:** レイヤー内のフィーチャーセットが更新されたときに発火します。

**Handler Type:**

```typescript
(params: FeatureUpdatedParams) => void
```

**FeatureUpdatedParams:**

| Property       | Type               | Description                                |
| -------------- | ------------------ | ------------------------------------------ |
| `featureSetId` | `FeatureSetId`     | 更新されたフィーチャーセットの一意な識別子 |
| `evaluator`    | `FeatureEvaluator` | 地物のスタイリングに使用する評価クラス     |
| `updatedAt`    | `number`           | 更新時刻（タイムスタンプ）                 |
| `batchIds` :since[0.3.2] | `ReadonlySet<number> \| undefined` | 一部の地物だけを評価し直すときに `forceUpdate({ batchIds })` に渡した batch id。セットのすべての地物を評価し直すときは `undefined` |

**Example:**

```typescript
layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(({ properties }) => {
    const height = properties?.["height"] as number;
    return {
      color: new Color().setStyle(height > 50 ? "#ff0000" : "#00ff00"),
    };
  });
});
```

#### featureVisibilityChanged

**Description:** フィーチャーセットの可視性が変更されたときに発火します。

**Handler Type:**

```typescript
(params: FeatureVisibilityChangedParams) => void
```

**FeatureVisibilityChangedParams:**

| Property       | Type           | Description                                  |
| -------------- | -------------- | -------------------------------------------- |
| `featureSetId` | `FeatureSetId` | 可視性が変更されたフィーチャーセットの識別子 |
| `visible`      | `boolean`      | フィーチャーセットが現在可視かどうか         |

#### featureRemoved

**Description:** レイヤーからフィーチャーセットが削除されたときに発火します。

**Handler Type:**

```typescript
(params: FeatureRemovedParams) => void
```

**FeatureRemovedParams:**

| Property       | Type           | Description                          |
| -------------- | -------------- | ------------------------------------ |
| `featureSetId` | `FeatureSetId` | 削除されたフィーチャーセットの識別子 |

#### tilesetLoaded

**Description:** `3d-tiles` レイヤーがルート tileset JSON を読み込んだときに発火します。ソースの更新で再読み込みしたときにも再度発火します。値は [`tileset`](#tileset) からも読めます。

**Handler Type:**

```typescript
(tileset: Tiles3dTileset) => void
```

**Tiles3dTileset:**

| Property | Type | Description |
|----------|------|-------------|
| `metadata` | `Tiles3dMetadataEntity \| undefined` | tileset 自体のメタデータエンティティ |
| `schema` | `Record<string, unknown> \| undefined` | tileset JSON の `schema` オブジェクト |

#### updated

**Description:** `update()`（または `view.updateLayerById()`）で新しい設定が適用された後に発火します。ハンドラーには渡された設定がそのまま渡されます。

**Handler Type:**

```typescript
(l: LayerDescription) => void
```

**Example:**

```typescript
layer.on("updated", (description) => {
  console.log("レイヤーが更新されました", description);
});
```

#### deleted

**Description:** レイヤーが削除されたときに発火します。

**Handler Type:**

```typescript
() => void
```

**Example:**

```typescript
layer.on("deleted", () => {
  console.log("レイヤーが削除されました");
});
```

#### transitionStart :since[0.3.2]

**Description:** レイヤーの地物の [transition](../feature-evaluator/#transition-type) が 1 つも補間していない状態から、`delay` の後に補間を始めた最初のフレームで発火します。

**Handler Type:**

```typescript
() => void
```

**Example:**

```typescript
layer.on("transitionStart", () => {
  console.log("地物が動き始めました");
});
```

#### transitionEnd :since[0.3.2]

**Description:** レイヤーの地物で最後に動いていた [transition](../feature-evaluator/#transition-type) が終わったフレームの後に発火します。動いている途中で取り除かれたフィーチャーセット（読み込みが解除されたタイルなど）は終わったものとして数え、ビューを破棄したときに動いていた transition も同様です。この場合は `view.dispose()` の中で、メッシュが取り除かれた後に発火します。

**Handler Type:**

```typescript
() => void
```

**Example:**

```typescript
// 地物がフェードアウトし終わったらレイヤーを削除する
layer.once("transitionEnd", () => layer.delete());
layer.forceUpdate(); // evaluate コールバックが transition 付きで show: false と opacity: 0 を返すようになった後
```

---

## BaseHandle

メッシュ、ライト、エフェクトを制御するためのハンドルクラスです。`ThreeView.addMesh()`、`ThreeView.addLight()`、`ThreeView.addEffect()` で Descriptor を追加した際に返されます。

### Properties

#### id

**Type:** `string`

**Description:** Descriptor の一意な識別子。

**Example:**

```typescript
// SkyMeshDesc が登録済みであること
const skyHandle = view.addMesh<SkyMeshDesc>({ sky: {} });
console.log("Descriptor ID:", skyHandle.id);
```

#### visible

**Type:** `boolean`

**Description:** Descriptor がシーンで表示されているかどうか。

**Example:**

```typescript
// 表示状態を確認
console.log("表示中:", skyHandle.visible);

// 表示/非表示を切り替え
skyHandle.visible = false;
```

#### ref

**Type:** `T` (BaseDesc のサブクラス)

**Description:** 基底 Descriptor インスタンスへの直接アクセスを提供します。ハンドルを介して公開されていない Descriptor 固有のメソッドやプロパティにアクセスするために使用します。

**Example:**

```typescript
// SkyMeshDesc が登録済みであること
const skyHandle = view.addMesh<SkyMeshDesc>({ sky: {} });

// 基底 Descriptor インスタンスにアクセス
const skyDesc = skyHandle.ref;
```

### Methods

#### update()

部分的な更新で Descriptor 設定を更新します。指定されたプロパティのみが変更され、その他は変更されません。

**Syntax:**

```typescript
update(updates: UpdateConfig): void
```

**Parameters:**

- `updates`: 更新するプロパティを含む部分的な設定オブジェクト

**Example:**

```typescript
// SkyMeshDesc が登録済みであること
const skyHandle = view.addMesh<SkyMeshDesc>({ sky: {} });

// 設定を更新
skyHandle.update({ sky: { sunAngularRadius: 0.05 } });
```

#### delete()

シーンから Descriptor を削除し、リソースを解放します。削除後はハンドルを使用しないでください。

**Syntax:**

```typescript
delete(): void
```

**Example:**

```typescript
skyHandle.delete();
```

### Events

#### deleted

**Description:** Descriptor が削除されたときに発火します。

**Handler Type:**

```typescript
() => void
```

**Example:**

```typescript
skyHandle.on("deleted", () => {
  console.log("SkyMeshが削除されました");
});
```

---

## BaseDesc

メッシュ、ライト、エフェクトの抽象基底クラスです。カスタム Descriptor を作成するにはこのクラスを拡張します。

これらはリソースレイヤーと異なり、純粋にクライアントサイドであり、外部ソースからデータを読み込みません。Three.js オブジェクトを直接作成します。

### Type Parameters

- `Config` - Descriptor の設定型（BaseDescConfig を拡張）
- `UpdateConfig` - 更新可能な設定プロパティ（BaseDescConfigUpdate を拡張）
- `Instance` - Descriptor が作成する基底の Three.js オブジェクト型
- `CustomEvent` - Descriptor が発火できる追加のカスタムイベント

### Properties

#### id

**Type:** `string`

**Description:** Descriptor の一意な識別子。`config.id` で指定するか、自動生成されます。

#### visible

**Type:** `boolean`

**Description:** Descriptor が現在表示されているかどうかを取得または設定します。

### Methods

#### onCreate() (abstract)

Descriptor がシーンに追加されたときに呼び出されます。Three.js オブジェクトを作成するためにオーバーライドします。ここで `this._instance` を初期化し、適切なシーンに追加する必要があります。

**Syntax:**

```typescript
abstract onCreate(): void
```

#### onUpdateConfig()

`BaseHandle.update()` を介して Descriptor 設定が更新されたときに呼び出されます。カスタム設定の更新を処理するためにオーバーライドします。

**Syntax:**

```typescript
onUpdateConfig(updates: UpdateConfig): void
```

**Parameters:**

- `updates`: 更新される設定プロパティ

#### onDestroy()

`BaseHandle.delete()` を介して Descriptor が削除されたときに呼び出されます。リソースをクリーンアップするためにオーバーライドします。`super.onDestroy()` を呼び出すことを忘れないでください。

**Syntax:**

```typescript
onDestroy(): void
```

### Example

```typescript
import { BaseDesc, type BaseDescConfig } from "@navaramap/three";
import { BoxGeometry, Mesh, MeshBasicMaterial } from "three";

// カスタム設定型を定義
type MyBoxConfig = BaseDescConfig & {
  size?: number;
  color?: number;
};

// カスタム Descriptor を作成
class MyBoxDesc extends BaseDesc<MyBoxConfig, MyBoxConfig, Mesh> {
  private size: number;
  private color: number;

  constructor(view: ThreeView, ctx: ViewContext, config: MyBoxConfig) {
    super(view, ctx, config);
    this.size = config.size ?? 1;
    this.color = config.color ?? 0xff0000;
  }

  onCreate() {
    const geometry = new BoxGeometry(this.size, this.size, this.size);
    const material = new MeshBasicMaterial({ color: this.color });
    this._instance = new Mesh(geometry, material);
    this.ctx.scenes.opaque.add(this._instance);
  }

  onUpdateConfig(updates: MyBoxConfig) {
    super.onUpdateConfig(updates);

    if (updates.color !== undefined && this._instance) {
      (this._instance.material as MeshBasicMaterial).color.set(updates.color);
    }
  }

  onDestroy() {
    if (this._instance) {
      this.ctx.scenes.opaque.remove(this._instance);
      this._instance.geometry.dispose();
      (this._instance.material as MeshBasicMaterial).dispose();
    }
    super.onDestroy();
  }
}
```

### BaseDescConfig

すべてのメッシュ・エフェクト・ライトに共通する基本設定オプション。

| Property  | Type                   | Default  | Description                |
| --------- | ---------------------- | -------- | -------------------------- |
| `id`      | `string \| undefined`  | 自動生成 | Descriptor のカスタム ID      |
| `visible` | `boolean \| undefined` | `true`   | Descriptor を表示するかどうか |
