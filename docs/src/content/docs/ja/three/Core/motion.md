---
title: Motion
description: 他のメッシュのインスタンスを時間とともに動かすモーション Descriptor と、独自のモーションやターゲットの書き方
sidebar:
  order: 1075
since: 0.3.2
---

モーションは、他のメッシュのインスタンスを時間とともに動かす Descriptor です。各オブジェクトの位置と向きを GPU 上で決め、自身は何も描きません。`targets` のメッシュがオブジェクトごとに 1 つのインスタンスをモーションの決めた位置に描くので、CPU でオブジェクトごとの処理をせずにインスタンスが動きます。

モーションが決めるのはオブジェクトの姿勢（時間ごとの位置と向き）だけです。地物の色やスタイルを時間とともに変えるには、[FeatureEvaluator](../../../three/api/feature-evaluator/#transition-type) の transition を使います。

組み込みのモーションと、それが動かせるメッシュは [Motion Descriptor](../../../three_default_descs/motion-desc/about/) にあります。

## モーションの追加

`view.addMotion()` はモーションを追加し、`MotionHandle` を返します。`addMesh()` と同じく設定オブジェクトのキーでモーションを選び、`targets` に動かすメッシュを挙げます。

```typescript
import ThreeView from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import type {
  InstancedGltfModelMeshDesc,
  InstancedPointMeshDesc,
  SampledPositionMotionDesc,
} from "@navaramap/three-default-descs";

const view = new ThreeView<DefaultDescriptions>();
view.addPlugin(new DefaultPlugin());
await view.init();

const buses = view.addMesh<InstancedGltfModelMeshDesc>({
  gltfModels: { url: "/models/bus.glb" },
});
const points = view.addMesh<InstancedPointMeshDesc>({ points: {} });

const t0 = Date.parse("2026-01-01T09:00:00Z");
const objects = [
  {
    id: "bus-1",
    times: [t0, t0 + 600_000],
    positions: [139.7671, 35.6812, 0, 139.7745, 35.6866, 0],
    properties: { kind: "bus" },
  },
  {
    id: "walker-1",
    times: [t0, t0 + 600_000],
    positions: [139.766, 35.681, 0, 139.769, 35.684, 0],
    properties: { kind: "walk" },
  },
];

const motion = view.addMotion<SampledPositionMotionDesc>({
  sampledPositions: { objects, time: t0 + 300_000 },
  targets: [
    { mesh: buses, filter: ({ properties }) => properties.kind === "bus" },
    { mesh: points, filter: ({ properties }) => properties.kind === "walk" },
  ],
});
```

### targets

`targets` にメッシュのハンドルか `{ mesh }` を渡すと全オブジェクトを描きます。描くオブジェクトを絞るには `{ mesh, filter }` を渡します。

`filter: (object: MotionObject) => boolean` は副作用のない同期関数です。`true` を返したオブジェクトを描きます。ターゲットを接続するときとオブジェクト集合を作り直すときに評価します。同じ集合を別の条件で絞るには、`motion.update({ targets })` に新しい関数を渡します。`filter` が例外を投げるか真偽値以外を返すと、エラーがログに出て、そのターゲットは何も描きません。

```typescript
motion.update({
  targets: [
    {
      mesh: buses,
      filter: ({ properties }) => {
        const vehicle = properties.vehicle as { kind?: string } | undefined;
        return vehicle?.kind === "bus" && properties.inService === true;
      },
    },
  ],
});
```

`motion.update({ targets })` はリストを置き換えます。`filter` が変わったターゲットは割り当て直されます。リストから外したメッシュと、削除したモーションのすべてのターゲットは、再び自身の `children` を描きます。ターゲットのメッシュを削除すると、モーションのターゲットからも外れます。

ターゲットが次のいずれかのとき、`addMotion()` と `update()` は例外を投げ、何も変更しません。

- 別のビューのメッシュ
- モーションが動かせないメッシュ
- 2 回挙げられたメッシュ
- すでに別のモーションが動かしているメッシュ（1 つのメッシュを動かせるモーションは同時に 1 つです）

モーションがメッシュを動かしている間、メッシュのインスタンス操作メソッド（`add()`、`removeAt()`、`updateAt()`、`clear()`、`replaceAll()`）は例外を投げ、`children` の更新は保持されますが描かれません。メッシュの `geodetic`、`matrix`、`matrixWorld` の代わりに各オブジェクトの座標系が使われ、`points` 以外の組み込みのターゲットは、メッシュの `position`、`rotation`、`scale` で各インスタンスをその座標系の中に置きます。組み込みの各ターゲットが描くものと、インスタンスを遠くからでも見えるようにする設定の `minimumPixelSize` は、[Motion Descriptor](../../../three_default_descs/motion-desc/about/#ターゲット) を参照してください。

### MotionHandle

| プロパティ / メソッド | 型        | 説明                                                                     |
| --------------------- | --------- | ------------------------------------------------------------------------ |
| `id`                  | `string`  | モーションの一意な識別子                                                 |
| `visible`             | `boolean` | 取得と設定。`false` の間、モーションが動かすすべてのインスタンスが隠れる |
| `ref`                 | `T`       | モーション Descriptor。`getPosition()` などのメソッドに使う              |
| `update(updates)`     | `void`    | 設定の部分更新                                                           |
| `delete()`            | `void`    | モーションを削除する。ターゲットは再び自身の `children` を描く           |

### モーションの検索

`view.motions` は、`addMotion()` で追加されて削除されていないモーションを、追加した順に列挙します。Descriptor やプラグインからは、`ctx.findMotion(key)` が `key`（例: `"sampledPositions"`）で登録された最初のアクティブなモーションを返します。見つからなければ `undefined` です。

```typescript
for (const motion of view.motions) {
  console.log(motion.id, motion.visible);
}
```

## Custom Motion Desc

モーションは `MotionDesc` を継承し、2 つのメソッドを実装します。

| メソッド                | 説明                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `createSource()`        | モーションが動かすもの（`MotionSource`）を返す。動かすものがないときは `undefined`。モーションの作成時と `rebuild()` のたびに呼ばれる |
| `disposeSource(source)` | どのターゲットも読まなくなったソースを解放する                                                                                        |

オブジェクトが変わったら `this.rebuild()` を呼びます。すべてのターゲットが新しいソースを受け取り、その後で古いソースが解放されます。フレームごとの処理は `update(time)` に実装します。描画するフレームの前に呼ばれます。ビューは変化があったフレームだけを描画するので、時間とともに動き続けるモーションは `update(time)` の中で `this.requestUpdate()` を呼びます。これで次のフレームも描画されます。

### MotionSource

| フィールド                 | 型                                                                                      | 説明                                                                                                                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shader`                   | `MotionShader`                                                                          | オブジェクトを配置する GLSL                                                                                                                                                                          |
| `objects` | `Int32Array` | 全オブジェクトのインデックスを描画順に並べた配列。 |
| `object(index)`            | `(index: number) => MotionObject`                                                       | `index` のオブジェクトを `{ id, properties, color? }` で返す。ピックは `id` と `properties` を通知し、ターゲットは `color` を使う                                                                    |

### MotionShader

| フィールド | 型                                 | 説明                                                                                    |
| ---------- | ---------------------------------- | --------------------------------------------------------------------------------------- |
| `vertex`   | `string`                           | すべてのターゲットの頂点シェーダーに挿入される GLSL。`#include <common>` の後、`<common>` のないシェーダーでは先頭に入る。シェーダーが `<common>` を含むターゲットでは、`PI` など `<common>` の定義を使える。組み込みのマテリアルと、`setupMaterialForMRT` で設定したマテリアルは含むが、`points` ターゲットのシェーダーは含まない。`nvr_motionPose`（下記）を定義する |
| `uniforms` | `Record<string, IUniform>`         | `vertex` が読む uniform。`value` を変えると、再コンパイルせずにオブジェクトが動く       |
| `defines`  | `Record<string, number \| string>` | `vertex` が読む define                                                                  |
| `cacheKey` | `string`                           | `vertex` か `defines` が異なるプログラムを区別するキー                                  |

`vertex` は次の関数を定義します。

```glsl
bool nvr_motionPose(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes);
```

- `object` は、`objects` に含まれるオブジェクトのインデックスです。
- `positionHigh` と `positionLow` は、オブジェクトの ECEF 位置を `encodePositionRTE()` と同じく上位と下位に分けたものです。
- `axes` はオブジェクトの軸を単位ベクトルの列で持ちます。+Y が上、+Z が向いている方向、+X がその左です（+X = +Y × +Z、glTF モデルの座標系）。
- オブジェクトを表示しない間は `false` を返します。

モーションの `visible` が `false` の間は基底クラスが全オブジェクトを隠すので、`nvr_motionPose` で扱う必要はありません。

### 実装例

`count` 個のオブジェクトを円周上で動かし、`period` 秒で 1 周させるモーションです。

```typescript
import ThreeView, {
  MotionDesc,
  eastNorthUpToFixedFrame,
  encodePositionRTE,
  geodeticToVector3,
  type MotionConfig,
  type MotionSource,
  type MotionUpdate,
  type ViewContext,
} from "@navaramap/three";
import { Vector3 } from "three";

type OrbitDescription = {
  center: { lng: number; lat: number; height: number };
  radius: number; // メートル
  period: number; // 1 周の秒数
  count: number;
};
export type OrbitMotionConfig = MotionConfig & { orbit?: OrbitDescription };
type OrbitMotionUpdate = MotionUpdate & { orbit?: Partial<OrbitDescription> };

const POSE = /* glsl */ `
uniform vec3 orbitCenterHigh;
uniform vec3 orbitCenterLow;
uniform vec3 orbitEast;
uniform vec3 orbitNorth;
uniform vec3 orbitUp;
uniform float orbitRadius;
uniform float orbitAngle;

bool nvr_motionPose(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes) {
    float a = orbitAngle + 6.28318530718 * float(object) / float(ORBIT_COUNT);
    positionHigh = orbitCenterHigh;
    positionLow = orbitCenterLow + (orbitEast * cos(a) + orbitNorth * sin(a)) * orbitRadius;
    vec3 ahead = orbitNorth * cos(a) - orbitEast * sin(a);
    axes = mat3(cross(orbitUp, ahead), orbitUp, ahead);
    return true;
}
`;

export class OrbitMotionDesc extends MotionDesc<
  OrbitMotionConfig,
  OrbitMotionUpdate
> {
  private orbit: OrbitDescription;
  private uniforms = {
    orbitCenterHigh: { value: new Vector3() },
    orbitCenterLow: { value: new Vector3() },
    orbitEast: { value: new Vector3() },
    orbitNorth: { value: new Vector3() },
    orbitUp: { value: new Vector3() },
    orbitRadius: { value: 0 },
    orbitAngle: { value: 0 },
  };

  constructor(view: ThreeView, ctx: ViewContext, config: OrbitMotionConfig) {
    super(view, ctx, config);
    if (!config.orbit) throw new Error("orbit config is required");
    this.orbit = config.orbit;
  }

  protected createSource(): MotionSource {
    const { center, radius, count } = this.orbit;
    const u = this.uniforms;
    const origin = geodeticToVector3(center);
    encodePositionRTE(origin, u.orbitCenterHigh.value, u.orbitCenterLow.value);
    const frame = eastNorthUpToFixedFrame(origin);
    u.orbitEast.value.setFromMatrixColumn(frame, 0).normalize();
    u.orbitNorth.value.setFromMatrixColumn(frame, 1).normalize();
    u.orbitUp.value.setFromMatrixColumn(frame, 2).normalize();
    u.orbitRadius.value = radius;
    return {
      shader: {
        vertex: POSE,
        uniforms: u,
        defines: { ORBIT_COUNT: count },
        cacheKey: `orbit|${count}`,
      },
      objects: Int32Array.from({ length: count }, (_, i) => i),
      object: (index) => ({ id: index, properties: {} }),
    };
  }

  protected disposeSource(): void {
    // 解放するものはない。uniform は次のソースでも使う。
  }

  override onUpdateConfig(updates: OrbitMotionUpdate): void {
    super.onUpdateConfig(updates);
    if (!updates.orbit) return;
    this.orbit = { ...this.orbit, ...updates.orbit };
    this.rebuild();
  }

  // 前のフレームからの時間だけ進めるので、period を変えても速さが変わるだけで位置は飛ばない。
  private lastTime?: number;
  update(time: number): void {
    if (this.lastTime !== undefined) {
      this.uniforms.orbitAngle.value +=
        (((time - this.lastTime) / 1000) * 2 * Math.PI) / this.orbit.period;
    }
    this.lastTime = time;
    // ビューは要求されたフレームだけを描画する。
    this.requestUpdate();
  }
}
```

### 登録と使用

`view.init()` の後でクラスを登録し、設定のキーをビューの型に加えます。

```typescript
import ThreeView from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import type { InstancedSphereMeshDesc } from "@navaramap/three-default-descs";

const view = new ThreeView<
  DefaultDescriptions | { motion: OrbitMotionConfig }
>();
view.addPlugin(new DefaultPlugin());
await view.init();
view.registerMotion("orbit", OrbitMotionDesc);

const spheres = view.addMesh<InstancedSphereMeshDesc>({
  scale: { x: 20, y: 20, z: 20 }, // 半径 20 m
  spheres: {},
});
const orbit = view.addMotion<OrbitMotionDesc>({
  orbit: {
    center: { lng: 139.7671, lat: 35.6812, height: 300 },
    radius: 500,
    period: 60,
    count: 12,
  },
  targets: [spheres],
});

orbit.update({ targets: [] }); // 球は再び自身の children を描く
```

## Custom Motion Target

モーションが動かせるメッシュ Descriptor は `MotionTarget` を実装します。

```typescript
interface MotionTarget {
  bindMotion(binding: MotionBinding | undefined): void;
  checkMotion?(binding: MotionBinding): void;
}
```

モーションは、メッシュを動かし始めたときと、メッシュに渡すものが変わったときに `bindMotion(binding)` を呼び、止めるときに `bindMotion(undefined)` を呼びます。`undefined` を受け取ったメッシュは、再び自身のインスタンスを描きます。

モーションは各 `bindMotion(binding)` の前に、同じ binding で `checkMotion(binding)` を呼びます。メッシュがその binding を描けないとき、`checkMotion` は何も変えずに例外を投げます。このとき `addMotion` と `update({ targets })` は、モーションとメッシュの名前と理由の一覧を含むエラーを投げ、その呼び出しのどの target も動かしません。オブジェクト（`sampledPositions.objects`）も差し替える update では、代わりに `console.warn` で警告し、その target を外します。`checkMotion` を持たない target は、`bindMotion` で例外を投げることでしか拒否できません。そのときモーションはエラーを `console.error` でログに出し、そのメッシュを手放して `targets` から外します。ほかの target はそのまま動きます。

| `MotionBinding` のフィールド | 型                                | 説明                                                                                                                                                                                                                |
| ---------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `motionId`                   | `string`                          | モーションの id                                                                                                                                                                                                     |
| `shader`                     | `MotionShader`                    | モーションの GLSL。その `vertex` は `bool nvr_motion(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes)` を定義する。引数は `nvr_motionPose` と同じで、モーションが非表示の間も `false` を返す |
| `objects`                    | `Int32Array`                      | インスタンスごとの、追従するオブジェクト                                                                                                                                                                            |
| `object(index)`              | `(index: number) => MotionObject` | `index`（`objects` の値）のオブジェクト。その `id`、`properties`、`color` に使う                                                                                                                                    |

`InstancedMesh` のシェーダーの処理は 2 つのヘルパーが行い、`checkInstanceMotion` がそれを検査します。

### 動かすメッシュの要件

モーションが動かすメッシュは、次の要件を満たします。満たさないメッシュは `checkInstanceMotion` が理由ごとの直し方とともに拒否します。モーションの追加後に作られたり作り直されたりしたメッシュ（後から読み込まれる glTF モデルなど）は、その時点で検査されます。拒否は `console.error` でログに出て、メッシュは自身のインスタンスを描きます。動かしている間に影を落とし始めたメッシュは、影の描画時に検査されます。拒否はログに出て、モーションが手放すまでメッシュは非表示になります。

| 要件 | 理由 |
| --- | --- |
| メッシュが `InstancedMesh` である | モーションは各インスタンスを `instanceMatrix` で配置する |
| マテリアルが組み込みのマテリアルか、頂点シェーダーに `void main() {` を持つ `ShaderMaterial` である。`RawShaderMaterial` は拒否される | モーションは `main()` の先頭でインスタンスを配置する。モーションの GLSL は、three がほかのマテリアルに宣言する行列と attribute を読む |
| 頂点シェーダーが頂点の位置を `instanceMatrix` と `modelViewMatrix` から求める。`#include <common>` があるときは、その後で求める | モーションは動かした位置を[これらの行列](#動かしている間の頂点シェーダーの行列)で渡す。`#include <common>` より前ではまだメッシュ自身の値なので、そこで読むと拒否される（検査は three が `#include` を展開する前のソースを読むので、そこで include した chunk の中の読み取りは見つけられない）。独自の uniform から求めた位置（メッシュ自身の位置を基準にした投影など）は誤った場所に描かれ、検査でも見つけられない |
| メッシュが独自の `customDepthMaterial` を持たない | モーションは影を自身の深度マテリアルで描く。マテリアルの `alphaTest`、`alphaMap`、`map`、`displacementMap` は影にも適用される |
| 複数のマテリアルで影を落とすメッシュでは、影の切り抜き（`alphaTest` と `map` または `alphaMap`）と変位（`displacementMap`）がマテリアル間で同じである | モーションはメッシュに深度マテリアルを 1 つだけ与え、three はそれをすべてのマテリアル向けに 1 度だけコンパイルする。そろわないときは、マテリアルごとにメッシュを分ける |
| 影を落とすメッシュでは、追加した頂点コードが頂点を動かさない。`transformed` も、three の chunk を使わないシェーダーでは投影する位置も動かさない | モーションは影を自身の `MeshDepthMaterial` で描き、そのコードは実行されない。`displacementMap` を使うか、`castShadow` を `false` にする。検査が見つけるのは `transformed` を動かすコードだけ |
| 動かしている間は、マテリアルの `onBeforeCompile` とそれが作るシェーダーを変えない | 検査はモーションがメッシュを束縛するときに行われ、three は各プログラムを 1 度だけコンパイルする。変えるときは、メッシュを `targets` から外して変更し、戻す。戻したときに再び検査される |

`MeshDesc` は、`motionMeshes()` が返すメッシュ（`raw` がメッシュならそれ、そうでなければその下の `InstancedMesh`）に対して、これらの検査で `checkMotion` を実装しています。`bindMotion` が別のメッシュを動かす target は `motionMeshes()` を、自前のシェーダーでインスタンスを置く target（`points`）は `checkMotion` を override します。組み込みの `spheres`、`boxes`、`cylinders`、`planes`、`gltfModels` の Descriptor もこれで検査されます。

### 動かしている間の頂点シェーダーの行列

メッシュを動かしている間、モーションの GLSL はマテリアルの頂点シェーダーの `#include <common>` の直後（`<common>` がなければ先頭）に置かれ、three の行列はその後のコード全体（`main()` より前の関数も含む）で動かした値を持ちます。three の chunk（`<project_vertex>`、`<worldpos_vertex>`、`<defaultnormal_vertex>`）はこれをそのまま読み、追加したコードからも読めます。

| 名前 | 動かしている間に持つ値 |
| --- | --- |
| `instanceMatrix` | ワールドの軸でのインスタンスの配置。物体の軸 × `minimumPixelSize` のための拡大 × インスタンス自身の `instanceMatrix`（`modelMatrixIsLocal` ではさらにメッシュの `matrixWorld`） |
| `modelViewMatrix` | ビューの回転に、そのパスのカメラ（通常のカメラ、影ではライトのカメラ）から見た物体の位置の平行移動を加えたもの。high と low に分けて求めるので、原点から遠くでもセンチメートルの精度を保つ |
| `modelMatrix` | 地球上の物体の位置（ECEF、メートル）への平行移動 |
| `normalMatrix` | ビューの回転 |

`modelMatrix` は位置を 32 ビット浮動小数点数で持つため、地球の半径では 0.5 m 程度に丸まります。その誤差を許す値（影のための `worldPosition`）に使い、投影には `modelViewMatrix` を使います。

モーションの GLSL より後のコードは、メッシュ自身の行列を読めません。動かしている間、これらの名前は動かした値だけを持ちます。`nvr_mo` または `NVR_MO` で始まる名前は Motion と組み込みのモーションが使うので、シェーダーで宣言しないでください。

### InstancedMeshDesc のサブクラスでは

protected の `moveInstances(binding, options?)` を呼びます。`binding` のオブジェクトごとに 1 つのインスタンスを、メッシュの `position`、`rotation`、`scale` でオブジェクトの座標系に配置し、オブジェクトに `color` があればマテリアルの色に掛け合わせます。`options.minimumPixelSize`（既定値 `0`）は、画面上のインスタンスの直径の最小値（ピクセル）で、ジオメトリのバウンディング球について測ります。`undefined` を渡すと、Descriptor 自身のインスタンスを再び描きます。動かされている間は `movedByMotion` が `true` で、インスタンス操作メソッドは例外を投げます。

```typescript
import {
  InstancedMeshDesc,
  type MotionBinding,
  type MotionTarget,
} from "@navaramap/three";

class MyInstancedDesc
  extends InstancedMeshDesc</* ... */>
  implements MotionTarget
{
  bindMotion(binding: MotionBinding | undefined): void {
    this.moveInstances(binding, {
      minimumPixelSize: 4, // 画面上の直径の最小値（ピクセル）
      // Custom Descriptor の「Instanced Mesh Picking」の getter。ピックがモーションのオブジェクトとして通知される。
      batchIds: () => this.batchIds,
    });
  }
}
```

### 任意の InstancedMesh では

`applyInstanceMotion(meshes, binding, options)` は、各メッシュのインスタンス `i` をオブジェクト `binding.objects[i]` に追従させ、その `instanceMatrix` でオブジェクトの座標系に配置します。影を含むすべてのパスでメッシュを動かし、元に戻す関数を返します。モーションが各ジオメトリに加えるオブジェクト番号（属性 `nvr_motionObject`、メッシュが描けるインスタンス 1 つにつき float 1 つ）は、元に戻した後もジオメトリに残ります。次の束縛はそれを使い回し、ジオメトリを dispose すると three が解放します。ジオメトリの属性として残るので、`clone()`、`toJSON()`、ジオメトリの結合からも見えます。より多くのインスタンスを描けるメッシュで束縛すると、より大きいものに置き換わり、置き換えられた方は three が解放しません。先にメッシュのインスタンス数を `binding.objects.length` にしておき、マテリアルかジオメトリを共有するメッシュはまとめて渡します。`InstancedMesh` でないメッシュ、`RawShaderMaterial`、独自の `customDepthMaterial`、影の切り抜きや変位がマテリアル間で異なる影を落とすメッシュ、別の呼び出しが動かしているジオメトリ、オブジェクト数と異なるインスタンス数に対しては、何も変えずに例外を投げます。

option `skin` :since[0.3.2] は、メッシュの頂点を曲げる `SkinnedMesh` を返します。three がその `SkinnedMesh` を描くのと同じように、インスタンスを置く前に頂点をスキンで曲げます。スキンのないメッシュには `undefined` を返します。メッシュのジオメトリにはスキンの `skinIndex` と `skinWeight` が必要です（`SkinnedMesh` のジオメトリを使います）。マテリアルは 1 つのスキンで描かれるので、スキンのあるメッシュにはそれぞれ専用のマテリアルを持たせます。`SkinnedMesh` 自体は描かれないので three は更新しません。各フレームを描く前に骨の姿勢を決め、`skeleton.update()` を呼んでください。骨格のない `SkinnedMesh`、スキンの属性のないジオメトリ、別のスキン（またはスキンなし）のメッシュと共有するマテリアルに対しては、何も変えずに例外を投げます。`checkInstanceMotion` にも 4 つ目の引数で同じ `skin` を渡します。

```typescript
// モデルのスキンのあるノードごとに InstancedMesh を 1 つ、専用のマテリアルで作る
// （ここではマテリアルが 1 つのノード。組み込みマテリアルの `clone()` は、
// 自分で設定した `defines` を引き継がない）
const material = (skinned.material as MeshStandardMaterial).clone();
const mesh = new InstancedMesh(skinned.geometry, material, count);
const undo = applyInstanceMotion([mesh], binding, {
  radius: 1,
  modelMatrixIsLocal: true,
  skin: () => skinned,
});
// 毎フレーム：骨の姿勢を決めてから（AnimationMixer など）、モデルの scene 全体を
// 更新する。glTF の骨は SkinnedMesh の下にはない
gltf.scene.updateMatrixWorld(true);
skinned.skeleton.update();
mesh.matrixWorld.copy(skinned.matrixWorld);
```

`checkInstanceMotion(ctx, meshes, binding)` は、さらに three がコンパイルするシェーダーのソースに各マテリアル自身の `onBeforeCompile` を適用し、その結果から描画時と同じ方法で動かした頂点シェーダーを作って、[要件](#動かすメッシュの要件)と照らし合わせます。コンパイルはせず、マテリアルも変えません。`MeshDesc` の `checkMotion` がこれを呼びます。`checkMotion` を override するときは、その中から呼びます。メッシュを動かしている間は別のシェーダーを作る `onBeforeCompile` は、呼び出し時点の状態で検査されるので、先に動かしている状態にしておきます。

```typescript
import {
  MeshDesc,
  applyInstanceMotion,
  type MotionBinding,
  type MotionTarget,
} from "@navaramap/three";
import type { InstancedMesh } from "three";

class MyMeshDesc extends MeshDesc</* ... */> implements MotionTarget {
  private instanced?: InstancedMesh; // createMesh() で作る
  private undo?: () => void;

  // MeshDesc の checkMotion が、createMesh() が返す InstancedMesh（raw）を検査する
  bindMotion(binding: MotionBinding | undefined): void {
    this.undo?.();
    this.undo = undefined;
    const mesh = this.instanced;
    if (!mesh || !binding) return; // メッシュ自身のインスタンスを再び描く
    mesh.count = binding.objects.length;
    this.undo = applyInstanceMotion([mesh], binding, {
      radius: 1, // minimumPixelSize のための、インスタンス 1 つの半径（インスタンス自身の単位）
      minimumPixelSize: 4,
      label: this.id, // 報告するエラーでメッシュを名指しする
    });
  }
}
```

### モーションが動かせる ShaderMaterial

モーションが動かせる最小の頂点シェーダーは、頂点を `instanceMatrix` と `modelViewMatrix` で投影し、法線を `normalMatrix` と `instanceMatrix` で回します。

```typescript
import { setupMaterialForMRT } from "@navaramap/three";
import { ShaderMaterial } from "three";

const material = new ShaderMaterial({
  vertexShader: /* glsl */ `
    varying vec3 vNormal;
    void main() {
      vNormal = normalize(normalMatrix * mat3(instanceMatrix) * normal);
      gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: /* glsl */ `
    varying vec3 vNormal;
    void main() {
      float light = 0.4 + 0.6 * max(dot(normalize(vNormal), vec3(0.0, 0.0, 1.0)), 0.0);
      gl_FragColor = vec4(vec3(0.2, 0.8, 1.0) * light, 1.0);
    }`,
});
// vNormal を G-buffer に書き、#include <common> と対数深度の chunk を加える
setupMaterialForMRT(material, { normal: "vNormal" });
```

- `void main() {`：モーションはその先頭でインスタンスを配置する。
- `projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0)`：動かした位置は、これらの行列を通してだけ頂点に届く。
- `normalMatrix * mat3(instanceMatrix) * normal`：動かしたインスタンスのビュー空間の法線。インスタンス自身の `instanceMatrix` がどの軸も同じ倍率で拡大するときに限る。軸ごとに倍率が違うときは、それを補正する three の `<defaultnormal_vertex>` を使う。

`setupMaterialForMRT` は、`#include <common>` を持たない頂点シェーダーの先頭にそれを加えます。そのためモーションの GLSL はそこに入り、自分で書いたコードはすべて動かした行列を読みます。頂点シェーダーで three の機能（フォグ、モーフターゲット）を使うときは、組み込みのシェーダーと同じく three の chunk で組みます。`main()` より前に `#include <common>`、その中に `<begin_vertex>` と `<project_vertex>` を置きます。

## 関連リソース

- [Motion Descriptor](../../../three_default_descs/motion-desc/about/): 組み込みのモーションと、それが動かせるメッシュ
- [SampledPositionMotionDesc](../../../three_default_descs/motion-desc/sampled-position-motion-desc/): 時刻ごとの位置に沿って動くオブジェクト
- [Custom Descriptor](../../../three/core/custom-desc/): 他の種類の Descriptor とそのライフサイクル
