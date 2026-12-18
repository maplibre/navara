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
| `lods`            | 遠くのタイルがモデルの粗い[詳細度のレベル](#詳細度のレベル)を描画するかどうか：`true`、または `{ "triangles": [最も細かい, …, 最も粗い] }`。`models` の各モデルにも個別に `lods` を指定できます。既定値は `false` です。 |

モデルを置けないポイント（その `modelProperty` の値を挙げるモデルがない）には何も描画されず、コマンドがその数を表示します。未知のフィールドはエラーになります。

## モデル

モデルは Y が上、メートル単位で、原点が足元にある GLB ファイルです。データは GLB 自体に保持します（埋め込みバッファ 1 つ、埋め込み画像）。そのため meshopt 圧縮とそのフォールバックバッファは使えません。Draco 圧縮されたジオメトリは、`lods` がモデルのレベルを作る場合を除き、そのままコピーされます。スキンを持つモデルはサポートされず、アニメーションは削除されます。詳細度のレベル（`MSFT_lod`）を持つモデルには `lods` が必要です。

## 詳細度のレベル

既定では、すべてのタイルがモデルをそのまま描画するため、詳細なモデルでは遠くの木にも近くの木と同じ負荷がかかります。`lods` を使うと、遠くのタイルはモデルの粗いレベルを描画し、近づくとより細かいレベルのタイルに置き換わります。

```json
{
  "input": "trees.geojson",
  "output": "forest",
  "url": "oak.glb",
  "lods": true
}
```

- [`navara-scatter-tiles lods`](../levels-of-detail/) が書き出すファイルのように、すでにレベルを持つモデルは、そのレベルを使います。
- それ以外のモデルには、およそ 150000、30000、6000、1000 三角形のレベル、または `{ "triangles": [12000, 3000, 800] }` で指定した数のレベルが作られます。作り方は [`lods` コマンドと同じ](../levels-of-detail/#レベルの作り方)です。最も細かいレベルは、三角形数が最初の数を超える場合と、せん断された部分（不均等なスケールの下で回転した部分）がある場合を除き、元のモデルのままです。マテリアルは変わりません。ファイルのシーン全体が 1 つのモデルになります。点と線は、最も細かいレベルが元のモデルのままの場合に、そのレベルでだけ描画されます。レベルを作った Draco 圧縮モデルは、最も細かいレベルも含めて圧縮せずに書き出されます。
- 三角形数が最も粗いレベル以下のモデルは、`lods` がない場合と同じように書き出されます。

コマンドは各レベルの三角形数を表示します。

```
oak.glb: 20000 instances, 739 tiles, 7 levels, levels of detail of 11991, 2970, 758 triangles (oak/)
```

`T` 個の三角形のレベルは、最も近いインスタンスが画面上で `√(T / 0.25)` ピクセル以上、かつ 1 つ粗いレベルに切り替わる高さ（最も粗いレベルは 64 ピクセル）の 1.6 倍以上の高さになりうるタイルで使われます。これは、レイヤーの [`maxSse`](../../three/material/model-material/#maxsse) が既定値の `8` のとき、[`scatter`](../../three/material/scatter-material/#詳細度のレベルとインポスター) レイヤーと同じ規則です。レイヤーの `maxSse` を上げると、粗いレベルがより近くまで使われます。

レベルはタイルとともに、フェードなしで一度に切り替わります。同じインスタンスが各レベルのタイルに別々の `batchId` で入っているため、ハイライトを保つ場合などは、`properties` のいずれかの値でインスタンスを識別してください。

## 出力

```
forest/tileset.json                ルート：モデルごとに 1 つの子
forest/<model>/tileset.json        そのモデルのタイル（外部タイルセット）
forest/<model>/<level>/<x>_<y>.glb
forest/<model>/lod<n>.bin          lods 使用時：各詳細度のレベルのジオメトリ（0 が最も細かい）
forest/<model>/textures.bin        lods 使用時：モデルの画像
```

`<model>` は拡張子を除いたモデルのファイル名（`broadleaf`）です。英数字、`_`、`-` 以外の文字を含むときは `model-<index>` になります。大文字と小文字の違いだけの名前も含めて、すでに使われている名前には `-2`、`-3` などが付きます。

`lods` を使わない場合、各モデルは `ADD` リファインメントの四分木です。タイルは最大 `maxPerTile` 個のインスタンスを描画します。祖先が描画しないインスタンスのうち、ランク（位置の安定したハッシュ）が最も低いものです。そのため各レベルはインスタンスの均等なサンプルになり、近いレベルはインスタンスを追加するだけです。タイルのジオメトリック誤差は、それまでに描画されたインスタンスの間隔で、子に残す最大のインスタンスの大きさ以上になります。互いに約 2 cm より近いポイントはそれ以上タイルに分けられないため、1 つのタイルが `maxPerTile` 個より多く描画することがあります。

`lods` を使う場合、四分木は `REPLACE` リファインメントになります。タイルの子は、親のインスタンスをもう一度描画したうえでインスタンスを追加し、すべてのインスタンスが描画されるまで最も粗いレベルを使います。さらに近いタイルは、同じインスタンスをより細かいレベルで描画し、1 つのタイルが 100 万三角形以下になるように分割されます。これを超えるのは、1 つのインスタンスだけで超える場合と、タイルの幅がすでに約 1 m の場合だけです。すべてのタイルは隣にある共有の `.bin` ファイルからモデルを読み込むため、ディレクトリは書き出されたままの構成で使ってください。

## 制限

- インスタンスは入力の高さに立ちます。地形の上に置く処理はないため、地形を使う場合は入力に地面の楕円体高が必要です。
- `lods` を使わない場合、各タイルがモデルのコピーを持つため、テクスチャを持つ大きなモデルはすべてのタイルを大きくします。
- `lods` を使う場合、モデルのファイルのダウンロードは 1 回ですが、表示中の各タイルがモデルとテクスチャの GPU メモリをそれぞれ使い、タイルの数も増えます。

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

スクリプトでは `lods` は `true` か `false` で、モデルが持つレベルを描画します。`addModelLods(glb, triangles?)` は、コマンドと同じ方法でレベルを加えたモデルの GLB を返します。

```typescript
import { addModelLods, buildScatterTiles } from "@navaramap/scatter-tiles";

const oak = await addModelLods(oakGlb, [12000, 3000, 800]);
const { files } = buildScatterTiles(geojson, [oak], { url: "oak.glb", lods: true });
```
