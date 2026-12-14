---
title: Tilesets
description: GeoJSON ファイルのポイントから、インスタンス化された glTF モデルの 3D Tiles タイルセットを書き出します。
sidebar:
  order: 2
since: 0.3.2
---

`navara-scatter-tiles <config.json | config.mjs>` は、GeoJSON ファイルの `Point` と `MultiPoint` のフィーチャーから、インスタンス化された glTF モデルの [3D Tiles 1.1](https://docs.ogc.org/cs/22-025r4/22-025r4.html) タイルセットを書き出します。各タイルはそれぞれのモデルを `EXT_mesh_gpu_instancing` で 1 回だけ描画し、各インスタンスは固有のプロパティ（`EXT_structural_metadata`）を持つフィーチャー（`EXT_instance_features`）なので、クリックで 1 つのインスタンスをピックできます。

Navara は結果を通常の 3D Tiles ソースとして描画します。

```typescript
import ThreeView from "@navaramap/three";

const view = new ThreeView({ container });
await view.init();

const forest = view.addSource({ type: "3d-tiles", url: "forest/tileset.json" });
view.addLayer({ type: "3d-tiles", source: forest, model: {} });
```

## 設定

`input` と `output` 以外のフィールドは、[`scatter`](../../three/material/scatter-material/) マテリアルと同じ名前と意味を持ちます。パスは設定ファイルからの相対パスです。`output` は存在しないか、空である必要があります。

```json
{
  "input": "trees.geojson",
  "output": "forest",
  "models": [
    { "url": "broadleaf.glb", "weight": 3 },
    { "url": "conifer.glb", "values": ["needleleaved"] }
  ],
  "modelProperty": "leaf_type",
  "sizeProperty": "height",
  "headingProperty": "heading",
  "properties": ["species", "height"],
  "maxPerTile": 4096
}
```

| フィールド        | 説明                                                                                                                                                                                                                                     |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input`           | GeoJSON ファイル。座標は `[lng, lat, height]` で、高さはメートル単位の楕円体高です。省略時は 0 です。                                                                                                                                    |
| `output`          | タイルセットのディレクトリ。                                                                                                                                                                                                             |
| `url`             | `models` がない場合の、すべてのインスタンスのモデル。`url` と `models` のどちらかが必要です。                                                                                                                                                                   |
| `models`          | 混在させるモデル：`{ url, weight?, values?, size?, sizeVariation? }`。`scatter` マテリアルの [`models`](../../three/material/scatter-material/#models) と同じです。各ポイントは、`values` にその `modelProperty` の値を含むモデルの中から、位置によって重みに比例して選ばれた 1 つを描画します。 |
| `modelProperty`   | `models` から選ぶためのプロパティ。キー、または `["attrs", "leaf"]` のようなキーのパスで、パスは JSON テキストとして保存されたネストしたオブジェクトの中も読みます。既定値は重みだけで選びます。                                         |
| `size`            | インスタンスの高さ（メートル）。既定値はモデル自体の高さです。                                                                                                                                                                         |
| `sizeVariation`   | `size` を中心とした高さのばらつき。各インスタンスは `size * (1 ± sizeVariation)` になります。既定値は `0` です。                                                                                                                         |
| `sizeProperty`    | インスタンスの高さ（メートル）を持つプロパティ。キーまたはパスです。それを持つポイントは、`size` と `sizeVariation` を使わずにその高さになります。                                                                                      |
| `heading`         | すべてのインスタンスの向き（北から時計回りの度）。既定値は、位置ごとに安定したランダムな向きです。                                                                                                                                       |
| `headingProperty` | インスタンスの向き（北から時計回りの度）を持つプロパティ。キーまたはパスです。それを持つポイントは `heading` の代わりにそれを使います。                                                                                                  |
| `properties`      | インスタンスごとに保持するプロパティ：トップレベルのキー、または `{ "id": キーまたはパス }`。既定値はすべてのトップレベルのキーです。有効なメタデータ ID（`[a-zA-Z_][a-zA-Z0-9_]*`）でないキーは名前が変更され、コマンドが新しい ID を表示します。 |
| `maxPerTile`      | 1 つのタイルが描画するインスタンスの最大数。既定値は `4096` です。                                                                                                                                                                       |

モデルを置けないポイント（その `modelProperty` の値を挙げるモデルがない）には何も描画されず、コマンドがその数を表示します。未知のフィールドはエラーになります。

## モデル

モデルは Y が上、メートル単位で、原点が足元にある GLB ファイルです。データは GLB 自体に保持します（埋め込みバッファ 1 つ、埋め込み画像）。そのため meshopt 圧縮とそのフォールバックバッファは使えません。Draco 圧縮されたジオメトリはそのままコピーされます。スキンを持つモデルと詳細度レベル（`MSFT_lod`）を持つモデルはサポートされず、アニメーションは削除されます。

## 出力

```
forest/tileset.json                ルート：モデルごとに 1 つの子
forest/<model>/tileset.json        そのモデルのタイル（外部タイルセット）
forest/<model>/<level>/<x>_<y>.glb
```

`<model>` は拡張子を除いたモデルのファイル名（`broadleaf`）です。英数字、`_`、`-` 以外の文字を含むときは `model-<index>` になります。大文字と小文字の違いだけの名前も含めて、すでに使われている名前には `-2`、`-3` などが付きます。

各モデルは `ADD` リファインメントの四分木です。タイルは最大 `maxPerTile` 個のインスタンスを描画します。祖先が描画しないインスタンスのうち、ランク（位置の安定したハッシュ）が最も低いものです。そのため各レベルはインスタンスの均等なサンプルになり、近いレベルはインスタンスを追加するだけです。タイルのジオメトリック誤差は、それまでに描画されたインスタンスの間隔で、子に残す最大のインスタンスの大きさ以上になります。互いに約 2 cm より近いポイントはそれ以上タイルに分けられないため、1 つのタイルが `maxPerTile` 個より多く描画することがあります。

## 制限

- インスタンスは入力の高さに立ちます。地形の上に置く処理はないため、地形を使う場合は入力に地面の楕円体高が必要です。
- 各タイルがモデルのコピーを持つため、テクスチャを持つ大きなモデルはすべてのタイルを大きくします。

## スクリプトから

`buildScatterTiles(geojson, models, options)` は、GeoJSON のテキスト、`url` または `models` の順のモデルの GLB バイト列、`input` と `output` を除いた設定を受け取ります。ファイルをパスからバイト列への `Map` として返すので、タイルセットをどこにでも書き出せます。Node で動作し、パッケージのファイルから WASM モジュールを読み込みます。

```typescript
import { buildScatterTiles } from "@navaramap/scatter-tiles";

const { files } = buildScatterTiles(geojson, [broadleafGlb, coniferGlb], {
  models: [{ url: "broadleaf.glb", weight: 3 }, { url: "conifer.glb", values: ["needleleaved"] }],
  modelProperty: "leaf_type",
  sizeProperty: "height",
});
for (const [path, bytes] of files) {
  // `bytes` を `forest/${path}` に書き出します。
}
```
