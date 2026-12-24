# メッシュ LoD

階層内の対象メッシュを、元メッシュ（レベル 0）と簡略化メッシュ（レベル 1〜）を持つ `AutoLod` に置き換えます。
`AutoLod` は `THREE.LOD` のサブクラスで、レンダラが毎フレーム `update` を呼ぶので、置き換えた後は
普通に `renderer.render` するだけです。

![表示中のレベルで色分けした glTF ビューア。カメラの移動でレベルが切り替わる](/images/lod-levels.gif)

_表示中のレベルで色分け（L0 緑 → L1 黄 → L2 橙 → L3 赤 → L4 紫）。カメラが動くと、近いものは細かく、遠いものは
粗いレベルにクロスフェードで切り替わる（分かりやすくするため pixelError を小さくしている）_

## 流れ

```ts
import { buildLodAsync, SimplifyWorkerPool, updateLodThresholds } from 'three-auto-lod';

const pool = new SimplifyWorkerPool(); // 複数回ビルドするなら使い回す

const { root, lods, stats } = await buildLodAsync(gltf.scene, {
  pool,
  onProgress: (done, total) => console.log(`${done} / ${total}`),
});
scene.add(root);

updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2);

window.addEventListener('resize', () => {
  // ビューポートの高さ・fov が変わったら距離を計算し直す
  updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2);
});

// 使い終わったら
pool.dispose();
```

- 既定では入力の **clone** に対して置き換えます（入力は変更しません）。`inPlace: true` で入力をそのまま書き換えます。
- 同じジオメトリを共有するメッシュは 1 回だけ簡略化します。
- 簡略化後のジオメトリは **元の頂点属性を共有し、index だけが新しい** ので、追加のメモリは index 分だけです。
- `AutoLod` のレイキャストは、表示中のレベルにかかわらずレベル 0（元の形状）に対して行い、ヒットは 1 回だけ、`object` はレベル 0 のメッシュ（元のメッシュ、またはその clone）になります。簡略化したレベルにはヒットしません。

## オプション（`BuildLodOptions`）

