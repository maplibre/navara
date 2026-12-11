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

`motion.update({ targets })` はリストを置き換えます。リストから外したメッシュと、削除したモーションのすべてのターゲットは、再び自身の `children` を描きます。ターゲットのメッシュを削除すると、モーションのターゲットからも外れます。

ターゲットが次のいずれかのとき、`addMotion()` と `update()` は例外を投げ、何も変更しません。

- 別のビューのメッシュ
- モーションが動かせないメッシュ
- 2 回挙げられたメッシュ
- すでに別のモーションが動かしているメッシュ（1 つのメッシュを動かせるモーションは同時に 1 つです）

モーションがメッシュを動かしている間、メッシュのインスタンス操作メソッド（`add()`、`removeAt()`、`updateAt()`、`clear()`、`replaceAll()`）は例外を投げ、`children` の更新は保持されますが描かれず、メッシュ自身の配置（`position`、`geodetic` などの変換プロパティ）は使われません。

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

オブジェクトが変わったら `this.rebuild()` を呼びます。すべてのターゲットが新しいソースを受け取り、その後で古いソースが解放されます。毎フレームの処理は `update(time)` に実装します。描画するフレームの描画前に呼ばれます。ビューは変化があったフレームだけを描画するので、時間とともに動き続けるモーションでは `view.animation = true` を設定します。

### MotionSource

| フィールド                 | 型                                                                                      | 説明                                                                                                                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shader`                   | `MotionShader`                                                                          | オブジェクトを配置する GLSL                                                                                                                                                                          |
| `objects` | `Int32Array` | 全オブジェクトのインデックスを描画順に並べた配列。 |
| `object(index)`            | `(index: number) => MotionObject`                                                       | `index` のオブジェクトを `{ id, properties, color? }` で返す。ピックは `id` と `properties` を通知し、ターゲットは `color` を使う                                                                    |

### MotionShader

| フィールド | 型                                 | 説明                                                                                    |
| ---------- | ---------------------------------- | --------------------------------------------------------------------------------------- |
| `vertex`   | `string`                           | すべてのターゲットの頂点シェーダーに挿入される GLSL。`nvr_motionPose`（下記）を定義する |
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
view.animation = true; // 軌道はフレームごとに動く

const spheres = view.addMesh<InstancedSphereMeshDesc>({
  spheres: { motionInstance: { radius: 20 } },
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
| マテリアルが組み込みのマテリアルか、頂点シェーダーに `#include <common>`、`void main() {`、`#include <project_vertex>` を持つ `ShaderMaterial` である。`RawShaderMaterial` は拒否される | モーションは `<common>` の後に GLSL を挿入し、`<project_vertex>` の代わりに動かした位置を投影する |
| 追加した頂点コードが `modelMatrix` と `modelViewMatrix` を読まない | どちらもモーションが配置した位置を含まない。`#include <worldpos_vertex>` の後の `worldPosition` か、`#include <project_vertex>` の後の `mvPosition` を読む |
| 追加した頂点コードが `instanceMatrix` と `normalMatrix` を `main()` の中でだけ読む | モーションは `main()` の先頭でこれらを置き換える |
| メッシュが独自の `customDepthMaterial` を持たない | モーションは影を自身の深度マテリアルで描く。マテリアルの `alphaTest`、`alphaMap`、`map`、`displacementMap` は影にも適用される |
| 複数のマテリアルで影を落とすメッシュでは、影の切り抜き（`alphaTest` と `map` または `alphaMap`）と変位（`displacementMap`）がマテリアル間で同じである | モーションはメッシュに深度マテリアルを 1 つだけ与え、three はそれをすべてのマテリアル向けに 1 度だけコンパイルする。そろわないときは、マテリアルごとにメッシュを分ける |
| 影を落とすメッシュでは、追加した頂点コードが `transformed` を動かさない | そのコードは影の描画では実行されない。`displacementMap` を使うか、`castShadow` を `false` にする |
| 動かしている間は、マテリアルの `onBeforeCompile` とそれが作るシェーダーを変えない | 検査はモーションがメッシュを束縛するときに行われ、three は各プログラムを 1 度だけコンパイルする。変えるときは、メッシュを `targets` から外して変更し、戻す。戻したときに再び検査される |

`MeshDesc` は、`motionMeshes()` が返すメッシュ（`raw` がメッシュならそれ、そうでなければその下の `InstancedMesh`）に対して、これらの検査で `checkMotion` を実装しています。`bindMotion` が別のメッシュを動かす target は `motionMeshes()` を、自前のシェーダーでインスタンスを置く target（`points`）は `checkMotion` を override します。組み込みの `spheres`、`boxes`、`cylinders`、`planes`、`gltfModels` の Descriptor もこれで検査されます。

### InstancedMeshDesc のサブクラスでは

protected の `moveInstances(binding, instance, options)` を呼びます。`binding` のオブジェクトごとに 1 つのインスタンスを、`instance` でオブジェクトの座標系に配置して描きます（オブジェクト自身の `color` は `instance` の色より優先されます）。`undefined` を渡すと、Descriptor 自身のインスタンスを再び描きます。動かされている間は `movedByMotion` が `true` で、インスタンス操作メソッドは例外を投げます。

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
    this.moveInstances(binding, { scale: { x: 10, y: 10, z: 10 } }, {
      minimumPixelSize: 4, // 画面上の直径の最小値（ピクセル）
      // Custom Descriptor の「Instanced Mesh Picking」の getter。ピックがモーションのオブジェクトとして通知される。
      batchIds: () => this.batchIds,
    });
  }
}
```

### 任意の InstancedMesh では

`applyInstanceMotion(meshes, binding, options)` は、各メッシュのインスタンス `i` をオブジェクト `binding.objects[i]` に追従させ、その `instanceMatrix` でオブジェクトの座標系に配置します。影を含むすべてのパスでメッシュを動かし、元に戻す関数を返します。先にメッシュのインスタンス数を `binding.objects.length` にしておき、マテリアルを共有するメッシュはまとめて渡します。`InstancedMesh` でないメッシュ、`RawShaderMaterial`、独自の `customDepthMaterial`、影の切り抜きや変位がマテリアル間で異なる影を落とすメッシュ、オブジェクト数と異なるインスタンス数に対しては、何も変えずに例外を投げます。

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

## 関連リソース

- [Motion Descriptor](../../../three_default_descs/motion-desc/about/): 組み込みのモーションと、それが動かせるメッシュ
- [SampledPositionMotionDesc](../../../three_default_descs/motion-desc/sampled-position-motion-desc/): 時刻ごとの位置に沿って動くオブジェクト
- [Custom Descriptor](../../../three/core/custom-desc/): 他の種類の Descriptor とそのライフサイクル
