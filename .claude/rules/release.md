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
  サブパスのエントリ（`src/webgpu.ts`）の export もすべて公開 API になるので、テスト用の内部関数は別モジュールに置く。
- 命名の約束（0.3 で揃えた）: ビルド関数の型は `Build<Thing>Options` / `Build<Thing>Result` / `Build<Thing>Stats`、
  保存は `Export<Thing>Options` / `Import<Thing>Options`。stats の段ごとの値はオブジェクトの配列
  （`levels[i].triangles`、`depths[d].drawCalls.baked`）、スキップは `skipped: Record<SkipReason, number>`
  （`src/utils/skipReason.ts`、LoD と HLOD で共通）。ビルダーのオプションは効くものだけを `Pick` / `Omit` で受け付ける。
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
  0.2.0 準備時は Vite build（Worker 含む）で WebGLRenderer と WebGPURenderer（`enableWebGPU`, 影・アトラス）を
  r170 / r187 で再確認した（webpack はやり直していない）。
  0.3 の API 整理（PR #16）の後は、Vite（dev / build）と webpack 5 の両方で、three r170 / r187 × WebGLRenderer /
  WebGPURenderer（実 WebGPU バックエンド、`enableWebGPU`）を確認した: `buildLodAsync`（Mesh / InstancedMesh /
  BatchedMesh、Worker）・`buildHlod`（影・アトラス）・フェード・`exportLod` / `importLod` / `exportHlod` /
  `importHlod`（Worker）でエラーなし。Worker のチャンクに three は入らない。確認用の型チェック（`skipLibCheck: false`、
  `exactOptionalPropertyTypes`）もパッケージの .d.ts で通った。プログラム数の漏れは `.claude/notes/cross-fade.md`。
  確認用のページは `run(renderer, renderFrame)` で LoD → HLOD を順に行い、`fadeClock.now` を差し替えて時刻を進め、
  結果を `window.report` に置く形にすると、ブラウザペインが隠れていても読める。
  scratchpad のパスが 8.3 短縮名（`~1`）だと
  Vite の HTML 出力が失敗するので、長いパスで cd してからビルドする。
  **公開 API や Worker の読み込み、package.json の exports / files を変えたときはこの確認をやり直す**
  （examples は src を直接 import するので、パッケージとしての問題は examples では見つからない）。
- リリース手順: CHANGELOG と version を更新 → `npm publish`（`prepublishOnly` で check + build）→
  publish したコミットに注釈付きタグを付けて push（`git tag -a vX.Y.Z -m vX.Y.Z <commit>` → `git push origin vX.Y.Z`）→
  GitHub Release を作る（`gh release create vX.Y.Z --verify-tag --title vX.Y.Z --latest --notes-file <notes>`）。
  - タグのコミットは npm の `gitHead`（`npm view three-auto-lod@X.Y.Z gitHead`）と一致させる。
  - Release の本文は CHANGELOG の該当節。相対リンク（`docs/...`）は Release では切れるので、
    `https://shota-hamamatsu.github.io/three-auto-lod/...` の URL に置き換える。
  - 0.3.0 ではタグと Release を作り忘れ、Releases の Latest が 0.2.0 のままになっていた（後から作成）。
- CI は `.github/workflows/ci.yml`（check / build / build:examples / docs:build / pack --dry-run）。
  ジョブ `three` は three の対応範囲の両端（`0.170.0` と `latest`）を `npm install --no-save` で入れて test と build を回す
  （型は固定の @types/three のまま。古い型では `override dispose` などが通らないが、出力の .d.ts には影響しない）。
  新しい three の公開で PR が止まらないよう、Ruleset の必須チェックには入れていない。
- three r170 で見つかった差（CI の `three` ジョブで確認）: `Object3D.dispose` がない（`super.dispose()` を呼ばず
  `dispatchEvent({ type: 'dispose' })` にする）、`BatchedMesh.copy` が色を落とす（`buildLod` の `cloneRoot` で補う）、
  削除済みインスタンスで `getGeometryIdAt` が throw しない、TSL の `varying().setInterpolation` がない、
  `three/tsl` が Node で読めない（r170 / r171。`vitest.config.ts` で `test/webgpu.test.ts` を除外）。
- `main` は GitHub の Ruleset「Protect main」で保護している（Settings → Rules → Rulesets）。
  - PR 経由のマージのみ。CI の `check` ジョブ（GitHub Actions）の成功が必須。force push・ブランチ削除は禁止。
  - 必要な承認数は 0（GitHub では自分の PR を自分で承認できないため）。書き込み権限を持つのはオーナーだけなので、
    マージできるのもオーナーだけ。
  - リポジトリ管理者ロールはバイパス可（常に）。オーナーは `main` への直接 push や CI 失敗時のマージもできる。
    Admin を増やすとその人も例外になる。
  - CI のジョブ名 `check` を変えたら Ruleset の必須チェックも合わせて変える（変えないと PR がマージできなくなる）。