| オプション          | 既定値                   | 説明                                                                                             |
| ------------------- | ------------------------ | ------------------------------------------------------------------------------------------------ |
| `ratios`            | `[0.5, 0.25, 0.1, 0.03]` | 各レベルの目標三角形比率（元に対する割合、詳細 → 粗い順）                                        |
| `minTriangles`      | `256`                    | これより三角形が少ないメッシュは対象外                                                           |
| `minReduction`      | `0.8`                    | 前のレベルの 80% 以下に減らないレベルは捨てる                                                    |
| `hysteresis`        | `0.1`                    | `THREE.LOD` のヒステリシス（切り替え境界でのちらつき防止）                                       |
| `inPlace`           | `false`                  | 入力を直接書き換える                                                                             |
| `convertInstances`  | `true`                   | `InstancedMesh` / `BatchedMesh` もインスタンスごとの LoD にする                                  |
| `convertDeformed`   | `true`                   | スキニング・モーフターゲットのあるメッシュも LoD にする（[下記](#スキニングとモーフのメッシュ)） |
| `maxError`          | `Infinity`               | 簡略化の誤差上限（ローカル単位）                                                                 |
| `lockBorder`        | `false`                  | 開いた境界の頂点を動かさない                                                                     |
| `prune`             | `true`                   | 誤差以下の小さな孤立部分を消す                                                                   |
| `normalWeight`      | `0.5`                    | 法線の差を誤差にどれだけ含めるか                                                                 |
| `colorWeight`       | `1`                      | 頂点カラーの差を誤差にどれだけ含めるか                                                           |
| `deformationWeight` | `0.5`                    | ボーンとモーフターゲットによる動きを誤差にどれだけ含めるか（0 で含めない）                       |
| `pool`              | 一時プール               | （async のみ）使う `SimplifyWorkerPool`                                                          |
| `onProgress`        | -                        | （async のみ）ジオメトリ 1 つ簡略化するごとに呼ばれる                                            |
| `signal`            | -                        | （async のみ）`AbortSignal`。中断できる（[保存と中断](./saving#ビルドの中断)）                   |

## 対象外のメッシュ

次のメッシュはそのまま残し、`stats.skipped` に理由ごとの件数を記録します。

| 理由          | 内容                                                                                |
| ------------- | ----------------------------------------------------------------------------------- |
| `skinned`     | `SkinnedMesh`（`convertDeformed: false` のとき）                                    |
| `instanced`   | `InstancedMesh`（`convertInstances: false` のとき）                                 |
| `batched`     | `BatchedMesh`（`convertInstances: false` のとき）                                   |
| `morph`       | モーフターゲットを持つ（`convertDeformed: false` のとき。`InstancedMesh` では常に） |
| `unsupported` | position がない等                                                                   |
| `small`       | 三角形数が `minTriangles` 未満                                                      |
| `noReduction` | 簡略化してもほとんど減らなかった                                                    |

`BatchedMesh` は、ジオメトリを削除した跡がある・マテリアルが配列のときも `unsupported` になります。

## スキニングとモーフのメッシュ

`SkinnedMesh` とモーフターゲットを持つメッシュも、ほかのメッシュと同じく `AutoLod` になり、アニメーションはそのまま動きます。

```ts
const { root } = await buildLodAsync(gltf.scene, { pool });
scene.add(root);
const mixer = new AnimationMixer(root);
mixer.clipAction(gltf.animations[0]).play();
updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2);
```

- 全レベルが元のスケルトンに結び付き、同じ `morphTargetInfluences` を使います。`AutoLod` は元のメッシュの名前を持ち、
  `skeleton`・`morphTargetInfluences`・`morphTargetDictionary` を取り次ぐので、名前でメッシュを探すアニメーションの
  トラックやコードも動きます。メッシュのその他のプロパティは `lod.levels[0].object` を使ってください。
- キャラクターの複製は、LoD がないときと同じく `SkeletonUtils.clone(root)` で行います。
- レベルは、メッシュのノードではなく、ボーンが実際に置いた位置と大きさで選びます。キャラクターの拡大率を変えたら
  `updateLodThresholds` を呼び直してください。
- 誤差にはポーズも含まれます。関節を 45° 曲げた形と、各モーフターゲットを適用した形でも測るので、基本姿勢では平らでも
  動く面が早く粗くなりすぎません（[変形するメッシュ](/ja/logic/simplification#deformed-meshes)）。
- モーフターゲットを持つメッシュのレベルは、使う頂点だけの頂点バッファを自分で持ちます。
- three.js と同じく、スキニングのメッシュの境界は 1 度だけ計算されます。大きく移動するアニメーションでは、どれかのレベルで
  `computeBoundingSphere()` を呼ぶ（全レベルで共有）か、ビルド前に `frustumCulled = false` にしてください。

## InstancedMesh と BatchedMesh

`InstancedMesh` と `BatchedMesh` は、**インスタンスごとにレベルを選ぶ** LoD に置き換えます
（`convertInstances: false` で従来どおり対象外にできます）。ジオメトリはメッシュと同じく簡略化し、
レベルの選び方（距離 / zoom、ヒステリシス、`pixelError` からの距離）も `AutoLod` と同じです。
インスタンスの拡大率も考慮します。

```ts
const { root, lods, instancedLods, batchedLods } = await buildLodAsync(gltf.scene, { pool });
updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2); // 3 種類とも設定される
```

| 元              | 置き換え後     | 描画                                                                               | フェード                 |
| --------------- | -------------- | ---------------------------------------------------------------------------------- | ------------------------ |
| `InstancedMesh` | `InstancedLod` | レベルごとの `InstancedMesh`（そのレベルを表示中のインスタンスだけを持つ）         | インスタンスごとにディザ |
| `BatchedMesh`   | `BatchedLod`   | 1 つの新しい `BatchedMesh`。インスタンスのジオメトリ ID をレベルのものに切り替える | なし（即時に切り替え）   |

![InstancedMesh のグリッドを、インスタンスごとのレベルで色分けした画面](/images/instanced-lod.jpg)

_12x12 の `InstancedMesh` のグリッドをレベルで色分け（L0 緑 → L1 黄 → L2 橙 → L3 赤）。同じ `InstancedMesh` のインスタンスが、距離に応じて別々のレベルで描かれる（サンプルは簡略化の誤差がとても小さいので pixelError を 0.01 にしている）_

### `InstancedLod`

- 元の `InstancedMesh` は `lod.source` に残ります（描画はしない）。インスタンスの行列・色は `source` が持ち、
  レベルの `InstancedMesh` には毎フレーム、変化があったときだけ書き写します。
- インスタンスを動かすときは `lod.setMatrixAt(i, matrix)` / `lod.setColorAt(i, color)` を使うか、
  `source` を直接変えて `needsUpdate = true` にします。
- `lod.getLevelAt(i)`（インスタンス i のレベル）、`lod.isFading` / `lod.fadingCount`、`lod.fadeDuration`。
- `lod.frustumCulling = true` にすると視野内のインスタンスだけを描きます（ジオメトリのバウンディングスフィアを
  インスタンスの拡大率で拡大して判定）。インスタンスの大半が画面外にあるときに大きく効きます
  （[計測結果](../logic/performance#多数のインスタンス)）。シャドウパスは `update` を呼ばないので既定は off です。
  on にするとカメラの視野外のインスタンスは影を落としません。描くのは視野から `lod.cullingMargin`
  （既定 0.2, 距離に対する比）以内のインスタンスで、必要なときだけ計算し直すので、カメラが動いても毎フレーム
  インスタンスのバッファを書き直すことはありません。カリング中のインスタンスはフェードせずに切り替わります。
  `lod.culledCount`。
- レベルのマテリアルを変えるときは `lod.levels[i].material` に入れます（`levels[i].object.material` は
  フェード中にクローンへ差し替わるため）。`levels[i].object` 自体も、レベルのバッファをそのレベルの
  インスタンス数に合わせて伸縮するときに作り直されます。保持せず、そのつど読んでください。
- レイキャストは元のインスタンス（レベル 0 の形状）に対して行い、`instanceId` は元のインデックスです。
- フェード中は、切り替え中のインスタンスが新旧 2 つのレベルに入り、インスタンスごとの属性（`lodFade`）で
  ディザの割合を決めます。新旧は画素単位で相補的です（[クロスフェード](./cross-fade)）。

### `BatchedLod`

- `lod.mesh` が新しい `BatchedMesh` です。元のジオメトリ（同じ ID）の後にレベルのジオメトリを足し、
  インスタンスの ID・行列・色・表示状態は元と同じです。`lod.mesh` は元の `BatchedMesh` と同じように使えます
  （インスタンスの追加・移動・削除。`setGeometryIdAt` には元のジオメトリ ID を渡せます）。
- レベルのジオメトリは使う頂点だけに詰めて追加するので、`BatchedMesh` の頂点バッファはレベルの分だけ大きくなります。
- `lod.getLevelAt(instanceId)`、`lod.geometries[geometryId]`（各レベルのジオメトリ ID と誤差）。
- 切り替えは即時です（`BatchedMesh` にはインスタンスごとの値を渡す手段がないため、フェードしません）。
- `lod.clone()` は `BatchedMesh`（インスタンスと現在のレベル）とレベルの情報を複製します。
- `lod.mesh` のレイキャストは、表示中のレベルにかかわらず各インスタンスの元のジオメトリに対して行い、`batchId` は
  インスタンスの ID です。

## 統計（`BuildLodStats`）

- `meshes` / `lodMeshes`: 見つかったメッシュ数 / LoD にした数（`AutoLod` / `InstancedLod` / `BatchedLod`）
- `simplifiedGeometries`: 簡略化した（重複を除いた）ジオメトリ数
- `originalTriangles` / `levels[i].triangles`: 全体をレベル i で描いたときの三角形数
  （`InstancedMesh` / `BatchedMesh` は全インスタンス分）
- `buildTimeMs`: ビルドにかかった時間

## `AutoLod` を直接使う

```ts
lod.fadeDuration = 0.25; // クロスフェード時間（秒）。0 で即時
lod.isFading; // フェード中か
lod.getCurrentLevel(); // 選択中のレベル
lod.levelErrors; // 各レベルの誤差（ローカル単位）
lod.updateThresholds({ fov: 50, viewportHeight: 800, pixelError: 2 });

// 自分で組み立てる: 幾何誤差（ローカル単位）でレベルを足す。ヒステリシスの既定値は 0.1
const own = new AutoLod().addErrorLevel(mesh, 0).addErrorLevel(coarseMesh, 0.05);
```

`updateThresholds` / `updateLodThresholds` を呼ぶまでは、fov 50°・ビューポートの高さ 1080 px・誤差 2 px・
ワールドスケール 1 を仮定した切り替え距離になります。`InstancedLod` と `BatchedLod` も同じで、コンストラクタの
ヒステリシスの既定値も `buildLod` と同じ 0.1 です。

`THREE.LOD` の `addLevel(object, distance)` / `removeLevel(distance)` も使えます。距離で足したレベルには、上の仮定で
切り替え距離が `distance` になる誤差が入るので、`updateThresholds` で他のレベルと同じように伸縮します。`removeLevel` は
その誤差も取り除きます。

## 同期版（Node・テスト用）

```ts
import { buildLod, initSimplifier } from 'three-auto-lod';

await initSimplifier(); // meshoptimizer の WASM を初期化
const { root } = buildLod(object);
```

同期版と Worker 版は同じ計画・適用コードを使うので、結果は一致します。

## pixelError の目安

meshoptimizer の誤差は **幾何的な誤差** なので、シェーディングの変化（面の角張り）は過小評価されがちです。
まずは 1〜2 px から調整してください。仕組みは [画面上の誤差と切り替え距離](/ja/logic/screen-space-error) を参照。

![同じ視点で pixelError を変えた 3 枚の画面](/images/pixel-error.jpg)

_同じ視点で pixelError を変えたもの（左から 0.01 / 0.04 / 0.25、色はレベル: L0 緑 → L4 紫）。小さいほど細かいレベルが遠くまで使われる。このサンプルは簡略化の誤差がとても小さいので、極端に小さな値にしている_
