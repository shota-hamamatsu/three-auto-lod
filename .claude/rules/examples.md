---
paths:
  - 'examples/**'
---

# examples（PoC ビューア）の実装メモ

GUI・HUD の項目は `docs/examples.md`（変えたらそちらも日英で更新する）。**計測・検証の方法は skill `/measure`**。
examples は Vite の root で、ライブラリは `../../src/index.js` から直接 import する。

## 共通

- glTF の読み込みは `examples/shared/gltfLoader.ts` の `createGltfLoader(renderer)`（Draco / meshopt / KTX2。KTX2 の
  トランスコーダは jsdelivr の、インストールした three と同じリビジョンのもの）。
- 外部ファイル参照のある `.gltf` はファイル選択では読めない（`?url=` なら URL からの相対パスで読める）。
- ビルド結果は IndexedDB（`examples/shared/dataCache.ts`）に保存し、同じモデル・設定なら `importLod` / `importHlod` で読む
  （キーはファイル名 + バイト数 + ビルドオプション）。読めない保存データ（古い形式など）は警告を出してビルドし直す。
- 新しいビルドを始めると前のビルドを `AbortController` で中断する。
- マテリアルを差し替える操作（色分け等）の後は `fadeMaterialCache.dispose()`（古いマテリアルのクローンを解放）と事前コンパイルをやり直す。
  元マテリアルのプロパティを変えるだけならクローンに反映されるので不要。
- `?renderer=webgpu` では three/webgpu の PMREMGenerator を使い、`enableWebGPU()` を呼ぶ。

## glTF ビューア（examples/gltf）

- 起動時に高ポリゴンのサンプルシーンを生成し、GLTFExporter → GLTFLoader を通して読み込む（決定的なので再読み込みで保存データが使われる）。
- 影: off の間は太陽と影用の地面を隠す。on で平行光 + `ShadowMaterial` の地面をグリッド全体に合わせて置く。
  読み込んだメッシュは castShadow / receiveShadow を付け、buildLod がレベルへ写す。
- 「grid as」の InstancedMesh / BatchedMesh は `instancedGrid.ts` で作る（BatchedMesh はマテリアル + 頂点レイアウトごと、
  マテリアル配列のメッシュは InstancedMesh）。キャッシュキーに含める。BatchedMesh の色分けは白のデバッグマテリアル +
  インスタンス色をアニメーションループで毎フレーム設定する。
- InstancedLod のマテリアルは `levels[i].material` を変える（`object.material` はフェードで差し替わる）。

## HLOD ビューア（examples/hlod）

- 生成した街・glb のメッシュは castShadow / receiveShadow を付けて読む。
- HUD は全部出すとドキュメントの埋め込み（iframe）で描画部分が見えなくなるので畳める（畳むと status と rendered の行だけ）。
  `innerHeight < 700 || innerWidth < 900` なら畳んだ状態で始まる。
