---
paths:
  - 'package.json'
  - 'src/index.ts'
  - 'CHANGELOG.md'
  - 'README.md'
  - 'tsconfig.build.json'
  - '.github/workflows/**'
---

# パッケージとリリース

- `src/index.ts` の export だけが公開 API。高水準の API（`buildLodAsync` / `AutoLod` / `buildHlod` / `Hlod` /
  `SimplifyWorkerPool` / `precompileFade` / `fadeMaterialCache` など）に絞っている。簡略化の core（`simplifyArrays`,
  `prepareArrays` 等）、結合・焼き込み（`mergeMeshes`, `bakedColorOf` 等）、フェードの内部（`injectFade`,
  `FadeMaterials`, `copyShadowState` 等）は内部扱い。テストはモジュールから直接 import する。
  export を増やすのは簡単だが減らすのは破壊的変更なので、追加は必要になってから。
  公開 API を変えたら README.md と `docs/api.md`・ガイドを更新する。
- パッケージには `dist`（tsc 出力）と `src`（ソースマップの参照先）、`CHANGELOG.md` を含める
  （README / LICENSE / package.json は npm が自動で含めるが、CHANGELOG は含めないので `files` に明記）。`npm run build` は dist を消してから作る。
- サブパス `three-auto-lod/webgpu`（`src/webgpu.ts`）は `three/tsl` を import する WebGPU 用エントリ。
  `dist/webgpu.js` は `dist/render/crossFade.js` を import するので、main と同じ `fadeMaterialCache` を共有する。
- サブパス `three-auto-lod/worker` は Worker のエントリ（`createWorker` を差し替える利用者向け。Vite の `?worker` で確認済み）。
- peerDependency は `three >=0.170.0`。three の内部挙動に依存する箇所（クロスフェード）があるので、下限を上げ下げ
  するときは実際にその版で確認する。
- 利用者側での確認（0.1.0 準備時に実施）: `npm pack` した tgz を別プロジェクト（scratchpad 等）に入れ、
  Vite（dev / build）と webpack 5 で Worker を含めて動くこと、three r170 と r187 で LoD・HLOD・フェード・
  影の事前コンパイルがシェーダエラーなく動き、フェード中にプログラムが増えないことを確認した。
  **公開 API や Worker の読み込み、package.json の exports / files を変えたときはこの確認をやり直す**
  （examples は src を直接 import するので、パッケージとしての問題は examples では見つからない）。
- リリース手順: CHANGELOG と version を更新 → `npm publish`（`prepublishOnly` で check + build）。
- CI は `.github/workflows/ci.yml`（check / build / build:examples / docs:build / pack --dry-run）。
