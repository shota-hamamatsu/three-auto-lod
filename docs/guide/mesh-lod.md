# メッシュ LoD

階層内の対象メッシュを、元メッシュ（レベル 0）と簡略化メッシュ（レベル 1〜）を持つ `AutoLod` に置き換えます。
`AutoLod` は `THREE.LOD` のサブクラスで、レンダラが毎フレーム `update` を呼ぶので、置き換えた後は
普通に `renderer.render` するだけです。

![表示中のレベルで色分けした glTF ビューア](/images/lod-levels.jpg)

_表示中のレベルで色分け（L0 緑 → L1 黄 → L2 橙 → L3 赤 → L4 紫）。近いものは細かく、遠いものは粗くなる
（分かりやすくするため pixelError を小さくしている）_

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

## オプション（`BuildLodOptions`）

| オプション     | 既定値                   | 説明                                                                           |
| -------------- | ------------------------ | ------------------------------------------------------------------------------ |
| `ratios`       | `[0.5, 0.25, 0.1, 0.03]` | 各レベルの目標三角形比率（元に対する割合、詳細 → 粗い順）                      |
| `minTriangles` | `256`                    | これより三角形が少ないメッシュは対象外                                         |
| `minReduction` | `0.8`                    | 前のレベルの 80% 以下に減らないレベルは捨てる                                  |
| `hysteresis`   | `0.1`                    | `THREE.LOD` のヒステリシス（切り替え境界でのちらつき防止）                     |
| `inPlace`      | `false`                  | 入力を直接書き換える                                                           |
| `maxError`     | `Infinity`               | 簡略化の誤差上限（ローカル単位）                                               |
| `lockBorder`   | `false`                  | 開いた境界の頂点を動かさない                                                   |
| `prune`        | `true`                   | 誤差以下の小さな孤立部分を消す                                                 |
| `normalWeight` | `0.5`                    | 法線の差を誤差にどれだけ含めるか                                               |
| `colorWeight`  | `1`                      | 頂点カラーの差を誤差にどれだけ含めるか                                         |
| `pool`         | 一時プール               | （async のみ）使う `SimplifyWorkerPool`                                        |
| `onProgress`   | -                        | （async のみ）ジオメトリ 1 つ簡略化するごとに呼ばれる                          |
| `signal`       | -                        | （async のみ）`AbortSignal`。中断できる（[保存と中断](./saving#ビルドの中断)） |

## 対象外のメッシュ

次のメッシュはそのまま残し、`stats.skipped` に理由ごとの件数を記録します。

| 理由          | 内容                                            |
| ------------- | ----------------------------------------------- |
| `skinned`     | `SkinnedMesh`（ボーン変形で簡略化が壊れやすい） |
| `instanced`   | `InstancedMesh`                                 |
| `batched`     | `BatchedMesh`                                   |
| `morph`       | モーフターゲットを持つ                          |
| `unsupported` | position がない等                               |
| `small`       | 三角形数が `minTriangles` 未満                  |
| `noReduction` | 簡略化してもほとんど減らなかった                |

## 統計（`BuildLodStats`）

- `meshes` / `lodMeshes`: 見つかったメッシュ数 / `AutoLod` にした数
- `simplifiedGeometries`: 簡略化した（重複を除いた）ジオメトリ数
- `originalTriangles` / `levelTriangles[i]`: 全体をレベル i で描いたときの三角形数
- `buildTimeMs`: ビルドにかかった時間

## `AutoLod` を直接使う

```ts
lod.fadeDuration = 0.25; // クロスフェード時間（秒）。0 で即時
lod.isFading; // フェード中か
lod.getCurrentLevel(); // 選択中のレベル
lod.levelErrors; // 各レベルの誤差（ローカル単位）
lod.updateThresholds({ fov: 50, viewportHeight: 800, pixelError: 2 });
```

## 同期版（Node・テスト用）

```ts
import { buildLod, initSimplifier } from 'three-auto-lod';

await initSimplifier(); // meshoptimizer の WASM を初期化
const { root } = buildLod(object);
```

同期版と Worker 版は同じ計画・適用コードを使うので、結果は一致します。

## pixelError の目安

meshoptimizer の誤差は **幾何的な誤差** なので、シェーディングの変化（面の角張り）は過小評価されがちです。
まずは 1〜2 px から調整してください。仕組みは [画面上の誤差と切り替え距離](/logic/screen-space-error) を参照。
