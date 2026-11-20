---
title: Tree Tilesets
description: GeoJSON ファイルの木のポイントから、インスタンス化された木の 3D Tiles タイルセットを書き出します。
sidebar:
  order: 2
since: nightly
---

`navara-forest-tiles <config.json | config.mjs>` は、GeoJSON ファイルの `Point` と `MultiPoint` のフィーチャーから、インスタンス化された木の [3D Tiles 1.1](https://docs.ogc.org/cs/22-025r4/22-025r4.html) タイルセットを書き出します。各タイルは樹種ごとに木のモデルを `EXT_mesh_gpu_instancing` で 1 回だけ描画し、各木は固有のプロパティ（`EXT_structural_metadata`）を持つフィーチャー（`EXT_instance_features`）なので、クリックで 1 本の木をピックできます。

Navara は結果を通常の 3D Tiles ソースとして描画します。

```typescript
import ThreeView from "@navaramap/three";

const view = new ThreeView({ container });
await view.init();

const forest = view.addSource({ type: "3d-tiles", url: "forest/tileset.json" });
view.addLayer({ type: "3d-tiles", source: forest, model: {} });
```

## 設定

パスは設定ファイルからの相対パスです。`output` は存在しないか、空である必要があります。

```json
{
  "input": "trees.geojson",
  "output": "forest",
  "models": { "default": "broadleaf.glb", "needleleaved": "conifer.glb" },
  "species": "leaf_type",
  "size": "height",
  "rotation": "heading",
  "properties": ["species", "height"],
  "maxTreesPerTile": 2000
}
```

| フィールド         | 説明                                                                                                                                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input`            | GeoJSON ファイル。座標は `[lng, lat, height]` で、高さは楕円体高（メートル）、省略時は 0。 |
| `output`           | タイルセットのディレクトリ。 |
| `model` / `models` | すべての木に使う 1 つのモデル、または `species` プロパティの値ごとのモデル。そのプロパティを持たない木は `"default"` を使います。 |
| `species`          | 木のモデルを選ぶプロパティ。 |
| `size`             | 木の高さ（メートル）を持つプロパティ。これを持たない木はモデルの高さのままです。 |
| `rotation`         | 木の向き（北から時計回りの度）を持つプロパティ。これを持たない木には、位置ごとに固定のランダムな向きが付きます。 |
| `properties`       | 木ごとに残すプロパティ。入力のキー、または `{ "id": "input key" }`。デフォルトはすべてのキー。メタデータ ID として有効でないキー（`[a-zA-Z_][a-zA-Z0-9_]*`）は名前が変わり、コマンドが新しい ID を表示します。 |
| `maxTreesPerTile`  | 1 つのタイルが描画する木の最大数。デフォルト `2000`。 |

## モデル

モデルは GLB ファイルで、Y 軸が上、単位はメートル、原点は幹の根元です。データは GLB 自体に持ちます（埋め込みバッファ 1 つ、埋め込み画像）。そのため meshopt 圧縮とそのフォールバックバッファは使えません。Draco 圧縮されたジオメトリはそのままコピーされます。スキンモデルには対応しておらず、アニメーションは削除されます。

## 出力

```
forest/tileset.json            ルート：樹種ごとに 1 つの子
forest/<species>/tileset.json  その樹種のタイル（外部タイルセット）
forest/<species>/<level>/<x>_<y>.glb
```

各樹種は `ADD` リファインメントの四分木です。1 つのタイルは、祖先が描画していない木のうち、ランク（木の位置から求めた固定のハッシュ）が最も低いものを最大 `maxTreesPerTile` 本描画します。そのため各レベルは木の均等なサンプルになり、近いレベルは木を追加するだけです。タイルの geometric error は、そこまでに描画された木の間隔です。

## 制限

- 木は入力の高さに立ちます。地形の上には配置されないため、地形を使う場合は入力に地面の楕円体高が必要です。
- 各タイルがモデルのコピーを持つため、テクスチャ付きの大きなモデルではすべてのタイルが大きくなります。

## スクリプトから使う

`treesFromGeoJson(geojson, options)` はコマンドと同じように木を読み込み、`buildTreeTiles(trees, models, options)` はファイルをパスからバイト列への `Map` として返します。そのためタイルセットを任意の場所に書き出せます。

```typescript
import { buildTreeTiles, treesFromGeoJson } from "@navaramap/forest-tiles";

const { trees } = treesFromGeoJson(geojson, { species: "leaf_type", size: "height" });
const { files } = buildTreeTiles(trees, { default: broadleafGlb, needleleaved: coniferGlb }, {
  maxTreesPerTile: 2000,
});
for (const [path, bytes] of files) {
  // `bytes` を `forest/${path}` に書き込む。
}
```
