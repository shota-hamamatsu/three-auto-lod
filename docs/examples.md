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

メッシュ単位の LoD（[メッシュ LoD](/guide/mesh-lod)）のデモです。

- 起動時に高ポリゴンのサンプルシーンを生成し、GLTFExporter → GLTFLoader を通して読み込みます。
- `.glb` をファイル選択またはドラッグ＆ドロップで差し替えられます（Draco / meshopt 圧縮にも対応）。
  `?url=<glb の URL>` でも読み込めます。
- GUI: LoD の on/off、pixel error、クロスフェード時間、フェード用マテリアルの事前コンパイル、レベル別の色分け、
  ワイヤーフレーム、影、Worker 使用の切り替え、簡略化率、グリッド複製数、再ビルド。
- 左下: ビルド時間と実行場所、ビルド中のメインスレッド占有（Long Task）、事前コンパイルの結果、
  レベル別の三角形数、実際に描かれた三角形数 / draw call、使用中のレベルの分布。

## HLOD ビューア（生成した街）

<p><a :href="withBase('/examples/hlod/')" target="_blank" rel="noopener">全画面で開く ↗</a></p>

<iframe class="example-frame" :src="withBase('/examples/hlod/')" title="HLOD viewer" loading="lazy"></iframe>

HLOD（[HLOD](/guide/hlod)）のデモです。

- 起動時に街（建物・屋根・木）を生成して HLOD を構築します。`.glb` の読み込みもできます。
- GUI: HLOD の on/off、pixel error、クロスフェード時間、事前コンパイル、深さ別の色分け（元メッシュは白）、
  ワイヤーフレーム、影、頂点カラー焼き込み、テクスチャの平均色焼き込み、テクスチャ細部の誤差と許容 contrast、
  窓テクスチャ付きの街、街のサイズ、葉あたりのメッシュ数、proxy の誤差予算、再ビルド。
- HUD: 構築時間 / 結合時間 / Long Task、深さ別の proxy 三角形数と draw call、実際の描画量、
  選択状況（元メッシュ数、深さ別 proxy 数、カリングされたノード数、フェード中のメッシュ数）。

::: details 見どころ

- **深さ別の色分け** を on にしてカメラを動かすと、遠くほど浅い（大きな）proxy が選ばれる様子が見えます。
- **pixel error** を 2 → 16 に変えると、多数の proxy が一斉にクロスフェードします。
- **影** を on にすると、影もディザでフェードします。

:::

## ローカルで動かす

```sh
git clone <repository>
cd three-auto-lod
npm install
npm run dev   # http://localhost:5173/gltf/ , /hlod/
```

<style>
.example-frame {
  width: 100%;
  height: 520px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: #000;
}
</style>
