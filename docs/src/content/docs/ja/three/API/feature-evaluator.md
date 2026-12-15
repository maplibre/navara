---
title: FeatureEvaluator
description: API Reference for FeatureEvaluator class
sidebar:
  order: 960
---

FeatureEvaluator は、地物データへのアクセスと、プロパティに基づいた地物の動的スタイリングを提供するクラスです。Layer の `featureCreated` および `featureUpdated` イベントを通じて取得できます。

このクラスを使用して以下のことができます：
- データソースから地物プロパティを読み取る
- プロパティに基づいて地物を動的にスタイリングする

:::note
イベントの詳細なパラメータ型については [Descriptor Types](../desc-types#events) を参照してください。
:::

## Properties

### featureSetId :since[0.3.2]

**Type:** `FeatureSetId`

**Description:** この評価クラスが対象とするフィーチャーセットの ID で、レイヤーのフィーチャーイベントやピック結果の `featureSetId` と同じ値です。読み込み直されたタイルは新しい ID を持つ新しいフィーチャーセットになります。個々の地物を識別するには、[FeatureInfo](#featureinfo) の `featureId` を使用してください。各 ID の関係は [識別子](../../introduction/about-layer/#識別子) を参照してください。

**Example:**

```typescript
layer.on("featureCreated", ({ evaluator }) => {
  console.log("フィーチャーセット ID:", evaluator.featureSetId);
});
```

## Types

### FeatureInfo

```typescript
type FeatureInfo = {
  batchId: number; // 描画された地物のピッキング ID。フィーチャーセットが存在する間だけ有効
  properties: Record<string, unknown> | undefined;
  featureId?: string | number; // GeoJSON のトップレベル `id` または MVT の地物 ID。`properties` とは別に保持（ない場合は undefined）
  layerId: string | undefined;
  meshGeomType?: GeometryType; // メッシュのジオメトリ種別（"billboard"、"text" など）
};
```

### FeatureEvaluatorCallback

```typescript
type FeatureEvaluatorCallback = (info: FeatureInfo) => EvaluatedResult;
```

### EvaluatedResult :since[0.3.2]

コールバックの戻り値です。上書きする [`EvaluatedValue`](#evaluatedvalue-type) のプロパティと、必要に応じてそれらが新しい値へ移る方法を返します。

```typescript
type EvaluatedResult = Partial<EvaluatedValue> & {
  transition?: EvaluatedTransition;
};
```

`transition` については [`Transition`](#transition-type) を参照してください。

## Methods

### readFeatureProperties()

データソースからこのフィーチャーセットに含まれる地物のプロパティを読み取ります。コールバックは地物ごとに 1 回呼び出されます。

**Syntax:**

```typescript
readFeatureProperties(
  f: (info: FeatureInfo, batchIndex: number) => void
): void
```

**Parameters:**

- `f`: 地物ごとの FeatureInfo オブジェクトと、このフィーチャーセット内での地物の 0 始まりのインデックスを受け取るコールバック関数

**Example:**

```typescript
// すべてのプロパティをログ出力
evaluator.readFeatureProperties(({ batchId, properties }) => {
  console.log(`バッチ ${batchId}:`, properties);
});

evaluator.readFeatureProperties(({ properties }) => {
  const attributes = properties?.["attributes"] ?? {};
  const minHeight = attributes["minHeight"];
  const maxHeight = attributes["maxHeight"];
  console.log("高さ範囲:", minHeight, "-", maxHeight);
});
```

### readFilteredFeatureProperties()

データソースからこのフィーチャーセットに含まれる地物の、指定されたルートプロパティキーのみを読み取ります。少数のプロパティのみが必要な場合、`readFeatureProperties()` よりも効率的です。

**Syntax:**

```typescript
readFilteredFeatureProperties(
  keys: string[],
  f: (info: FeatureInfo, batchIndex: number) => void
): void
```

**Parameters:**

- `keys`: 読み取るルートプロパティキーの配列。`keys` が空でも `featureId` は渡されます
- `f`: フィルタリングされたプロパティのみを含む FeatureInfo オブジェクトと、このフィーチャーセット内での地物の 0 始まりのインデックスを受け取るコールバック関数

**Example:**

```typescript
evaluator.readFilteredFeatureProperties(["height", "name"], ({ batchId, properties }) => {
  console.log(`バッチ ${batchId}: height=${properties?.["height"]}, name=${properties?.["name"]}`);
});
```

### evaluate()

プロパティに基づいて地物に動的スタイルを評価・適用します。コールバックはこのフィーチャーセット内の地物ごとに 1 回呼び出されます。

**Syntax:**

```typescript
evaluate(
  f: FeatureEvaluatorCallback,
  options?: {
    filters?: string[];
  }
): void
```

**Parameters:**

- `f`: FeatureInfo オブジェクトを受け取り、スタイル値を返すコールバック関数
- `options`: オプションの設定
  - `options.filters`: 読み取るルートプロパティキーの配列。指定した場合、一致するプロパティのみがコールバックに渡され、大規模なデータセットでのパフォーマンスが向上します。

**Returns:**

コールバック関数は以下のプロパティを含むオブジェクトを返すことができます：

| Property | Type | Description |
|----------|------|-------------|
| `color` | `Color` | 地物の色（`new Color()` を使用） |
| `show` | `boolean` | 地物の表示/非表示 |
| `height` | `number` | 地物の高さ（メートル） |
| `extrudedHeight` | `number` | ポリゴンの押し出し高さ（メートル） |
| `text` | `string` | ラベルテキストの内容（テキスト/ラベル地物用） |
| `width` | `number` | ライン幅（ピクセル、ポリライン地物用） |
| `blur` | `number` | 線の縁をこのピクセル数だけぼかします（ポリライン地物用）。マテリアルの [`blur`](../../../three/material/polyline-material/#blur) を上書きします |
| `dashArray` | `number[]` | ダッシュと隙間の長さ（線幅の倍数、ポリライン地物用）。空の配列を返すとその地物は実線になります。マテリアルの [`dashArray`](../../../three/material/polyline-material/#dasharray) を上書きします |
| `cap` | `"butt" \| "round" \| "square"` | 各ダッシュの端の形状（ポリライン地物用）。マテリアルの [`cap`](../../../three/material/polyline-material/#cap) を上書きします |
| `size` | `number` | ポイント/テキストサイズ（メートルまたはピクセル、ポイント/テキスト地物用） |
| `letterSpacing` | `number` | 文字間に追加する間隔（em 単位、テキスト地物用）。マテリアルの [`letterSpacing`](../../../three/material/text-material/#letterspacing) を上書きします |
| `opacity` | `number` | 地物の不透明度、範囲 0.0-1.0（ポリゴン/ポイント/ビルボード/モデル/テキスト用） |
| `declutterPriority` | `number` | デクラッターの配置優先度。値が大きいほど重なりの競合に勝ちます（[`declutter`](../../../three/material/text-material/#declutter) が有効なポイント/ビルボード/テキスト用）。レイヤーの `declutterPriority` を上書きしますが、先に比較されるマテリアルの [`declutterRank`](../../../three/material/text-material/#declutterrank) は上書きしません |
| `image` | `string \| null` | 画像の URL（ビルボード地物用）。個別の URL ごとに一度だけ読み込まれ、レイヤーのテクスチャアトラスにパックされます。`null` を返すと以前に設定した地物ごとの画像がクリアされ、ビルボードマテリアルのデフォルト `url` に戻ります（マテリアルに `url` がない場合、その地物は非表示になります） |
| `icon` | `string \| null` | ビルボードマテリアルの [`sprite`](../../../three/material/billboard-material/#sprite) にあるアイコンの名前（ビルボード地物用）。`image` の代わりに描画されます。スプライトにない名前では、その地物は非表示になります。`null` を返すと以前に設定した地物ごとのアイコンがクリアされ、マテリアルのデフォルト画像に戻ります。両方を返した場合は `icon` が優先されます |
| `facing` | `"upright" \| "flat"` | ポイント、ビルボード、ラベルを画面と同じ平面に表示する（`"upright"`）か、地球表面に寝かせる（`"flat"`）か（ポイント/ビルボード/テキスト用）。マテリアルの `pointFacing`/`billboardFacing`/`textFacing` から決まる値を上書きします |
| `rotateWithCamera` | `boolean` | ポイント、ビルボード、ラベルをカメラに合わせて回転させる（`true`）か、地図に合わせて回転させる（`false`）か（ポイント/ビルボード/テキスト用）。ライン沿いでは、`false` でラベルがラインに沿い、`true` で `spreadGlyphs` を指定しない限りまっすぐ描かれます。マテリアルの `rotateWithCamera` から決まる値を上書きします |
| `spreadGlyphs` | `boolean` | ラベルをライン沿いに文字ごとに配置するか（ライン沿いに配置したテキスト用）。マテリアルの `spreadGlyphs` を上書きします。たとえば、ほかのラベルは文字ごとに配置するレイヤーで、筆記体のように文字がつながる文字体系やフォントのラベルだけを単語ごとに保てます |
| `rotation` | `number` | 平面内の回転角。単位は度で、正面から見て時計回りです（ポイント/ビルボード/テキスト用）。地物はアンカーを中心に回転しますが、ラインに沿うラベルでは各文字が自身の中心を軸に回転します。レイヤー内の地物ごとに異なる向きにできます。マテリアルの `rotation` を上書きします |
| `anchor` | `"center" \| "left" \| "right" \| "top" \| "bottom" \| "top-left" \| "top-right" \| "bottom-left" \| "bottom-right"` | ポイント/ビルボード/ラベルのどの部分を位置に置くか（ポイント/ビルボード/テキスト用）。マテリアルの `anchor`（[`anchor`](../../../three/material/text-material/#anchor) を参照）を上書きします |
| `offset` | `{ x: number, y: number }` | アンカー位置からのずれ。`x` は右、`y` は下向きで、テキストでは em 単位、ポイントとビルボードでは `size` と同じ単位です。マテリアルの `offset`（[`offset`](../../../three/material/text-material/#offset) を参照）を上書きします |
| `variableAnchors` | `{ anchor: Anchor, offset?: { x: number, y: number } }[]` | デクラッタリングが順に試すラベルの配置（テキスト地物用、オフセットは em 単位）。マテリアルの [`variableAnchors`](../../../three/material/text-material/#variableanchors) を上書きします |
| `textAlign` | `"left" \| "center" \| "right" \| "auto"` | 行の揃え方（テキスト地物用）。`"auto"` はラベルの `anchor` に従います。マテリアルの [`textAlign`](../../../three/material/text-material/#textalign) を上書きします |
| `outlineColor` | `Color` | アウトラインの色（テキスト地物用）、または SDF アイコンのハローの色（ビルボード地物用）。マテリアルの `outlineColor`（[テキスト](../../../three/material/text-material/#outlinecolor)、[ビルボード](../../../three/material/billboard-material/#outlinecolor)）を上書きします |
| `outlineOpacity` | `number` | アウトラインまたは SDF ハローの不透明度、範囲 0.0-1.0（テキスト/ビルボード地物用）。マテリアルの `outlineOpacity`（[テキスト](../../../three/material/text-material/#outlineopacity)、[ビルボード](../../../three/material/billboard-material/#outlineopacity)）を上書きします |
| `outlineWidth` | `number` | アウトラインの太さ、1/64 em 単位（テキスト地物用）、または SDF ハローの幅、画面ピクセル単位（ビルボード地物用）。マテリアルの `outlineWidth`（[テキスト](../../../three/material/text-material/#outlinewidth)、[ビルボード](../../../three/material/billboard-material/#outlinewidth)）を上書きします |
| `outlineBlur` | `number` | アウトラインをぼかす幅、1/64 em 単位（テキスト地物用）または画面ピクセル単位（ビルボード地物用）。マテリアルの `outlineBlur`（[テキスト](../../../three/material/text-material/#outlineblur)、[ビルボード](../../../three/material/billboard-material/#outlineblur)）を上書きします |
| `emissive` | `Color` | 発光色（バッチ化されたポリゴン/3D Tiles モデル/ポイント/ビルボード/テキスト用。batch/feature id を持たないモデルでは無視されます）。`emissiveIntensity` と組み合わせて Selective Bloom を駆動します。どちらも与えられていない地物はレイヤーのマテリアルの発光のままで、`emissive` だけを与えた地物は強度 1 で発光します。テキストではグリフの塗り部分のみが発光し、アウトラインと背景は発光しません |
| `emissiveIntensity` | `number` | 発光強度の乗数（バッチ化されたポリゴン/3D Tiles モデル/ポイント/ビルボード/テキスト用）。`emissiveIntensity` だけを与えた地物は黒に掛かるので、`0` で Bloom から外れます |
| `radius` | `number` | カーネル半径（スクリーンピクセル、ヒートマップの地物用）。負の値ではマテリアルの半径を使います。マテリアルの [`radius`](../../../three/material/heatmap-material/#radius) を上書きします |
| `weight` | `number` | ポイントが密度に加える量（ヒートマップの地物用）。マテリアルの [`weight`](../../../three/material/heatmap-material/#weight) を上書きします |
| `transition` | `EvaluatedTransition` | 同じ戻り値で返したプロパティのうち、新しい値へ移るもののタイミングをプロパティごとに指定します（ポリゴン/ポリライン/モデルの地物用）。[`Transition`](#transition-type) を参照 |

:::note
評価されたスタイルはレイヤーのデフォルトスタイルを上書きします。
:::

地物ごとの `facing` と `rotateWithCamera` は、MapLibre の `"auto"` のようには解決されません。それぞれ、マテリアルで決まった向きのうち自身に対応する側だけを置き換えます。そのため、ポイントラベルで `rotateWithCamera: false` だけを返すと、ラベルは `"upright"` のままカメラの方位に合わせて回転します。北を上にして地表に描くには、`facing: "flat"` も返してください。

**Example:**

```typescript
import { Color } from "@navaramap/three";

// 3D Tiles の建物を高さで色分け
layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(({ properties }) => {
    const measuredHeight = properties?.["height"] as number;

    const color = (() => {
      if (measuredHeight < 30) return new Color().setStyle("#00ff00");
      if (measuredHeight < 60) return new Color().setStyle("#ffff00");
      if (measuredHeight < 90) return new Color().setStyle("#ff00ff");
      return new Color().setStyle("#ff0000");
    })();

    return {
      color,
      show: measuredHeight >= 30, // 低い建物を非表示
    };
  });
});
```

```typescript
// GeoJSON ポリゴンにプロパティベースの押し出しを適用
layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(({ properties }) => {
    const height = (properties?.["height"] as number) ?? 0;
    const extrudedHeight = (properties?.["extrudedHeight"] as number) ?? 0;

    return {
      height,
      extrudedHeight,
    };
  });
});
```

```typescript
// MVT 地物をカテゴリプロパティで色分け
layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(({ properties }) => {
    const category = properties?.["category"] as string;

    const color = (() => {
      if (category === "A") return "#0000ff";
      if (category === "B") return "#00ff00";
      return "#ff0000";
    })();

    return {
      color: new Color().setStyle(color),
    };
  });
});
```

```typescript
// テキストラベルのフィルタリングとスタイリング
layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(({ properties }) => {
    const text = properties?.["name"] as string;

    return {
      text,
      show: !!text,
    };
  });
});
```

```typescript
// プロパティに基づいて地物ごとのビルボード画像を設定
layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(
    ({ properties }) => {
      const icon = properties?.["icon"] as string | undefined;
      // icon を持たない地物にはビルボードマテリアルのデフォルト url が適用される。
      // `image: null` は以前に設定した画像のクリアにもなる
      return { image: icon ? `/icons/${icon}.svg` : null };
    },
    { filters: ["icon"] },
  );
});
```

```typescript
// featureClick イベントで選択した地物をハイライト
let selectedId: string | undefined;

// クリックで地物を選択
view.on("featureClick", (info) => {
  selectedId = info?.properties?.["id"] as string;
  layer.forceUpdate(); // スタイルを再評価
});

// 選択状態に基づいて色を変更
layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(({ properties }) => {
    const id = properties?.["id"] as string;

    return {
      color: new Color().setHex(selectedId === id ? 0xff0000 : 0xffffff),
    };
  });
});
```

```typescript
// Selective Bloom でプロパティに応じて地物を発光させる
// （レイヤーのマテリアルの `effectIds` に bloom エフェクトを指定しておくこと）
layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(
    ({ properties }) => ({
      emissive: new Color().setStyle("#7fd0ff"),
      emissiveIntensity: (properties?.["glow"] as number) ?? 0,
    }),
    { filters: ["glow"] },
  );
});
```

```typescript
// クリックした建物を 300 ms かけて立ち上げる
let selectedId: string | undefined;

view.on("featureClick", (info) => {
  selectedId = info?.properties?.["id"] as string;
  layer.forceUpdate();
});

layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(
    ({ properties }) => ({
      extrudedHeight: properties?.["id"] === selectedId ? 200 : 50,
      transition: { extrudedHeight: { duration: 300, easing: "cubic-out" } },
    }),
    { filters: ["id"] },
  );
});
```

## EvaluatedValue Type

`evaluate()` コールバックから返すことができる型の定義：

```typescript
type EvaluatedValue = {
  /** 地物の色 */
  color?: Color;
  /** 地物の表示/非表示 */
  show?: boolean;
  /** ポリゴンの押し出し高さ（メートル） */
  extrudedHeight?: number;
  /** 地物の高さ（メートル） */
  height?: number;
  /** ラベルテキストの内容 */
  text?: string;
  /** ライン幅（ピクセル、ポリライン地物用） */
  width?: number;
  /** 線の縁をこのピクセル数だけぼかします（ポリライン地物用）。
   * マテリアルの `blur` を上書きします */
  blur?: number;
  /** ポイント/テキストサイズ（メートルまたはピクセル、ポイント/テキスト地物用） */
  size?: number;
  /** 文字間に追加する間隔（em 単位、テキスト地物用）。マテリアルの
   * `letterSpacing` を上書きします */
  letterSpacing?: number;
  /** 地物の不透明度、範囲 0.0-1.0（ポリゴン/ポイント/ビルボード/モデル/テキスト用） */
  opacity?: number;
  /** デクラッターの配置優先度。値が大きいほど重なりの競合に勝ちます
   * （`declutter` が有効なポイント/ビルボード/テキスト用）。レイヤーの
   * `declutterPriority` を上書きします */
  declutterPriority?: number;
  /** 画像の URL（ビルボード地物用）。個別の URL ごとに一度だけ読み込まれ、
   * レイヤーのテクスチャアトラスにパックされます。`null` は以前に設定した
   * 地物ごとの画像をクリアし、ビルボードマテリアルのデフォルト url に戻します */
  image?: string | null;
  /** ビルボードマテリアルの `sprite` にあるアイコンの名前。`image` の代わりに
   * 描画されます。`null` は以前に設定した地物ごとのアイコンをクリアします */
  icon?: string | null;
  /** ポイント、ビルボード、ラベルを画面と同じ平面に表示する（"upright"）か、
   * 地球表面に寝かせる（"flat"）か（ポイント/ビルボード/テキスト用）。
   * マテリアルの facing 設定を上書きします */
  facing?: "upright" | "flat";
  /** ポイント、ビルボード、ラベルをカメラに合わせて回転させる（`true`）か、
   * 地図に合わせて回転させる（`false`）か（ポイント/ビルボード/テキスト用）。
   * ライン沿いでは、`false` でラベルがラインに沿います */
  rotateWithCamera?: boolean;
  /** ラベルをライン沿いに文字ごとに配置するか
   * （ライン沿いに配置したテキスト用） */
  spreadGlyphs?: boolean;
  /** 平面内の回転角。単位は度で、正面から見て時計回り
   * （ポイント/ビルボード/テキスト用）。ラインに沿うラベルでは各文字が
   * 自身の中心を軸に回転します */
  rotation?: number;
  /** ポイント/ビルボード/ラベルのどの部分を位置に置くか
   * （ポイント/ビルボード/テキスト用）。マテリアルの `anchor` を上書きします */
  anchor?:
    | "center"
    | "left"
    | "right"
    | "top"
    | "bottom"
    | "top-left"
    | "top-right"
    | "bottom-left"
    | "bottom-right";
  /** アンカー位置からのずれ。`x` は右、`y` は下向きで、テキストでは em 単位、
   * ポイントとビルボードでは `size` と同じ単位。マテリアルの `offset` を上書きします */
  offset?: { x: number; y: number };
  /** デクラッタリングが順に試す配置（テキスト用、オフセットは em 単位）。
   * マテリアルの `variableAnchors` を上書きします */
  variableAnchors?: {
    anchor: NonNullable<EvaluatedValue["anchor"]>;
    offset?: { x: number; y: number };
  }[];
  /** 行の揃え方（テキスト用）。`"auto"` は `anchor` に従います。
   * マテリアルの `textAlign` を上書きします */
  textAlign?: "left" | "center" | "right" | "auto";
  /** アウトラインの色（テキスト用）、または SDF ハローの色（ビルボード用）。
   * マテリアルの `outlineColor` を上書きします */
  outlineColor?: Color;
  /** アウトラインまたは SDF ハローの不透明度、範囲 0.0-1.0（テキスト/ビルボード用）。
   * マテリアルの `outlineOpacity` を上書きします */
  outlineOpacity?: number;
  /** アウトラインの太さ、1/64 em 単位（テキスト用）、または SDF ハローの幅、
   * 画面ピクセル単位（ビルボード用）。マテリアルの `outlineWidth` を上書きします */
  outlineWidth?: number;
  /** アウトラインをぼかす幅、1/64 em 単位（テキスト用）または画面ピクセル単位
   * （ビルボード用）。マテリアルの `outlineBlur` を上書きします */
  outlineBlur?: number;
  /** 発光色（バッチ化されたポリゴン/3D Tiles モデル/ポイント/ビルボード/
   * テキスト用。batch/feature id を持たないモデルでは無視されます）。
   * `emissiveIntensity` と組み合わせて Selective Bloom を駆動します。
   * テキストではグリフの塗り部分のみが発光します */
  emissive?: Color;
  /** 発光強度の乗数（バッチ化されたポリゴン/3D Tiles モデル/ポイント/
   * ビルボード/テキスト用） */
  emissiveIntensity?: number;
  /** このポイントのカーネル半径（スクリーンピクセル、ヒートマップ用）。
   * マテリアルの `radius` を上書きします。負の値ではマテリアルの値に従います */
  radius?: number;
  /** このポイントが密度に加える量（ヒートマップ用）。マテリアルの
   * `weight` を上書きします */
  weight?: number;
};
```

:::tip[推奨]
`evaluate()` は変更したいプロパティのみを返してください。すべてのプロパティはオプショナルです。
:::

## Transition Type :since[0.3.2]

`evaluate()` コールバックから返したプロパティが、地物の表示している値から新しい値へどう移るかを表します。2 つの値は GPU で補間されるので、動く地物がいくつあっても、実行中の transition に評価のコストはかかりません。

```typescript
type Transition = {
  /** 補間にかける時間（ミリ秒） */
  duration: number;
  /** 評価から補間の開始までの時間（ミリ秒）。デフォルト 0 */
  delay?: number;
  /** 補間の曲線。デフォルト "linear" */
  easing?:
    | "linear"
    | "quad-in"
    | "quad-out"
    | "quad-in-out"
    | "cubic-in"
    | "cubic-out"
    | "cubic-in-out";
};

type TransitionableProperty =
  | "color"
  | "opacity"
  | "show"
  | "height"
  | "extrudedHeight"
  | "width"
  | "emissive"
  | "emissiveIntensity";

type PropertyTransition<K extends TransitionableProperty> = Transition & {
  /** 地物が現れるときの補間の開始値。既定値はレイヤーが地物を描く値 */
  enter?: EvaluatedValue[K];
  /** 評価のたびに使う補間の開始値 */
  from?: EvaluatedValue[K];
};

type EvaluatedTransition = {
  [K in TransitionableProperty]?: PropertyTransition<K>;
};
```

`transition` は、戻り値のプロパティのうち新しい値へ移るものに、プロパティごとのタイミングを指定します。タイミングのないプロパティと、地物が補間できないプロパティは即座に反映されます。

| プロパティ          | ポリゴン | ポリライン | 3D Tiles と glTF モデル | ポイント、ビルボード | テキスト |
| ------------------- | -------- | ---------- | ----------------------- | -------------------- | -------- |
| `color`             | ✅       | ✅         | ✅                      | ✅                   | ✅       |
| `opacity`           | ✅       | ✅         | ✅                      | ✅                   | ✅       |
| `show`              | ✅       | ✅         | ✅                      | ❌                   | ❌       |
| `height`            | ✅       | ✅         | ❌                      | ❌                   | ❌       |
| `extrudedHeight`    | ✅       | ❌         | ❌                      | ❌                   | ❌       |
| `width`             | ❌       | ✅         | ❌                      | ❌                   | ❌       |
| `emissive`          | ✅       | ❌         | ✅                      | ✅                   | ✅       |
| `emissiveIntensity` | ✅       | ❌         | ✅                      | ✅                   | ✅       |

モデルで補間されるのは、頂点ごと（`_BATCHID`、glTF の頂点の feature ID）または feature ID テクスチャ（`EXT_mesh_features`）で地物を識別するメッシュです。地物 ID を持たないメッシュの値は即座に反映されます。ポイントとビルボードは `show`、`size`、`height` などの配置に関わる値から配置とデクラッタを決めるため、これらの値は即座に反映されます。フェードイン・フェードアウトには `opacity` にタイミングを指定します。これらのマテリアルは発光を「地物の色 + 発光色」に強度を掛けて描くため、入場する `emissive` は地物の色を含まない発光色と強度から始まります。`emissive` も `emissiveIntensity` も持たない地物はレイヤーの発光で描かれるため、その `emissive` はレイヤーの発光色（結果に `emissiveIntensity` がなければレイヤーの強度を掛けた値）から、`emissiveIntensity` はレイヤーの強度から補間されます。`emissiveIntensity` だけを与えた場合は黒に掛かります。ポリゴンとモデルの Bloom は地物の色にレイヤーの強度を掛けた項も加えますが、開始値にはこの項が含まれません。テキストも同じ値を補間し、同じ理由で `show`、`text`、`size` などの配置に関わる値は即座に反映されます。フォントの読み込み中や、文字列が空または空白だけのときなど、何も描いていないラベルは、その間に始まった transition を保留し、それぞれをラベルが描かれた時点に始まったものとして、各自の `delay` の後に再生します。レイヤーのイベントもその時点から数えます。

- **開始**: 1 回の `evaluate()` 呼び出しの transition は、すべて呼び出しが反映された時点に `delay` を足した時刻に始まります。負の `delay` を指定すると、補間は途中から始まります。
- **変わらない値**: すでに向かっている値と同じ値に評価されたプロパティは何も始めません。そのため `layer.forceUpdate()` は、値の変わらない地物の実行中の transition に影響しません。
- **割り込み**: 補間の途中で再び変わったプロパティは、その途中の値から始まります。
- **現れる地物**: 地物は、いずれかのプロパティの最初の値を受け取るとき、`show` が true に変わるとき、別のズームレベルのタイルに隠されていたタイルが再び表示されるときに現れます。このとき timing を持つプロパティは `enter` の値から移ります。`enter` の既定値は、レイヤーがその地物を描く値です。`extrudedHeight` に timing を付けると、建物はタイルが現れたときにレイヤーの `extrudedHeight` から立ち上がります。`enter` の値が新しい値と同じプロパティと、非表示のまま現れる地物の値は、即座に反映されます。
- **非表示の地物**: 非表示のまま変わらない地物の値はすべて即座に反映されます。そのため、再び表示した地物が、非表示の間に始まった transition を再生することはありません。表示するときにフェードインさせるには、`opacity` の `enter` に 0 を指定します。
- **`from`**: 評価のたびに使う開始値を指定します。表示している値や `enter` の値の代わりに使われ、新しい値がすでに向かっている値と同じでも transition が始まります。独自のタイムラインを持つアプリケーション向けです。`delay` をタイムラインの時刻から計算すれば、シークの後も含めて、評価のたびに transition がタイムライン上の位置に置かれます。
- **`show`**: 補間の間、地物は表示されたままです。表示に変わるときは補間の開始時に表示され、非表示に変わるときは補間の終了時に非表示になります。
- **`width`**: 両方の幅が指定されているときに補間されます。マテリアルの幅への変更、またはマテリアルの幅からの変更は、補間の開始時に切り替わります。
- **ドレープしたレイヤー**: `clampToGround` で描画するレイヤーは、transition の実行中、毎フレーム地物を地形のテクスチャに描き直します。
- **イベント**: レイヤーは、最初の transition が `delay` の後に補間を始めると [`transitionStart`](../desc-types/#transitionstart) を、最後の 1 つが終わると [`transitionEnd`](../desc-types/#transitionend) を発火します。その間ビューは毎フレーム描画し、transition が `delay` を待っている間は描画しません。モデルの地物は glTF マテリアルごとに別々に補間されるため、マテリアルごとの transition が時間的に重ならないときは、別々のタイルと同じく、それぞれについてイベントの組が発火します。

曲線は関数 `ease(easing, t)` としても使えます。`t` は線形の進み具合（0〜1 にクランプ）です。独自のタイムラインを一時停止するアプリケーションは、これで transition が表示している値を計算します。

**例:**

```typescript
// タイルが現れたときに、各建物をレイヤーの extrudedHeight から立ち上げる
layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(
    ({ properties }) => ({
      extrudedHeight: properties?.["height"] as number,
      transition: { extrudedHeight: { duration: 1000, easing: "cubic-out" } },
    }),
    { filters: ["height"] },
  );
});
```

```typescript
// 地物が現れたときにフェードインし、カテゴリーを非表示にしたらフェードアウトし、
// 表示に戻したら再びフェードインする
const hidden = new Set<string>();

layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(
    ({ properties }) => {
      const visible = !hidden.has(properties?.["category"] as string);
      return {
        show: visible,
        opacity: visible ? 1 : 0,
        transition: {
          show: { duration: 250, easing: "quad-out" },
          opacity: { duration: 250, easing: "quad-out", enter: 0 },
        },
      };
    },
    { filters: ["category"] },
  );
});
```

```typescript
import { ease } from "@navaramap/three";

// アプリケーションが持つタイムライン上で、各建物を建築年に立ち上げる
const FIRST_YEAR = 1900;
const MS_PER_YEAR = 100;
const RISE_MS = 1000;
let playing = true;
let startedAt = performance.now();
let pausedAt = 0;
// タイムライン上の経過時間（ミリ秒）
const timelineNow = () => (playing ? performance.now() - startedAt : pausedAt);

layer.on("featureUpdated", ({ evaluator }) => {
  const now = timelineNow();
  evaluator.evaluate(
    ({ properties }) => {
      const height = properties?.["height"] as number;
      const year = properties?.["year"] as number;
      // 建物が立ち上がり始めるまでの時間（ミリ秒）
      const delay = (year - FIRST_YEAR) * MS_PER_YEAR - RISE_MS - now;
      if (!playing) {
        // transition が今表示している値で止める
        return {
          show: delay <= 0,
          extrudedHeight: height * ease("quad-out", -delay / RISE_MS),
        };
      }
      return {
        show: true,
        extrudedHeight: height,
        transition: {
          show: { duration: RISE_MS, delay, from: false },
          extrudedHeight: {
            duration: RISE_MS,
            delay,
            easing: "quad-out",
            from: 0,
          },
        },
      };
    },
    { filters: ["year", "height"] },
  );
});

const pause = () => {
  pausedAt = timelineNow();
  playing = false;
  layer.forceUpdate();
};

const resume = () => {
  startedAt = performance.now() - pausedAt;
  playing = true;
  layer.forceUpdate();
};
```
