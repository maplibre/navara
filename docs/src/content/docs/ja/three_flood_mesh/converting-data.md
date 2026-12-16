---
title: データの変換
description: 洪水シミュレーションの出力から TimeSeriesFloodMeshDesc が読む Zarr グループを navara-flood-zarr コマンドか変換 API で書き出す
sidebar:
  order: 4
since: 0.3.2
---

`@navaramap/three-flood-mesh/convert` エントリーは、このパッケージが読む Zarr グループを、計算済みの `signed_distance` を含めて書き出します。ブラウザでも Node でも動き、`three` も `@navaramap/three` も必要ありません。入力は必要になってから読むファイルで、ブラウザの `File` か `{ name, read }` の組です。出力は空の書き込み可能な zarrita ストアで、ブラウザなら `Map`、Node なら `FileSystemStore` などです。`navara-flood-zarr` コマンド（Node）は、設定ファイルに従ってパスに対して変換関数を実行します（[コマンド](#コマンド) を参照）。ブラウザ用エントリー `@navaramap/three-flood-mesh` にはどちらも含まれません。

[洪水データの作り方](../preparing-data/) で、種類ごとに実際のデータセットを変換し、どの変換関数を選ぶかを説明しています。

| 変換関数          | `"type"`     | `"format"`          | 入力                                                                                           |
| ----------------- | ------------ | ------------------- | ---------------------------------------------------------------------------------------------- |
| `convertRasters`  | `"rasters"`  | `"csv"`, `"netcdf"` | 時刻ごとの等間隔格子の値。浸水セルを並べた CSV ファイルか、時刻ごとに 1 つの netCDF のラスター |
| `convertMesh`     | `"mesh"`     | `"csv"`, `"netcdf"` | 時刻ごとの非構造メッシュ上の値。CSV ファイルか、netCDF ファイル                                |
| `convertPolygons` | `"polygons"` | `"czml"`            | 時刻ごとの浸水域の輪郭を持つ CZML ファイル                                                     |

`"type"` はデータの形で、これで変換関数が決まります。`"format"` は読み込む形式で、既定では入力の拡張子から決めます（CSV は `.csv`・`.txt`、netCDF は `.nc`・`.nc4`・`.cdf`・`.grd`・`.sww`、CZML は `.czml`・`.json`）。

各変換関数のオプションは [変換関数](../api/converters/) にあります。

どれも書き出した内容（`FloodZarrInfo`）を返します。格子の大きさ、残したフレーム、一度でも浸水するセルの数と、`textureBytes`（水面と保存した各プロパティの表示中に必要な GPU メモリ。[GPU メモリ](../how-it-works/#gpu-メモリ) を参照）です。

## 高さ

`loadTimeSeriesFlood` は WGS84 楕円体高を扱います。`VerticalDatum` は、基準面の楕円体からの高さを足して入力の高さを楕円体高に変換するもので、変換関数は一度でも浸水したすべてのセルの中心で一度だけそれをサンプリングします。`TileGeoid` は、コマンドが地形をサンプリングするのと同じ方法で `raster-dem` ソースからそれを読みます。`convertRasters` と `convertMesh` の既定は、CSV でも netCDF でも、日本のシミュレーション出力に合わせて EGM2008 の標高（`Egm2008Geoid`）、`convertPolygons` の既定は CZML に合わせて楕円体高（`Ellipsoid`）です。Node では EGM2008 のタイルを任意の peer dependency の `sharp` で読みます。ブラウザでは自前で復号します。

地盤高を指定すると、変換関数はそれを水位と同じ基準で `ground` プロパティとして保存し、グループの `ground` 属性でその名前を示します。`loadTimeSeriesFlood` はそこから `depth` を派生させます。海面の高さ（`seaLevel`）も指定すると、変換関数は `depth` を自身で保存します。既定では陸だけで、`seaDepth` を指定すると海では海面から数えます。津波の陸の浸水深にはこれが必要です（[変換関数](../api/converters/#共通のオプション) を参照）。

頂点が水面の高さだけを持つ CZML のように地盤高のないデータは、地形から地盤高を取れます（`terrain`。`convertRasters` と `convertPolygons` で使えます）。地形には、`addSource` が受け取るものと同じ形の楕円体高の `raster-dem` ソース（decoder は名前でも指定でき、名前は変換関数だけが読みます）か、`TerrainSampler` を渡します。変換関数は、一度でも浸水したすべてのセルの中心で一度だけ地形をサンプリングし、その高さを保存します。`raster-dem` ソースは、`@navaramap/three` の `sampleTerrainMostDetailed` と同じように、エンジンの WASM を使ってサンプリングします。ブラウザでも、`ThreeView` が動かない Node でも使えます。Node ではタイルを `sharp` で復号します。`maxZoom` を指定しなければズーム 20 からサーバーにあるズームまで下りて読み、ないズームごとにタイル 1 枚あたり 1 回のリクエストがかかるので、タイルのある最大ズームを `maxZoom` に指定してください。`TerrainSampler` は `sampleTerrainMostDetailed` と同じ形の関数です。`ThreeView` があれば、`(positions) => view.sampleTerrainMostDetailed(terrainSource, positions)` でビューが表示している地形から取れます。ただし、地形レイヤーで高さを誇張していないときに限ります。この地形はシミュレーションが使った地盤とは別物なので、水が浅いところでは、両者の差が水深を上回ります。水面が地形より低いのに浸水しているセルもあり、その水深は 0 になります。

投影座標は `Projection`（`projection`）で変換します。`PlaneRectangular` は JGD2011 の平面直角座標系（EPSG:6669 から EPSG:6687）で、各組を東向き・北向きの順、つまり測量の Y 列、X 列の順に取ります。

## コマンド

コマンドの引数は設定ファイル一つで、変換関数のオプション（`ConvertConfig`）を、その `"type"` と、拡張子で分からないときは `"format"` とともに書きます。パスと glob パターンはファイルからの相対です。大抵は JSON で足ります。同じオブジェクトを default export する JavaScript モジュールなら、`properties` のコールバックや `VerticalDatum`、`Projection` のインスタンスも書けます。

設定ファイルでは、一部のオプションを API と違う形で書きます。

- `interval`：秒数、または `"30m"`、`"1h"` のような時間。
- `maxLevelError` と `maxErrorShare`（既定は `0.01`）：`tolerance` の各フィールド。
- `properties`：名前ごとに取得元の名前、または `source`、`precision`、`units`、`label`。
- `datum`：`"egm2008"`、`"ellipsoid"`、または `VerticalDatum` を default export するモジュールのパス。
- `terrain`：`addSource` が受け取るものと同じ形の `raster-dem` ソース。`elevationDecoder` には、`ElevationDecoder.terrarium()` なら `"terrarium"` のようにエンジンの decoder の名前（`"japanGSI"`、`"mapbox"`、`"terrarium"`）を書くか、すべてのフィールドを書きます。モジュールなら代わりに `TerrainSampler` を渡せます。
- `projection`：JGD2011 の平面直角座標系の系の EPSG コード（`"EPSG:6669"` から `"EPSG:6687"`）、または `Projection` を default export するモジュールのパス。
- `timePattern`：パターンの文字列。
- `epoch`：日時の文字列。

コマンドは変換関数が書き出した内容を表示し、変換が成功したときにだけ `output` のグループを置き換えます。`output` にある Zarr グループのディレクトリ（`zarr.json` か `.zgroup` を含むもの）は丸ごと削除され、それ以外のディレクトリがあると変換を拒否します。設定のどの階層でも、変換関数が受け取らないキーはエラーになり、最も近い正しいキーを示します。Node 22 以降が必要です。省略可能なピア依存はパッケージと一緒にはインストールされません。EGM2008 の高さを変換するか地形をサンプリングするなら `sharp` を、netCDF-4 を読むなら `h5wasm` をインストールしてください。

```sh
# パッケージをインストール済みの場合
npx navara-flood-zarr flood.json
# インストールしていない場合
npx -p @navaramap/three-flood-mesh -p sharp navara-flood-zarr flood.json
```

`VerticalDatum` を export するモジュールなど、`@navaramap/three-flood-mesh/convert` から import するモジュールを使う場合は、プロジェクトにパッケージをインストールしてください。Node はその import をモジュール自身のディレクトリから上へ探しますが、一回限りの `npx -p` の実行ではそこにインストールされません。

```json
{
  "type": "rasters",
  "inputs": ["csv/flood_*m.csv"],
  "output": "flood.zarr",
  "corners": [
    ["west", "south"],
    ["east", "north"]
  ],
  "ground": "ground",
  "depth": "depth",
  "timePattern": "_(\\d+)m\\.csv$",
  "timeUnit": "minutes",
  "epoch": "2026-01-01T00:00:00Z",
  "interval": "30m",
  "maxLevelError": 0.05,
  "properties": {
    "speed": {
      "source": "speed",
      "precision": 0.001,
      "units": "m/s",
      "label": "flow speed"
    }
  }
}
```

地盤高のない CZML で、楕円体高を Mapbox Terrain-RGB のタイルで配信する [Re:Earth Terrain](https://terrain.reearth.land/) から地盤高を取る場合：

```json
{
  "type": "polygons",
  "input": "flood-simulation.czml",
  "output": "flood.zarr",
  "terrain": {
    "type": "raster-dem",
    "url": "https://terrain.reearth.land/mapterhorn-egm08/mapbox/ellipsoid/{z}/{x}/{y}.webp",
    "maxZoom": 14,
    "elevationDecoder": "mapbox"
  }
}
```

平面直角座標系 9 系の 25 m 格子のセルで、高さが T.P. の場合：

```json
{
  "type": "rasters",
  "inputs": ["result_*.csv"],
  "output": "flood.zarr",
  "center": ["Y", "X"],
  "projection": "EPSG:6677",
  "resolution": 25,
  "level": "level",
  "timePattern": "_(\\d+)\\.csv$",
  "timeUnit": "minutes",
  "epoch": "2024-06-01T00:00:00Z"
}
```

津波シミュレーションの netCDF のラスターを、ラスターの流速を流れの名前で保存して変換する場合（流速の大きさは読み込み時に導出します）：

```json
{
  "type": "rasters",
  "output": "tsunami.zarr",
  "inputs": ["eta/eta_*.nc"],
  "series": { "u": ["u/u_*.nc"], "v": ["v/v_*.nc"] },
  "ground": "bathymetry.nc",
  "groundScale": -1,
  "projection": "EPSG:6674",
  "resolution": 5,
  "timePattern": "_(\\d+)\\.nc$",
  "timeUnit": "seconds",
  "epoch": "2026-01-01T00:00:00Z",
  "interval": 20,
  "properties": { "flow_east": "u", "flow_north": "v" },
  "precision": { "flow_east": 0.01, "flow_north": 0.01 },
  "units": { "flow_east": "m/s", "flow_north": "m/s" }
}
```

### グループの検査

コマンドは `output` を置き換える前に、新しいグループをビューアと同じ方法で読み込んで検査します。次の場合はコマンドが失敗し、`output` は元のまま残ります。端末のプロファイルでビューアが表示できない場合と、データがおかしく見える場合です。

- `desktop` と `mobile`：フレーム数と、水の届くセルとその隣のセルの数が、[Web3D Survey](https://web3dsurvey.com/webgl2/parameters/MAX_ARRAY_TEXTURE_LAYERS) で最も性能の低いデスクトップ（Windows と macOS）とスマートフォン（Android）のテクスチャに収まり、テクスチャが GPU メモリの 1024 MB と 300 MB に収まること。スマートフォンで表示できるのは 255 フレームまでで、グループの読み込みに使うメモリも 300 MB までです（[スマートフォンで表示する](#スマートフォンで表示する) を参照）。デスクトップではこのメモリを表示するだけです。
- 濡れたセルの大半で水面が地面より低い。水位と地面の鉛直基準面や単位が違う場合などです。
- 水のあるセルに地面の高さの値が一つもない。

次の二つは、失敗にはせずに知らせます。一つは、地面の高さがあるのに水深が一つもないグループです。濡れたセルがすべて `seaLevel` より低く、`seaDepth` の既定で海に水深を入れない場合などです。もう一つは、流れの成分が水の広がる向きと逆の場合です。モデルの軸が南向きや西向きの場合や、二つの成分が入れ替わっている場合に起きます。ただし、雨が格子に降って水たまりが上り坂へ満ちる場合も、流れは広がる向きと逆になります。問題ごとに、考えられる原因（設定か元データか）と試すことを示します。`--warn-only` を付けると問題を警告として表示し、グループを書き出します。`--profile=desktop` か `--profile=mobile` を付けると、そのプロファイルだけを検査します。書き出し済みのグループは、ディレクトリか URL を `navara-flood-zarr check` に渡して同じ検査ができます。

```sh
npx navara-flood-zarr flood.json --profile=desktop
npx navara-flood-zarr check https://example.com/flood.zarr
```

### スマートフォンで表示する

スマートフォンは、メモリを使いすぎたページをエラーも出さずに閉じます。グループの読み込みに使うメモリは、ビューアが配列を読む間に一度に持つ量の最大と、テクスチャを送ったあとに持ち続ける時系列とそのテクスチャを合わせた量の、大きい方です。フレーム数、水の届くセルの数、流れの有無で増え、検査が各プロファイルについて表示します。iPhone 12 でフォトリアルな地図と一緒に表示したところ、358 MB の津波は表示でき、400 MB を超えるものではページが閉じました。そこで `mobile` プロファイルの上限を 300 MB にしています。

まずフレームを減らします。水面はフレームの間を補間して描くので、フレームを減らしても見た目はほとんど変わりません。30 分間の津波を 10 秒おき（168 フレーム）に残すと 709 MB、30 秒おき（60 フレーム）では 257 MB で、二つを並べても水の縁がわずかにずれるだけでした。減らすには `interval` を大きくします。`maxLevelError` はほかのステップから補間できないステップを残すので、速く変わる津波ではほとんどのステップが残ります。0.1 m にしても 181 ステップのうち 164 が残りました。なお、フレームを減らすと、フレームから数える値も粗くなります。到達時間は `interval` 刻みになり、二つのフレームの間にある流速のピークは拾えません。

それでも足りなければ、流れを入れずに変換したスマートフォン用のグループを作ります。流れの配列がなくなるので、同じ津波を 20 秒おきに残した場合、流れありの 374 MB が流れなしでは 216 MB になり、ダウンロードも半分になります。代わりに、波は流れに沿って動かなくなり、流速で色分けできなくなります。`resolution` を粗くするのは最後の手段です。セルの大きさを 2 倍にするとノードはおよそ 4 分の 1 になりますが、岸の線が 1 セル分ずれ、建物の間の小さな陸地がつながったり消えたりします。

## API の使い方

Node で、API でファイルに対して変換する場合：

```typescript
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import FileSystemStore from "@zarrita/storage/fs";
import {
  convertRasters,
  VerticalDatum,
  type TerrainPosition,
} from "@navaramap/three-flood-mesh/convert";

// 楕円体から 40 m 上のジオイドを基準とする標高。
class ConstantGeoid extends VerticalDatum {
  readonly name = "geoid at 40 m";
  offsets(positions: TerrainPosition[]) {
    return positions.map(() => 40);
  }
}

await convertRasters({
  inputs: ["flood.csv"].map((path) => ({
    name: basename(path),
    read: () => readFile(path),
  })),
  output: new FileSystemStore("flood.zarr"),
  corners: [
    ["west", "south"],
    ["east", "north"],
  ],
  level: "level",
  time: "time",
  datum: new ConstantGeoid(),
  // 各列を保存する名前。
  properties: { flow_east: "vx", flow_north: "vy" },
  precision: { flow_east: 0.01, flow_north: 0.01 },
  units: { flow_east: "m/s", flow_north: "m/s" },
});
```

ブラウザで、ユーザーが選んだファイルを、`ThreeView` が表示している地形から地盤高を取りながらメモリ上に変換して表示する場合：

```typescript
import { convertPolygons } from "@navaramap/three-flood-mesh/convert";
import { loadTimeSeriesFlood } from "@navaramap/three-flood-mesh";

const store = new Map<string, Uint8Array>();
await convertPolygons({
  input: fileInput.files[0],
  output: store,
  resolution: 25,
  terrain: (positions) =>
    view.sampleTerrainMostDetailed(terrainSource, positions),
  properties: ["depth"],
  precision: { depth: 0.01 },
});
const series = await loadTimeSeriesFlood({ store });
```
