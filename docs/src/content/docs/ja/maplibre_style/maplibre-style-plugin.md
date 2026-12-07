---
title: Usage
description: Navara の 3D 地球儀上で MapLibre Style 仕様を解析してレンダリング
sidebar:
  order: 2
---

## 概要

`MapLibreStylePlugin` は [MapLibre Style](https://maplibre.org/maplibre-style-spec/) JSON 仕様を解析し、そのソースとレイヤーを Navara のレイヤー操作に変換します。これにより、既存の MapLibre GL JS スタイルを最小限の変更で Navara の 3D 地球儀上にレンダリングできます。

## 基本的な使い方

MapLibre Style JSON をプラグインに渡し、`view.init()` の前に追加します：

```typescript
import ThreeView from "@navaramap/three";
import { MapLibreStylePlugin } from "@navaramap/maplibre-style";
import style from "./style.json";

const view = new ThreeView({ container });
view.addPlugin(new MapLibreStylePlugin(style));
await view.init();

// データソースをクレジット表示
view.attribution?.add([
  {
    attribution: "© OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright",
  },
]);
```

### URL から読み込む

静的な JSON ではなく、リモート URL からスタイルを読み込みます：

```typescript
import ThreeView from "@navaramap/three";
import { MapLibreStylePlugin } from "@navaramap/maplibre-style";

const view = new ThreeView({ container });
const styleUrl = "https://example.com/style.json";
view.addPlugin(new MapLibreStylePlugin(styleUrl));
await view.init();
```

プラグインは初期化中にスタイルを取得して解析します。

## 高度な使い方

### フォント設定を使用する

シンボルレイヤーからテキストラベルをレンダリングするには、フォントを事前に読み込み、スタイルオーバーライドとして渡します：

```typescript
import { MapLibreStylePlugin, fetchFontStyleOverrides } from "@navaramap/maplibre-style";

const fontOverrides = await fetchFontStyleOverrides(
  "Open Sans",
  "https://fonts.googleapis.com/css2?family=Open+Sans:wght@600&display=swap",
);

const plugin = new MapLibreStylePlugin(style, {
  overrides: fontOverrides,
});
view.addPlugin(plugin);
await view.init();
```

複数のフォントの場合：

```typescript
import { MapLibreStylePlugin, fetchFontStyleOverrides } from "@navaramap/maplibre-style";

const [openSans, roboto] = await Promise.all([
  fetchFontStyleOverrides("Open Sans", googleFontsUrl1),
  fetchFontStyleOverrides("Roboto", googleFontsUrl2),
]);

const plugin = new MapLibreStylePlugin(style, {
  overrides: {
    "font-faces": {
      ...openSans["font-faces"],
      ...roboto["font-faces"],
    },
  },
});
view.addPlugin(plugin);
await view.init();
```

### スタイルオーバーライド

スタイルオーバーライドを使用すると、元のスタイル JSON を編集せずにテキストレンダリング用のフォントフェイスを追加できます：

```typescript
const plugin = new MapLibreStylePlugin(style, {
  overrides: {
    // テキストレンダリング用の font-faces を追加
    "font-faces": {
      "Open Sans": [
        {
          url: "https://fonts.gstatic.com/.../opensans.woff2",
          "unicode-range": "U+0-7F",
        },
      ],
    },
  },
});
```

**注:** 現在、`font-faces` オーバーライドのみがサポートされています。他のプロパティ（`layers` や `sources` など）はマージされません。

### fill レイヤーと line レイヤーにモデルを配置する

`metadata` に `navara:trees` キーまたは `navara:scatter` キーを持つ `fill` レイヤーは、ポリゴンの内側に 3D モデルも配置します。`navara:trees` は森に、`navara:scatter` はそれ以外のモデル（岩、ベンチ、街灯など）に使います。1 つのレイヤーに両方を指定できます。これらのキーのいずれかを持つ `line` レイヤーは、`spacing` と `offsets` に従ってラインに沿って列状にモデルを配置します。スタイルレイヤー自体と同じく、`fill` レイヤーはソースレイヤーのポリゴンだけを、`line` レイヤーはラインだけを使います。ソースレイヤー内のポイントフィーチャーにはモデルを配置しません。MapLibre GL JS は `metadata` を無視するため、同じスタイルは MapLibre では平らな塗りとして表示されます。

```json
{
  "id": "wood",
  "type": "fill",
  "source": "openmaptiles",
  "source-layer": "landcover",
  "filter": ["==", ["get", "class"], "wood"],
  "paint": { "fill-color": "#3f6b3a" },
  "metadata": {
    "navara:trees": {
      "url": "https://example.com/models/broadleaf.glb",
      "density": 300,
      "size": 14
    },
    "navara:scatter": {
      "url": "https://example.com/models/rock.glb",
      "density": 5
    }
  }
}
```

`line` レイヤーでは、同じキーで道路沿いにモデルを並べます：

```json
{
  "id": "street",
  "type": "line",
  "source": "openmaptiles",
  "source-layer": "transportation",
  "filter": ["==", ["get", "class"], "minor"],
  "paint": { "line-color": "#ffffff" },
  "metadata": {
    "navara:trees": {
      "url": "https://example.com/models/broadleaf.glb",
      "spacing": 12,
      "offsets": [-8, 8]
    }
  }
}
```

モデルにはレイヤーの `filter`（ズームに依存するフィルターを含む）が適用され、レイヤーの `paint` プロパティは適用されません。塗りは木の下に描画され続けるため、木がまばらな場所では `fill-color` が樹冠の色として見えます。`@navaramap/three` の `treeCanopyColor(url)` は、モデルを上から見た色を返します。この色は木の色相に合いますが、ライティング後の明るさには合いません。

それぞれの値は [`scatter`](../../../three/material/scatter-material/#properties) マテリアルのフィールドを持つオブジェクトで、`navara:trees` は [`trees`](../../../three/material/trees-material/) マテリアルのデフォルトを使います：

| フィールド | 型 | デフォルト | 説明 |
|-------|------|---------|-------------|
| `url` | `string` | — | glTF モデルの URL。Y 軸が上、単位はメートル、原点は地面に接する点。`models` がない場合は必須です。 |
| `models` | `{ url: string; weight?: number; values?: string[]; size?: number; sizeVariation?: number }[]` | — | 混ぜて配置するモデル。各インスタンスは重み（デフォルト `1`）の比率でいずれか 1 つのモデルを描画します。インスタンスのモデルはどのタイルでも再読み込みしても変わりません。`values` はそのモデルを配置するフィーチャーの `modelProperty` の値の一覧です（省略時はすべてのフィーチャー）。`size` と `sizeVariation` はそのモデルについてレイヤーの値の代わりに使われます。`url` の代わりに使われます。 |
| `modelProperty` | `string` | — | `models` の中から選ぶためのフィーチャーのプロパティ。数値は最短の 10 進表記（`3`、`2.5`）、真偽値は `true` または `false` として照合します。どのモデルにも値が一致しないフィーチャーにはインスタンスが配置されません。 |
| `density` | `number` | `300` | ポリゴン内の 1 ヘクタールあたりのインスタンス数。 |
| `spacing` | `number` | — | ラインに沿ったインスタンスの間隔（メートル）。指定しない場合、ラインにはモデルを描画しません。 |
| `offsets` | `number[]` | `[0]` | ラインの横に並べる列の距離（メートル）。正の値はラインの進行方向の右側、負の値は左側です。 |
| `heading` | `number` | — | すべてのモデルの向き（度、時計回り）。北から測ります（ラインに沿った配置ではラインの進行方向から測り、左側の列は半回転します）。省略時はモデルごとにランダムな向き。 |
| `size` | `number` | 木は `12`、それ以外はモデルの元の高さ | 高さ（メートル）。 |
| `sizeVariation` | `number` | 木は `0.3`、それ以外は `0` | `size` を中心とした高さのばらつき（割合）。 |
| `maxPerTile` | `number` | `4096` | 1 タイルが描画するインスタンスの最大数。カメラから遠いタイルは均等に間引いたインスタンスを描画します。 |
| `height` | `number` | `0` | 地面からの高さ（メートル）。 |
| `wind` | `number` | `0` | モデルの先端が風で揺れる幅（モデルの高さに対する割合）。風は東に向かって吹きます。モデルはビューがフレームを描画している間だけ揺れます（例: `animation: true`）。 |
| `impostor` | `boolean` | 木は `true`、それ以外は `false` | 小さなインスタンスをモデルの画像として描画します。 |
| `dither` | `boolean` | `true` | インスタンスをディザパターンでフェードさせます。`false` にすると一度に切り替わります。 |
| `quality` | `"low" \| "medium" \| "high" \| "ultra"` | `"ultra"` | モデルが速度と引き換えに犠牲にする詳細さ（[`quality`](../../three/material/scatter-material/#quality)）。それ以外の値は警告とともに無視されます。 |
| `clampToGround` | `boolean` | `true` | モデルを地形の上に配置します。 |
| `color` | `string` | `"#ffffff"` | モデルの色に乗算する CSS カラー。 |
| `castShadow` | `boolean` | `false` | モデルが影を落とします。 |
| `receiveShadow` | `boolean` | `false` | モデルが影を受けます。 |
| `lit` | `boolean` | `undefined` | モデルマテリアルの `lit` と同じです。 |

要件：

- レイヤーが `fill` レイヤーであること。
- レイヤーのソースが `vector` ソースであること。

要件を満たさない場合や `url` と `models` のどちらもない場合、プラグインは警告を出し、モデルを追加しません。名前が不明なフィールドや型が違うフィールドにも警告を出し、そのフィールドを無視します。

## 完全な例

```typescript
import ThreeView from "@navaramap/three";
import { DefaultPlugin } from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";
import {
  MapLibreStylePlugin,
  fetchFontStyleOverrides,
} from "@navaramap/maplibre-style";

// フォントを読み込む
const fontOverrides = await fetchFontStyleOverrides(
  "Open Sans",
  "https://fonts.googleapis.com/css2?family=Open+Sans:wght@600&display=swap",
);

// スタイルを読み込む
const style = await fetch("https://example.com/style.json").then(r => r.json());

// プラグインを作成
const view = new ThreeView({ container });
const tileJsonPlugin = new TileJsonPlugin();
const maplibrePlugin = new MapLibreStylePlugin(style, {
  overrides: fontOverrides,
  tileJsonPlugin,
});

// プラグインを追加
view.addPlugin(new DefaultPlugin());
view.addPlugin(tileJsonPlugin);
view.addPlugin(maplibrePlugin);

await view.init();

// アトリビューションを追加
view.attribution?.add([
  {
    attribution: "© OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright",
  },
]);
```

## コンストラクタ

```typescript
new MapLibreStylePlugin(
  styleOrUrl: StyleSpecification | string,
  options?: MapLibreStylePluginOptions
)
```

新しい MapLibre Style プラグインインスタンスを作成します。

### パラメータ

| パラメータ | 型 | 説明 |
|-----------|------|-------------|
| `styleOrUrl` | `StyleSpecification \| string` | MapLibre Style JSON オブジェクトまたは取得元の URL |
| `options` | `MapLibreStylePluginOptions` | オプション設定 |

### オプション

```typescript
type MapLibreStylePluginOptions = {
  overrides?: Partial<StyleSpecification>;
  tileJsonPlugin?: TileJsonPlugin;
  forceMapLibreFov?: boolean;
};
```

| オプション | 型 | デフォルト | 説明 |
|--------|------|---------|-------------|
| `overrides` | `Partial<StyleSpecification>` | `undefined` | 部分的なスタイルオーバーライド。現在、プラグインがマージするのは `font-faces` のみです。 |
| `tileJsonPlugin` | `TileJsonPlugin` | `undefined` | カスタム TileJsonPlugin インスタンス。提供されない場合、新しいものが作成され内部で管理されます。 |
| `forceMapLibreFov` | `boolean` | `false` | `true` の場合、カメラ計算に MapLibre の固定 FOV（~36.87°）を強制適用します。`false` または `undefined` の場合、Navara のデフォルト FOV を使用します。 |

### 例

```typescript
import { MapLibreStylePlugin } from "@navaramap/maplibre-style";

// スタイルオブジェクトを使用
const plugin = new MapLibreStylePlugin(styleJson);

// スタイル URL を使用
const plugin = new MapLibreStylePlugin("https://example.com/style.json");

// オプション付き
const plugin = new MapLibreStylePlugin(styleJson, {
  overrides: await fetchFontStyleOverrides("Open Sans", cssUrl),
});
```

## メソッド

### setPaintProperty() :since[0.3.2]

```typescript
setPaintProperty(layerId: string, name: string, value: unknown): void
```

スタイルレイヤーの paint プロパティを設定します。MapLibre の `map.setPaintProperty` と同じ働きです。`value` にはスタイルと同じく値か式を渡します。`null` または `undefined` を渡すと既定値に戻ります。`fill-color-transition` のように名前が `-transition` で終わるときは、そのプロパティの以後の変更のタイミングを設定します。今と同じ値を設定しても何も変わりません。存在しないレイヤー、レイヤーの種類にないプロパティ、不正な値は警告を出し、何も変えません。

次のプロパティに新しい値を設定すると、レイヤーが表示している値から新しい値へ `cubic-in-out` の曲線で補間します。時間はそのプロパティの `-transition`、なければスタイルのルートの `transition`（既定は 300 ms、遅延なし）に従います。補間中に新しいタイルやズームで現れた地物は、同じ時点の値で表示されます。

| レイヤー         | 補間するプロパティ                                                                                        |
| ---------------- | --------------------------------------------------------------------------------------------------------- |
| `fill`           | `fill-color`、`fill-opacity`                                                                              |
| `fill-extrusion` | `fill-extrusion-color`、`fill-extrusion-opacity`、`fill-extrusion-base`、`fill-extrusion-height`          |
| `line`           | `line-color`、`line-opacity`、`line-width`                                                                |
| `circle`         | `circle-color`、`circle-opacity`                                                                          |
| `symbol`         | `text-color`、`text-opacity`、`icon-color`、`icon-opacity`                                                |

そのほかの paint プロパティ、`raster`、`background`、`hillshade`、`color-relief` レイヤーのすべてのプロパティ、地物のデータを読む値（`["get", ...]`、`["id"]` など）への変更とそうした値からの変更は、すぐに反映されます。`fill`、`fill-extrusion`、`line`、`circle`、`symbol` レイヤーに新しい値を設定すると、レイヤーの読み込み済みの地物をすべて 1 回評価し直します。

maplibre-gl-js と補間が異なる点は次のとおりです。

- 同じプロパティの補間中に変更すると、その時点で表示している値から補間を始めます。maplibre-gl-js は、動き続ける前の補間から始めます。
- 地物のデータを読む値からの変更はすぐに反映されます。maplibre-gl-js は、補間が終わるはずの時点まで古い値を表示し続けます。
- 色はリニア RGB で補間します。maplibre-gl-js は sRGB の値で補間するので、補間の途中の色は maplibre-gl-js より明るくなります。
- 変更には、それより前に設定した `-transition` が使われます。maplibre-gl-js は、次のフレームまでに後から設定したものも使います。
- 色のアルファとレイヤーの不透明度のプロパティは、1 つの不透明度になります。両方を同時に異なるタイミングで変えると、不透明度は最後に終わるタイミングに従います。

```typescript
plugin.setPaintProperty("water", "fill-color-transition", { duration: 1000 });
plugin.setPaintProperty("water", "fill-color", "#3366ff");
```

### dispose()

```typescript
dispose(): void
```

プラグインが削除されたときにすべてのリソースをクリーンアップします。イベントリスナーを削除し、レイヤー/ソースを削除し、子プラグインを破棄します。メモリリークを防ぐために、プラグインを削除する際にこのメソッドを呼び出してください。

`dispose()` を呼び出した後、プラグインインスタンスは再利用すべきではありません。

```typescript
plugin.dispose();
```

## ヘルパー関数

### fetchFontStyleOverrides()

```typescript
async function fetchFontStyleOverrides(
  familyName: string,
  cssUrl: string | string[]
): Promise<Partial<StyleSpecification>>
```

CSS URL（例：Google Fonts）からフォントファイルを取得し、`font-faces` 設定を含むスタイルオーバーライドを返します。

#### パラメータ

| パラメータ | 型 | 説明 |
|-----------|------|-------------|
| `familyName` | `string` | 登録するフォントファミリー名（例："Open Sans"） |
| `cssUrl` | `string \| string[]` | フォントを取得する CSS URL |

#### 戻り値

`Promise<Partial<StyleSpecification>>` - `font-faces` フィールドが設定されたスタイルオーバーライド。

#### 例

```typescript
import { fetchFontStyleOverrides } from "@navaramap/maplibre-style";

const overrides = await fetchFontStyleOverrides(
  "Open Sans",
  "https://fonts.googleapis.com/css2?family=Open+Sans:wght@600&display=swap"
);

const plugin = new MapLibreStylePlugin(style, { overrides });
```

### fontFamilyToStyleOverrides()

```typescript
function fontFamilyToStyleOverrides(
  fontFamilies: FontFamily[]
): Partial<StyleSpecification>
```

Navara の `FontFamily` オブジェクトを MapLibre Style の `font-faces` 形式に変換します。

#### パラメータ

| パラメータ | 型 | 説明 |
|-----------|------|-------------|
| `fontFamilies` | `FontFamily[]` | 変換する FontFamily オブジェクトの配列 |

#### 戻り値

`Partial<StyleSpecification>` - `font-faces` フィールドを含むスタイルオーバーライド。

#### 例

```typescript
import { fetchFontFamilyFromCss } from "@navaramap/three";
import { fontFamilyToStyleOverrides } from "@navaramap/maplibre-style";

const openSans = await fetchFontFamilyFromCss(
  "Open Sans",
  "https://fonts.googleapis.com/css2?family=Open+Sans:wght@600&display=swap"
);

const roboto = await fetchFontFamilyFromCss(
  "Roboto",
  "https://fonts.googleapis.com/css2?family=Roboto:wght@400&display=swap"
);

const overrides = fontFamilyToStyleOverrides([openSans, roboto]);
const plugin = new MapLibreStylePlugin(style, { overrides });
```

### convertFontFacesToFontFamilies()

```typescript
function convertFontFacesToFontFamilies(
  fontFaces: FontFacesSpecification
): FontFamily[]
```

MapLibre Style の `font-faces` を Navara の `FontFamily` オブジェクトに変換します。既存のスタイルからフォントを抽出するのに便利です。

#### パラメータ

| パラメータ | 型 | 説明 |
|-----------|------|-------------|
| `fontFaces` | `FontFacesSpecification` | MapLibre Style の font-faces オブジェクト |

#### 戻り値

`FontFamily[]` - Navara FontFamily オブジェクトの配列。

#### 例

```typescript
import { convertFontFacesToFontFamilies } from "@navaramap/maplibre-style";

// スタイルからフォントを抽出
const fontFamilies = convertFontFacesToFontFamilies(style["font-faces"]);

// フォントを手動で登録
for (const family of fontFamilies) {
  view.addFontFamily(family);
}
```

## 型

### MapLibreStylePluginOptions

```typescript
type MapLibreStylePluginOptions = {
  overrides?: Partial<StyleSpecification>;
  tileJsonPlugin?: TileJsonPlugin;
};
```

`MapLibreStylePlugin` コンストラクタの設定オプション。

詳細は [コンストラクタオプション](#オプション) を参照してください。

### StyleSpecification

`@maplibre/maplibre-gl-style-spec` で定義されています。完全なスキーマについては [MapLibre Style Specification](https://maplibre.org/maplibre-style-spec/) を参照してください。

### FontFacesSpecification

`StyleSpecification` の一部で、テキストレンダリング用のフォントファイルを定義します：

```typescript
type FontFacesSpecification = {
  [familyName: string]:
    | FontFaceSpecification
    | FontFaceSpecification[];
};

type FontFaceSpecification = {
  url: string;
  "unicode-range"?: string | string[];
};
```

#### 例

```json
{
  "font-faces": {
    "Open Sans": [
      {
        "url": "https://fonts.gstatic.com/.../opensans-regular.woff2",
        "unicode-range": "U+0-7F"
      },
      {
        "url": "https://fonts.gstatic.com/.../opensans-japanese.woff2",
        "unicode-range": "U+3040-309F, U+30A0-30FF"
      }
    ]
  }
}
```

## ライフサイクル

プラグインは標準的な Navara プラグインライフサイクルに従います：

1. **構築** - `new MapLibreStylePlugin(style, options)`
2. **登録** - `view.addPlugin(plugin)` (`view.init()` の前)
3. **初期化** - `await view.init()` がプラグインの `init()` メソッドをトリガー
   - 必要に応じて URL からスタイルを取得
   - スタイルを解析して検証
   - `font-faces` からフォントを登録
   - 背景ハンドラーを初期化
   - ルートプロパティからカメラ位置を適用（center、zoom、pitch、bearing など）。MapLibre と同様に、スタイルで省略されたプロパティは現在のカメラの値を維持します（`center` が省略された場合はカメラ直下の地点）。どれも指定されていない場合、カメラは変更しません
   - すべてのソースとレイヤーを追加
   - zoom 変更検出を設定
4. **使用** - プラグインがアクティブになりスタイルを管理
5. **破棄** - `plugin.dispose()` がリソースをクリーンアップ

## 完全な例

```typescript
import ThreeView from "@navaramap/three";
import { DefaultPlugin } from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";
import {
  MapLibreStylePlugin,
  fetchFontStyleOverrides,
} from "@navaramap/maplibre-style";

// フォントを読み込む
const fontOverrides = await fetchFontStyleOverrides(
  "Open Sans",
  "https://fonts.googleapis.com/css2?family=Open+Sans:wght@600&display=swap",
);

// スタイルを読み込む
const style = await fetch("https://example.com/style.json").then(r => r.json());

// プラグインを作成
const view = new ThreeView({ container });
const tileJsonPlugin = new TileJsonPlugin();
const maplibrePlugin = new MapLibreStylePlugin(style, {
  overrides: fontOverrides,
  tileJsonPlugin,
});

// プラグインを追加
view.addPlugin(new DefaultPlugin());
view.addPlugin(tileJsonPlugin);
view.addPlugin(maplibrePlugin);

await view.init();

// アトリビューションを追加
view.attribution?.add([
  {
    attribution: "© OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright",
  },
]);
```

## 関連リソース

- [サポートされている機能](../supported-features/) - 完全な機能マトリックス
- [MapLibre Style Specification](https://maplibre.org/maplibre-style-spec/) - 公式仕様
