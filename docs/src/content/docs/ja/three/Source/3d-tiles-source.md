---
title: 3D Tiles Source
description: 3d-tiles（3D Tiles タイルセット）の Source
sidebar:
  order: 360
---

`3d-tiles` Source は 3D Tiles タイルセット（`tileset.json` 階層）を指します。[`3d-tiles`](../../../three/layer/3d-tiles-layer/) レイヤーで描画します。

## プロパティ

| プロパティ        | 型                  | デフォルト | 説明                                                                                       |
| ----------------- | ------------------- | ---------- | ------------------------------------------------------------------------------------------ |
| `type`            | `"3d-tiles"`        | （必須）   | Source のタイプ。                                                                          |
| `url`             | `string`            | （必須）   | `tileset.json` の URL。                                                                    |
| `crs`             | `string`            | —          | コンテンツの座標参照系。                                                                   |
| `featureIdLabels` :since[0.3.2] | `string[] \| "all"` | —          | 読み取る Feature ID セット（3D Tiles 1.1）。[Feature ID セット](#feature-id-セット)を参照。 |

## 対応仕様

### 3D Tiles 1.0

Google Maps Platform の Google Photorealistic 3D Tiles に対応しています。コンテンツのフォーマットに対応していないタイルはスキップされ、タイルセットの残りはそのまま描画されます。

| タイルフォーマット                                    | 対応状況                                                       |
| ----------------------------------------------------- | -------------------------------------------------------------- |
| b3dm (Batched 3D Model)                               | ⚠️ glTF 2.0 のペイロードのみ                                   |
| pnts (Point Cloud)                                    | ⚠️ feature table の一部のみ。[PNTS の属性](#pnts-の属性)を参照 |
| i3dm (Instanced 3D Model)                             | ⚠️ 三角形メッシュのみ                                          |
| cmpt (Composite)                                      | ❌                                                             |
| 外部タイルセット（コンテンツとしての `tileset.json`） | ✅                                                             |

### PNTS の属性

Navara が読み取るのは pnts の feature table の一部です。点の色は sRGB として扱われます。色を持たないタイルはレイヤーの色で描画されます。点の alpha（`RGBA` や `CONSTANT_RGBA`）は、レイヤーの material で `transparent: true` を指定したときだけ適用されます。指定がなければ点は不透明で描画されます。半透明の点は並べ替えずにブレンドするため、点が重なる箇所では描画順によって結果が変わることがあります。

| セマンティクス                    | 対応状況                          |
| --------------------------------- | --------------------------------- |
| `POSITION`                        | ✅                                |
| `POSITION_QUANTIZED`              | ✅                                |
| `RTC_CENTER`                      | ✅                                |
| `RGB`                             | ✅                                |
| `RGBA`                            | ✅                                |
| `RGB565`                          | ✅                                |
| `CONSTANT_RGBA`                   | ✅                                |
| `NORMAL` / `NORMAL_OCT16P`        | ❌                                |
| `BATCH_ID` と batch table         | ❌                                |
| `3DTILES_draco_point_compression` | ⚠️ `POSITION`、`RGB`、`RGBA` のみ |

### 3D Tiles 1.1

| 機能                         | 説明                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GLB コンテンツ               | GLB（バイナリ glTF）をコンテンツフォーマットとして使用するタイル。                                                                                                  |
| glTF コンテンツ              | glTF（JSON 形式の `.gltf`）をコンテンツフォーマットとして使用するタイル。                                                                                           |
| GLB POINTS プリミティブ      | `mode: POINTS` の glTF メッシュを点群として描画（3D Tiles 1.1 の点群対応）。                                                                                        |
| `EXT_mesh_features`          | glTF プリミティブごとの最初の FeatureId セット、または [`featureIdLabels`](#feature-id-セット) で指定したセットによるフィーチャー識別。頂点単位（attribute または暗黙のインデックス）とテクセル単位（feature ID テクスチャ）に対応。 |
| `EXT_structural_metadata`    | glTF アセットに埋め込まれたプロパティテーブルによるフィーチャーごとのメタデータへのアクセス。property texture と property attribute は読みません。                  |
| `EXT_mesh_gpu_instancing`    | インスタンス化された三角形メッシュを、メッシュごとに 1 回のドローコールで描画。点と線は 1 つだけ描画されます。                                                      |
| `EXT_instance_features`      | インスタンスごとのフィーチャー識別。インスタンス単位でピッキングやスタイリングができます。                                                                          |
| tileset のメタデータ         | tileset・タイル・コンテンツ・グループの `metadata`。[メタデータ](#メタデータ)を参照。                                                                               |
| `KHR_draco_mesh_compression` | Draco 圧縮されたメッシュデータのデコード。                                                                                                                          |
| `KHR_mesh_quantization`      | 量子化された頂点属性によるコンパクトな glTF アセットへの対応。                                                                                                      |
| `EXT_meshopt_compression`    | meshopt 圧縮バッファのデコード。                                                                                                                                    |

:::note
feature ID テクスチャを読むのは、ライティングされるマテリアル（`KHR_materials_unlit` 以外）で、テクスチャが指定する `TEXCOORD_n` セットを持つプリミティブだけです。それ以外のプリミティブにはフィーチャーがありません。CesiumJS と同じく、タイルのフィーチャー数はプロパティテーブルの `count` までです。
:::

:::note
`implicitTiling` を持つタイルと、3D Tiles 1.0 の `3DTILES_implicit_tiling` 拡張を持つタイルは、subtree の内容に従って分割します。subtree はバイナリ形式でも JSON 形式でもよく、外部の buffer も読みます。CesiumJS と同じく、各タイルの bounding volume はルートの `region` または `box` をそのレベルに合わせて分割したもの、geometric error はルートの値をレベルごとに半分にしたもの、コンテンツはルートのテンプレート URI にタイルの座標を入れたものになります。subtree にタイルのメタデータがあれば、計算した値の代わりにその値を使います。詳しくは[subtree のメタデータ](#subtree-のメタデータ)を参照してください。読み込みや解析に失敗した subtree の下には何も描かず、タイルセットの残りはそのまま描画します。`3DTILES_implicit_tiling` の中身が読めないタイルと、bounding volume が `sphere` または S2 セルで分割できないタイルは、コンテンツも下のタイルも持たないタイルとして扱います。`implicitTiling` の中身が壊れているときは、タイルのほかのフィールドが壊れているときと同じく、タイルセット全体を読み込めません。
:::

### タイルセットの機能

| 機能                                                            | 対応状況             |
| --------------------------------------------------------------- | -------------------- |
| `refine`（`ADD` / `REPLACE`）                                   | ✅                        |
| タイルの `transform`                                            | ⚠️ 親のスケールが軸ごとに違い、子が回転しているときは正しく合成されない |
| b3dm の `RTC_CENTER` と glTF の `CESIUM_RTC`                    | ✅                   |
| `data:` URI のコンテンツ                                        | ✅                   |
| タイルごとの複数のコンテンツ（`contents`）                      | ✅                   |
| 1.0 以前のタイルセット（`content.url`、旧形式の b3dm ヘッダー） | ✅                   |
| `viewerRequestVolume`                                           | ❌                   |
| Implicit tiling（`implicitTiling`、`3DTILES_implicit_tiling`） | ✅ 対応する semantic は[subtree のメタデータ](#subtree-のメタデータ)を参照 |
| `3DTILES_bounding_volume_S2`                                    | ❌                        |
| 1.0 の `3DTILES_multiple_contents`                              | ❌                        |
| `asset.gltfUpAxis`                                              | ⚠️ `Y`（既定値）のみ |

### subtree のメタデータ :since[0.4.1]

subtree のタイル用プロパティテーブル（`tileMetadata`、3D Tiles 1.0 では `3DTILES_metadata` 拡張）は、タイルごとに、より狭い bounding volume と個別の geometric error を指定できます。Navara は、読み込んで描画するタイルを選ぶときに、計算した値の代わりにこれらの値を使います。クラスはルート tileset の `schema` から読みます。

| semantic                                                                | 対応状況                                                                |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `TILE_BOUNDING_BOX`、`TILE_BOUNDING_REGION`、`TILE_BOUNDING_SPHERE`     | ✅ タイルが持つもののうち、この順で最初のもの                           |
| `TILE_MINIMUM_HEIGHT`、`TILE_MAXIMUM_HEIGHT`                            | ✅ 分割元のルートの volume か、タイルのメタデータの volume が `region` のとき |
| `TILE_GEOMETRIC_ERROR`                                                  | ✅                                                                      |
| `TILE_BOUNDING_S2_CELL`、`TILE_REFINE`、`TILE_TRANSFORM`、`TILE_*_HORIZON_OCCLUSION_POINT` | ❌                                                   |
| `CONTENT_*`                                                             | ❌                                                                      |

分割元のルートの volume が `region` で、タイルに高さの指定があるときは、そのタイルの `TILE_BOUNDING_BOX` と `TILE_BOUNDING_SPHERE` は使いません。CesiumJS と同じく、計算した region に高さを適用します。値がないタイルでは、プロパティの `default` を使い、`default` もなければ計算した値を使います。型が semantic に合わないプロパティは使わず、計算した値のままにします。

## Feature ID セット :since[0.3.2]

3D Tiles 1.1 のタイルは、同じジオメトリを複数の粒度で同時に識別できます。たとえば建物と、それを構成する部材です。それぞれの粒度は `EXT_mesh_features` の Feature ID セットで、ふつうは個別のプロパティテーブルを持ちます。`featureIdLabels` を指定しなければ、CesiumJS の既定と同じく、glTF プリミティブごとに最初のセットを使います。

`featureIdLabels` には、読み取るセットを `label` で指定します。`label` のないセットの名前は `featureId_N` で、`N` はプリミティブの `featureIds` 内の位置です。`"all"` はすべてのセットを読み取ります。

```typescript
const tileset = view.addSource({
  type: "3d-tiles",
  url: "https://example.com/tileset.json",
  featureIdLabels: ["building", "part"],
});
```

タイルが持つセットは `tileset.json` にはなく、glTF にだけ書かれています。読み込んだタイルは、`featureIdLabels` の指定にかかわらず、`featureCreated` イベントの `content.featureIdSets` でそれを知らせます。アプリはこれを選択肢として示せます。:since[0.3.2]

```typescript
layer.on("featureCreated", ({ content }) => {
  content?.featureIdSets; // [{ label: "building", featureCount: 3 }, { label: "part", featureCount: 10 }]
});
```

`featureIdLabels` を指定すると、フィーチャーのプロパティはセットごとに label の下にネストされます。読み取るセットが 1 つでも同じです。キーを指定して読み取るときは、セットの行を `"<label>"` で、そのプロパティを `"<label>.<property>"` で指定します。

```typescript
view.on("featureClick", (info) => {
  info?.properties?.building; // { height: 12.5 }
  info?.properties?.part; // { material: "glass" }
});

layer.on("featureCreated", ({ evaluator }) => {
  evaluator.readFilteredFeatureProperties(["building.height", "part"], ({ properties }) => {
    console.log(properties?.["building.height"]); // 12.5
    console.log(properties?.part); // { material: "glass" }
  });
});
```

フィーチャーは、指定したセットのうちフィーチャー数が最も多いセットのものになります。picking とスタイリングは最も細かい粒度に対して働き、各フィーチャーは、その頂点が持つほかのセットの行も読み取ります。

- セットを組み合わせられるのは、セットが入れ子になっている場合だけです。つまり、最も細かいセットの各フィーチャーが、ほかの各セットのいずれか 1 つのフィーチャーに含まれる必要があります。そうでない場合は警告を出し、フィーチャーは最初の頂点が持つ行を読み取ります。
- feature ID テクスチャで定義されたセットは、単独なら読み取れますが、複数のセットを指定したときは警告を出してスキップします。
- label が指すのは、タイル内でその label が最初に宣言されたときのプロパティテーブルを引くセットです。同じ label のセットが別のテーブルを引くプリミティブには、そのセットはないものとします。
- フィーチャーを決めるセットを持たないプリミティブにはフィーチャーがなく、そのセットの ID が `nullFeatureId` の頂点もフィーチャーになりません。`featureIdLabels` を指定している間は `EXT_instance_features` を読みません。
- `source.update({ featureIdLabels })` でタイルを読み込み直します。`[]` は `featureIdLabels` を省いたときと同じくプリミティブごとの最初のセットを読むので、`source.update({ featureIdLabels: [] })` で元に戻せます。`featureIdLabels` を省いた update は現在の値を保ちます。

## メタデータ

Navara は tileset・タイル・コンテンツ・グループのメタデータを、3D Tiles 1.1 の core と 1.0 の `3DTILES_metadata` 拡張のどちらで書かれていても読み、各値を tileset の `schema` で解決します。`normalized`・`offset`・`scale` を適用し、`noData` の値はそのプロパティの `default`（なければ `null`）に置き換え、省略されたプロパティには `default` を補います。`EXT_structural_metadata` のプロパティテーブルから読むフィーチャーごとの値も、そのクラスで同じように解決します。テーブルが省略したクラスのプロパティは、どの行でも `default` の値になり、`default` がなければフィーチャーのプロパティに含まれません。

- タイル・コンテンツ・グループのメタデータは、レイヤーの `featureCreated` イベントでフィーチャーセットごとに `content.metadata: { tile?, content?, group? }` として届きます（`content.type` は `"3d-tiles"`）。ビューの `featureClick` / `featureHover` / `featureEnter` イベントでも、ピックしたフィーチャーに同じ `content` が付きます。
- tileset のメタデータと schema は、読み込みごとに 1 回レイヤーの `tilesetLoaded` イベントで届き、その後も `layer.tileset` から読めます。

schema はルート tileset JSON から読みます（インラインでも `schemaUri` でも構いません）。CesiumJS と同じく、すべてのタイルはルート tileset の `schema` と `groups` で解決し、外部（ネストした）tileset の `schema` と `groups` は無視します。implicit tiling の subtree にあるメタデータは [bounding volume と geometric error](#subtree-のメタデータ) にだけ使い、`content.metadata` には入りません。

```typescript
const layer = view.addLayer({ type: "3d-tiles", source: tileset });

layer.on("tilesetLoaded", ({ metadata }) => {
  console.log("Tileset metadata:", metadata?.properties);
});

view.on("featureClick", (info) => {
  const content = info?.content;
  if (content?.type === "3d-tiles") {
    console.log("Tile metadata:", content.metadata?.tile);
  }
});
```

## 使用例

```typescript
import ThreeView from "@navaramap/three";

const tileset = view.addSource({
  type: "3d-tiles",
  url: "https://example.com/tileset.json",
});
view.addLayer({ type: "3d-tiles", source: tileset, model: { opacity: 1.0 } });
```

## 関連リソース

- [About Source](../../../three/source/about/)
- [ModelMaterial](../../../three/material/model-material/): 3D モデルの描画オプション
