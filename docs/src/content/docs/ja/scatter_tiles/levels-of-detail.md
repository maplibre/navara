---
title: Levels of Detail
description: 木などの詳細なモデルを、scatter レイヤー用の詳細度のレベルを含む 1 つの GLB に変換します。
sidebar:
  order: 3
since: 0.3.2
---

`navara-scatter-tiles lods` は、木などの詳細なモデルを、詳細度のレベルを `MSFT_lod` として含む 1 つの GLB に変換します（最も細かいものが先頭）。[`TreesPlugin`](../../three_plugins/treesplugin/#遠くの森) の木など、[`scatter`](../../three/material/scatter-material/#詳細度のレベルとインポスター) レイヤーはそれを読み込み、画面上の高さに合ったレベルで各木を描画します。そのため 100 万三角形のモデルでも森に立てられます。

```bash
npx navara-scatter-tiles lods island_tree/main.gltf island.glb
```

```
LOD0: 146544 triangles
LOD1: 29811 triangles
LOD2: 5459 triangles
```

```typescript
// `trees` はビューに追加した TreesPlugin です。
trees.addLayer({
  source: tiles,
  sourceLayers: ["forest"],
  trees: { url: "https://example.com/models/island.glb" },
});
```

## オプション

```
navara-scatter-tiles lods <model.gltf | model.glb> <out.glb>
                          [--node <name>] [--triangles 150000,30000,6000]
```

| オプション    | 説明                                                                                                                                                                              |
| ------------- | ----------- |
| `--triangles` | 各レベルの三角形数（最も細かいものが先頭）。デフォルト `150000,30000,6000`。モデルの各パーツに割合で配分されるため、合計はこの数に近くなります。 |
| `--node`      | ファイルに複数のモデルが並んでいる場合（例：1 本の木の 3 つのバリエーション）に、モデルのルートノードを名前で指定します。その平行移動は取り除かれ、モデルは原点に立ちます。 |

既定の [`quality`](../../three/material/scatter-material/#quality) では、`scatter` レイヤーは画面上で高さ 64 ピクセル以上の木を最も粗いレベルで描画し、それより小さい木をインポスターとして描画します。より細かい `T` 個の三角形のレベルは、`√(T / 0.25)` ピクセル以上の高さの木にだけ描画されるため、三角形数が細かいレベルの切り替え位置を決めます。デフォルトでは 64、およそ 345、およそ 775 ピクセルで切り替わり、`quality` を下げると切り替え位置は高くなります。[`navara-scatter-tiles`](../tilesets/) で作るタイルセットには、レベルを持つファイルではなく、最も細かいレベルだけを渡してください。

## レベルの作り方

- **葉**：アルファのマテリアル（`MASK` または `BLEND`）を持つプリミティブ、または 64 三角形以下の独立した部分 200 個以上からなるプリミティブ（ジオメトリとしてモデリングされた葉や針葉など）。各葉はまず輪郭の内側で簡略化されます。次に葉を均等な割合で残し、残した葉をそれぞれ中心から `1 / √割合` 倍（最大 4 倍）に拡大するため、樹冠の覆う面積はほぼ保たれます。
- **枝と幹**：エッジ縮約で簡略化されます。小さな独立した部分は削除されます。

## マテリアル

- `BLEND` のマテリアルはアルファテスト（`MASK`、カットオフ `0.5`）になります。ブレンドする面は Navara の G-buffer に描画できないためです。
- `KHR_materials_*` 拡張（specular、IOR、clearcoat など）は削除されます。樹皮や葉では、見た目が変わらないのにマテリアルが重くなるためです。
- テクスチャはそのまま残ります。

## モデルの要件

モデルは glTF または GLB ファイルで、Y 軸が上、単位はメートル、原点は幹の根元です。三角形のプリミティブだけが残ります。
