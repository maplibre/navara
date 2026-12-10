---
title: CZMLPlugin
description: 形状が固定でスタイルまたは表示状態が時間変化する CZML ドキュメントを navara_three に表示するプラグイン。
sidebar:
  label: 概要
  order: 7
since: 0.3.2
---

## 概要

`CZMLPlugin` は、形状が固定でスタイルまたは表示状態が時間変化する [CZML](https://github.com/AnalyticalGraphicsInc/czml-writer/wiki/CZML-Guide) ドキュメントを表示します。対象は、高さと色がサンプルされた押し出しポリゴン、色がサンプルされたポリライン、そしてパケットの `availability` の間だけ表示されるポリゴン、ポリライン、ラベル、ポイント、ビルボードです。人や車両など、位置が時刻ごとにサンプルされたポイントと glTF モデルも動かします。

`load()` はドキュメントを読み込み、ポリゴン、ポリライン、ラベル、ポイント、ビルボードをレイヤーとして追加して、ドキュメントの時計を持つ [`CZMLDocument`](./api/#czmldocument) を返します。再生中、各値は GPU で補間される [transition](../../three/api/feature-evaluator/#transition-type) として、あるサンプルから次のサンプルへ移ります。地物が再評価されるのは、再生位置がサンプル時刻または `availability` の開始や終了を通過したときと、一時停止、移動、速度の変更のときだけです。

対応しているのは CZML の一部です。[対応する CZML](#対応する-czml) を参照してください。

## 使い方

```typescript
import ThreeView from "@navaramap/three";
import { DefaultPlugin } from "@navaramap/three-default-plugin";
import { CZMLPlugin } from "@navaramap/three-plugins";

const view = new ThreeView({ container });

const czml = new CZMLPlugin();

view.addPlugin(new DefaultPlugin());
view.addPlugin(czml);
await view.init();

// ポリゴンはシーンのライトで陰影が付く
view.atmosphere.date = new Date("2026-07-16T03:00:00Z");
view.addLight({ ambient: { intensity: 0.6 } });
view.addLight({ sun: { intensity: 1.8 } });

const doc = await czml.load({ url: "https://example.com/population.czml" });

// ドキュメントの 1 時間を 1 秒で再生する
doc.play({ speed: 60 * 60 });
```

## 対応する CZML

| CZML                                                                                   | 表示                                                         |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 定数またはサンプルされた `extrudedHeight` を持つ `polygon`                             | 楕円体から `extrudedHeight` まで押し出されたポリゴン         |
| `perPositionHeight` を持つ `polygon`                                                   | 各位置の高さに描かれるポリゴン                               |
| `perPositionHeight` と `extrudedHeight` を持つ `polygon`                               | `extrudedHeight` の高さの平らな下面から各位置の高さまでを埋めるポリゴン |
| `polyline`                                                                             | 各位置の高さに描かれるポリライン                             |
| `clampToGround` を持つ `polyline`                                                      | 地表にドレープされるポリライン                               |
| `position` が定数の `label`                                                            | 位置の高さに、登録済みのフォントで描かれるテキストラベル     |
| `position` が定数の `point`                                                            | 位置の高さに描かれる、直径 `pixelSize` の円                  |
| `position` と `image` が定数の `billboard`                                             | 位置の高さに、画面に正対して描かれる画像                     |
| `rgba` または `rgbaf` で指定した、定数またはサンプルされた `material.solidColor.color` | 色と不透明度。material の指定がない場合は不透明な白          |
| 区間が 1 つの `availability`                                                           | パケットは区間の外で非表示                                   |
| document パケットの `clock`                                                            | [`CZMLDocument.clock`](./api/#clock)                               |

位置は定数で、`cartographicDegrees` または `cartographicRadians` で指定します。ポリゴンは `holes` を持てます。

パケットのプロパティ、グラフィックスの種類、グラフィックスのプロパティそれぞれの対応状況と、コンソールに警告を出して除外されるものは、[Supported CZML](./supported-features/) にまとめています。

## 関連リソース

- [API](./api/): `CZMLPlugin` と `CZMLDocument` のメソッドとプロパティ
- [CZML の表示](./showing-czml/): ラベル、ポイントとビルボード、浸水ポリゴン、形状の描画
- [FeatureEvaluator](../../three/api/feature-evaluator/#transition-type): このプラグインがサンプルの再生に使う transition
- [Supported CZML](./supported-features/): CZML の各プロパティの対応状況
- [Layer](../../three/api/desc-types/#layer): `CZMLDocument.layers` に含まれるハンドル
- [three_flood_mesh](../../three_flood_mesh/about/): 水面が連続的に動く浸水シミュレーションの再生
- [About three_plugins](../about/): パッケージ概要
