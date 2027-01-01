---
outline: [2, 3]
---

<script setup>
import { withBase } from 'vitepress';
</script>

# Examples

ブラウザで動くデモです。どちらも外部アセットは不要で、起動時にサンプルを生成します。
右上の GUI でパラメータを変えられ、左下に統計が表示されます。

::: tip
デモは WebGL と Web Worker を使います。埋め込み表示が小さい場合は「全画面で開く」から開いてください。
:::

## glTF LoD ビューア

<p><a :href="withBase('/examples/gltf/')" target="_blank" rel="noopener">全画面で開く ↗</a></p>

<iframe class="example-frame" :src="withBase('/examples/gltf/')" title="glTF LoD viewer" loading="lazy"></iframe>

メッシュ単位の LoD（[メッシュ LoD](/ja/guide/mesh-lod)）のデモです。

- 起動時に高ポリゴンのサンプルシーンを生成し、GLTFExporter → GLTFLoader を通して読み込みます。
- `.glb` をファイル選択またはドラッグ＆ドロップで差し替えられます（Draco / meshopt 圧縮と KTX2（Basis Universal）テクスチャにも対応）。
  `?url=<URL>` でも読み込めます（`.gltf` は外部ファイルを URL からの相対パスで読みます）。
- GUI: LoD の on/off、pixel error、クロスフェード時間、インスタンスのカリング（`InstancedLod.frustumCulling`）、フェード用マテリアルの事前コンパイル、レベル別の色分け、
  ワイヤーフレーム、影、モデルの最初のアニメーションの再生、Worker 使用の切り替え、簡略化率、グリッド複製数、グリッドの描き方
  （コピー / `InstancedMesh` / `BatchedMesh`。後の 2 つはインスタンスごとの LoD になる）、
  レンダラ（WebGL / WebGPU。`?renderer=webgpu` で再読み込み, [WebGPU](/ja/guide/webgpu)）、再ビルド、
  ビルド結果の保存と再利用（IndexedDB, [保存と中断](/ja/guide/saving)）、保存データの削除。
  再ビルド中に設定を変えると、前のビルドは中断されます。
- 左下: ビルド時間と実行場所、ビルド中のメインスレッド占有（Long Task）、事前コンパイルの結果、
  レベル別の三角形数、実際に描かれた三角形数 / draw call、使用中のレベルの分布（インスタンス単位）と
  フェード中の数、カリングされたインスタンス数（`InstancedMesh` のグリッド）。

## HLOD ビューア（生成した街）

<p><a :href="withBase('/examples/hlod/')" target="_blank" rel="noopener">全画面で開く ↗</a></p>

<iframe class="example-frame" :src="withBase('/examples/hlod/')" title="HLOD viewer" loading="lazy"></iframe>

HLOD（[HLOD](/ja/guide/hlod)）のデモです。

- 起動時に街（建物・屋根・木）を生成して HLOD を構築します。`.glb` の読み込みや `?url=<URL>` もできます。
- GUI: HLOD の on/off、pixel error、クロスフェード時間、事前コンパイル、深さ別の色分け（元メッシュは白）、
  ワイヤーフレーム、影、頂点カラー焼き込み、テクスチャの平均色焼き込み、テクスチャアトラス、テクスチャ細部の誤差と許容 contrast、
  窓テクスチャ付きの街、街のサイズ、葉あたりのメッシュ数、proxy の誤差予算、
  レンダラ（WebGL / WebGPU。`?renderer=webgpu` で再読み込み, [WebGPU](/ja/guide/webgpu)）、再ビルド、
  ビルド結果の保存と再利用（IndexedDB）、保存データの削除。
- HUD: 構築時間（保存データから読んだときはその大きさ）/ メインスレッドでの結合の準備時間と境界で固定した頂点数 / Long Task、
  アトラスに入れたテクスチャ数とタイルの大きさ、深さ別の proxy 三角形数と draw call（焼き込み版 / アトラス版 / テクスチャ版）、
  実際の描画量、選択状況（元メッシュ数、深さ別 proxy 数とそのうち焼き込み版・アトラス版の数、カリングされたノード数、
  フェード中のメッシュ数）。HUD は「show stats」/「hide stats」で描画量だけの 1 行に畳める。
  上の埋め込みのように表示領域が小さいときは畳んだ状態で始まる。

::: details 見どころ

- **深さ別の色分け** を on にしてカメラを動かすと、遠くほど浅い（大きな）proxy が選ばれる様子が見えます。
- **pixel error** を 2 → 16 に変えると、多数の proxy が一斉にクロスフェードします。
- **影** を on にすると、影もディザでフェードします。

:::

## ローカルで動かす

```sh
git clone https://github.com/shota-hamamatsu/three-auto-lod.git
cd three-auto-lod
npm install
npm run dev   # http://localhost:5173/gltf/ , /hlod/
```
