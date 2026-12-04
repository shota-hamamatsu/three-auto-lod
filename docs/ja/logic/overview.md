# 全体像

## 設計方針

| 段階 | 方式                                                                      | 状態       |
| ---- | ------------------------------------------------------------------------- | ---------- |
| A    | メッシュ単位の離散 LoD（meshoptimizer で簡略化 → `THREE.LOD` 相当で切替） | 実装済み   |
| B    | HLOD（空間分割 + 遠景はまとめて簡略化）                                   | 実装済み   |
| C    | クラスタ LoD（Nanite 風, meshoptimizer `clusterlod`, WebGPU）             | 将来の候補 |

- 入力は形式ではなく three.js の `Object3D` / `BufferGeometry` に正規化して扱います。形式ごとのローダーは持ちません。
- 簡略化は重いので、ブラウザでは Web Worker で行います。
- 切り替えの判断は **画面上の誤差（px）** で行います。3D Tiles の geometric error と同じ考え方です。

## 処理の流れ

![メッシュ LoD と HLOD の処理の流れ](/images/pipeline.svg)

_重い処理（準備・簡略化）は Worker、毎フレームの処理は選択とクロスフェードだけ_

- **メッシュ LoD**: 対象メッシュと重複ジオメトリを判定し、属性をプレーンな配列にして Worker へ送り、
  準備（デコード・溶接・group 分割）と簡略化をレベルごとに行います。結果は「元の属性 + 新しい index」の
  ジオメトリとして `AutoLod` に入り、`updateLodThresholds` が誤差から切り替え距離を決めます。
- **HLOD**: メッシュを中央値分割の 2 分木に分け、下の階層から「子を結合 → Worker で誤差予算まで簡略化 →
  compact」して proxy を作ります。毎フレーム `hlod.update` がルートから辿り、足りる最も粗い proxy を選びます。

## ソースの構成

| ディレクトリ    | 内容                                                                             |
| --------------- | -------------------------------------------------------------------------------- |
| `src/simplify/` | 簡略化。`simplifyCore` / `prepareCore` は three.js を import しない（Worker 用） |
| `src/worker/`   | Worker プールとプロトコル                                                        |
| `src/lod/`      | `AutoLod`, `buildLod`                                                            |
| `src/hlod/`     | `buildHlod`, `Hlod`, 結合（`mergeMeshes`）, 焼き込み（`bakeMaterial`）           |
| `src/render/`   | クロスフェード（`FadeController`, `FadeMaterials`, `precompileFade`）            |

各部分の詳細:

- [簡略化と Worker](./simplification)
- [画面上の誤差と切り替え距離](./screen-space-error)
- [HLOD の構築と選択](./hlod)
- [クロスフェードと影](./cross-fade)
- [計測結果](./performance)
