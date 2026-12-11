---
title: CZML の表示
description: CZMLPlugin によるラベル、ポイント、ビルボード、移動するポイントとモデル、浸水ポリゴン、高さ、ドレープ、半透明の形状の表示。
sidebar:
  order: 9
since: 0.3.2
---

## ラベル

CZML の `label` は、`"16pt Lucida Console"` のような CSS の `font` でフォントを指定します。プラグインはそこからサイズと最初のファミリーを読み取り、そのファミリーをラベルのレイヤーの [`font`](../../../three/material/text-material/#font) として使います。`load()` を呼び出す前に、その名前のフォントファミリーを [`view.addFontFamily()`](../../../three/api/threeview-functions/#addfontfamily) で登録してください。登録されていないファミリーはフォントファイルの URL として取得されるため、取得に失敗してコンソールに警告が出て、ラベルは描画されません。

```typescript
import { fetchFontFamilyFromCss } from "@navaramap/three";

// ドキュメントのラベルを描画するフォントを、ドキュメントが使っている
// ファミリー名で登録する
view.addFontFamily(
  await fetchFontFamilyFromCss(
    "Lucida Console",
    "https://fonts.googleapis.com/css2?family=Noto+Sans+JP",
  ),
);

const doc = await czml.load({ url: "https://example.com/routes.czml" });
```

CSS の `font` の太さとスタイルは適用されません。太さとスタイルは、登録したフォントファイルのものになります。`pixelOffset`、`horizontalOrigin`、`verticalOrigin` はラベルを位置のまわりに配置し、複数行のラベルの各行は `horizontalOrigin` の側に揃えられます。ラベルは declutter されず、重なったラベルはすべて描画されます。

## ポイントとビルボード

`point` は直径 `pixelSize` 画面ピクセルの円として、`billboard` は画面に正対した `image` として描画されます。相対 URI の `image` は、`load({ url })` に渡した URL を基準に解決されます。`load({ data })` の場合はページを基準に解決されます。data URI はそのまま使われます。

`scale` が 1 のとき、画像は元のピクセルサイズで描画されます。`pixelOffset`、`horizontalOrigin`、`verticalOrigin` はビルボードを位置のまわりに配置し、`rotation` は origin が位置に置く点を中心にビルボードを回転させます。`sizeInMeters` を持つ場合、画像の 1 ピクセルが 1 メートルになります。`width` と `height` には対応していません。ビルボードの縦横比は画像の縦横比のままです。ラベルと同じく、ポイントとビルボードは declutter されません。

## 移動するポイントとモデル

`position` が時刻つきの標本のリストになっているパケットは、その `point` か `model` を標本に沿って動かします。動かすのは [`sampledPositions`](../../../three_default_descs/motion-desc/sampled-position-motion-desc/) モーションで、描くのは [`points`](../../../three_default_descs/mesh-desc/instanced-point-mesh-desc/) メッシュと glTF ごとの [`gltfModels`](../../../three_default_descs/mesh-desc/instanced-gltf-model-mesh-desc/) メッシュです（[`CZMLDocument.motions`](../api/#motions) と [`CZMLDocument.meshes`](../api/#meshes)）。標本の間は直線で結ばれます（`LINEAR`、または同じ直線になる次数 1 の `LAGRANGE`）。最初の標本より前、最後の標本より後、`availability` の外では表示されません。移動するパケットはすべてドキュメントの時刻に合わせて GPU 上で動くので、数千のパケットが動くドキュメントでも、フレームごとに何かを評価し直すことなく再生できます。

`model` は `gltf`（ビルボードの `image` と同じように解決されます）から、`scale` の大きさで、`minimumPixelSize` より小さくならないように描かれ、`color` が掛けられます。`orientation.velocityReference` があると進む向きを向きます。orientation がないときは、正面（glTF の +Z）が東を向きます。ドキュメントの全モデルを別の glTF や別の色で描くには、`load()` の `model` オプションを使います。glTF を読み込めなかったモデルは、代わりに点で描かれます。`model` と `point` の両方を持つパケットはモデルで描かれます。

移動するポイントとモデルの `heightReference` は適用されず、標本の高さに置かれます。`color` の不透明度も適用されず、不透明で描かれます。位置が一定の `model` と、移動するラベルとビルボードは除外されます。

## 浸水ポリゴン

CZML として出力された浸水シミュレーションは、多くの場合、時間ステップごとに 1 組のポリゴンを持ちます。各パケットは `availability` と `holes` を持ち、`perPositionHeight` によって各位置の高さが水位になります。`extrudedHeight` も持つ場合は、その高さから水面までが埋められます。プラグインはこのようなドキュメントを時間ステップ 1 つずつ表示し、表示している時刻がステップの終わりを通過したときに次の組のポリゴンへ切り替えます。2 つのステップの間で水面は動きません。

水面が連続的に上昇する浸水を再生するには、シミュレーション出力を [`@navaramap/three-flood-mesh`](../../../three_flood_mesh/about/) 用に変換してください。[Converting Data](../../../three_flood_mesh/converting-data/) を参照してください。

## 補足

- **高さは楕円体からの高さです。** `extrudedHeight`、ポリライン、ラベル、ポイント、ビルボードの位置の高さ、`perPositionHeight` を持つポリゴンの位置の高さはそのまま使われます。`extrudedHeight` を持ち `perPositionHeight` を持たないポリゴンは楕円体の上に立ち、その位置の高さは使われません。`perPositionHeight` も持つ場合、下面は楕円体から `extrudedHeight` の高さに平らに置かれます。
- **ドレープされるのは `clampToGround` を持つポリラインだけです。** 地表のタイルに描き込まれるため、その下にラスターレイヤーまたは地形レイヤーが必要で、位置の高さは使われません。`width` は画面のピクセルではなく地表タイルのテクセル単位なので、画面上の線の幅は、描き込まれるタイルのレベルによって変わります。色がサンプルされたドレープされるポリラインを持つドキュメントの再生中は、毎フレームタイルに描き直されます。
- **ポリゴンにはシーンのライトが必要です。** ポリゴンはシーンのライトで陰影が付くため、ライトのないシーンでは黒く描画されます。少なくとも `ambient` ライトを追加してください。
- **半透明のポリゴンは最も手前の面だけがブレンドされます。** ドキュメントのポリゴンの色に不透明度が 1 未満のものがあると、ポリゴンのレイヤーは [`transparent`](../../../three/material/polygon-material/#transparent) と [`depthPrePass`](../../../three/material/polygon-material/#depthprepass) を有効にして描画されます。そのため、最も手前の面より奥にある面は不透明度に加算されません。
- **ポリラインはライティングされません。** ライティングにかかわらず、CZML の色をそのまま表示します。
- **半透明のポリラインはブレンドされます。** ドキュメントのポリラインの色に不透明度が 1 未満のものがあると、ポリラインのレイヤーは [`transparent`](../../../three/material/polyline-material/#transparent) を有効にして描画されます。
- **半透明のポイントとビルボードはブレンドされます。** ビルボードは画像がアルファを持つため、常に [`transparent`](../../../three/material/billboard-material/#transparent) を有効にして描画されます。ドキュメントのポイントの色に不透明度が 1 未満のものがあると、ポイントのレイヤーは [`transparent`](../../../three/material/point-material/#transparent) を有効にして描画されます。
- **ラベルの背景は不透明です。** `backgroundColor` のアルファは適用されません。
- **ピッキングはパケットの id を返します。** ピックした地物の `properties.id` は、そのパケットの `id` です。移動するポイントとモデルは `featureId` でも返します。`properties.model` には、ドキュメントのモデルのうち何番目の glTF かを文字列（`"0"`、`"1"`）で、ポイントなら `"point"` を返します。
