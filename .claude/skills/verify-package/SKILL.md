---
name: verify-package
description: npm pack した three-auto-lod を別プロジェクトに入れ、Vite / webpack 5・three r170 / r188・WebGL / WebGPU で動くか確認する手順。公開 API（src/index.ts, src/webgpu.ts）・Worker の読み込み・package.json の exports / files を変えたとき、またはリリース前に使う。
---

# パッケージとしての確認

examples は `src` を直接 import するので、パッケージとしての問題（exports・files・Worker のチャンク・.d.ts）は
examples では見つからない。公開 API や Worker の読み込み、package.json の exports / files を変えたらこれをやり直す。

## 手順

1. `npm run build` → `npm pack` で tgz を作る。
2. scratchpad に確認用プロジェクトを作って tgz を入れる。
   - scratchpad のパスが 8.3 短縮名（`~1`）だと Vite の HTML 出力が失敗するので、**長いパスで cd してから** ビルドする。
3. 次の組み合わせで確認する:
   - バンドラ: Vite（dev / build）と webpack 5（Worker を含めて）
   - three: r170 と r188（`npm install three@0.170.0` / `three@latest`）
   - レンダラ: WebGLRenderer と WebGPURenderer（実 WebGPU バックエンド、`enableWebGPU`）
4. 確認する内容:
   - `buildLodAsync`（Mesh / InstancedMesh / BatchedMesh、Worker）・`buildHlod`（影・アトラス）・フェード・
     `exportLod` / `importLod` / `exportHlod` / `importHlod`（Worker）でシェーダエラー・例外がない。
   - フェード中にプログラム数（`renderer.info.programs.length`）が増えない（事前コンパイルが効いている）。
     最初に一部のレベルだけを描いたシーンで確認する（全レベルが描かれていると漏れが再現しない）。
   - Worker のチャンクに three が入っていない。
   - 型: `skipLibCheck: false`・`exactOptionalPropertyTypes` でパッケージの .d.ts が通る。
   - サブパス `three-auto-lod/worker` を Vite の `?worker` で読める。

## 確認用ページの作り方

- `run(renderer, renderFrame)` で LoD → HLOD を順に行い、`fadeClock.now` を差し替えて時刻を進め、結果を
  `window.report` に置く。こうするとブラウザペインが隠れていても読める。

## これまでの実施

- 0.1.0: 全組み合わせ（Vite dev / build・webpack 5 × r170 / r187）。
- 0.2.0: Vite build（Worker 含む）で WebGL / WebGPU（影・アトラス）を r170 / r187。webpack はやり直していない。
- 0.3（PR #16 の後）: Vite（dev / build）と webpack 5 × r170 / r187 × WebGL / WebGPU で上の内容すべて。
- PR #26（リファクタ）: 同じ組み合わせ（Vite dev は r187 のみ）。確認ページの knot に `customDepthMaterial`
  （alphaTest あり）を付けたら、`precompileFade` がそのクローンに影の状態を写していない既存の漏れが見つかった（修正済み）。
  確認ページの LoD のメッシュには custom 影マテリアル・InstancedMesh・BatchedMesh を入れておく。
  WebGPU の HLOD はフェード中にパイプラインが増える（r187 で 12 → 16。WebGPU では影を事前コンパイルしない既知の制限）。
- 0.4（スケール対応の後）: Vite build と webpack 5（Worker 含む）× r170 / r187 × WebGL / WebGPU と、型（`skipLibCheck: false`）。
  webpack の確認ページは `main.js` にハッシュがなく、three の版を替えてもブラウザのキャッシュで前の版が動いた（`?v=` を付けて回避）。
  確認ページの街の箱は誤差が大きさに比べて小さく、proxy の位置が 16 bit に収まらず 1 件も詰められていなかった
  （格子を最大 8 倍粗くする対処を追加: 765 件中 756 件）。読み込み前後で画素差 0・行列一致。
- 0.5（2027-01-02）: Vite build / webpack 5 × r170 / r188 × WebGL / WebGPU、Vite dev は r188、r187 は Vite + WebGPU と webpack + WebGL。
  型は r170 のみ TypeScript 5.7（TS 6 は `@webgpu/types` と標準の型が衝突する）。見つけて直したもの:
  - 静止カメラで閾値を変えると `InstancedLod` のフェードが終わらない（0.4 から）。
  - r170 の WebGPU で、map の有無が違うマテリアルのフェードが例外になる（0.4 から）。
  - 古い WebGPU で詰めた proxy が壊れる（位置は r184 まで、half float の UV は r187 まで。0.4 から）。
  - 教訓: 検証エラーは例外にならないので `device.onuncapturederror` を拾う。数値だけでなく画面も見る（UV の崩れは画面で気づいた）。
    カメラは動かさず閾値だけ変える場合も試し、読み込み前後の画素差はフェードが終わってから比べる。
  - r170 の WebGPU は `three` を `three/webgpu` に別名解決する（別々の three が入るため）。`maskNode` がない（r177 から）のでフェードはしない。
    詰めずに作った HLOD は保存時の丸めで読み込み前後に差が出る（r188 の `quantizeProxies: false` でも同じ）。
