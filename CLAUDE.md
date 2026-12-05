# CLAUDE.md

このリポジトリで作業する人（および Claude などのエージェント）向けの入口です。ここには毎回必要なことだけを書き、
詳細は下の「どこに何があるか」のファイルに置く。

## プロジェクト概要

`three-auto-lod` は、three.js で読み込んだ任意の 3D オブジェクト（glTF / OBJ / FBX / STL など）に
LoD（Level of Detail）を自動生成し、表示するためのオブジェクトを提供する TypeScript パッケージ。

- 入力は **形式ではなく three.js の `Object3D` / `BufferGeometry`**。形式ごとのローダーは持たない。
- **IFC は対象外**（That Open の Fragments などに既存の LoD があるため）。
- 0.x（0.3.0 を 2026-12-06 に npm で公開済み。0.2.0 は 2026-12-05、初版 0.1.0 は 2026-12-04）。マイナーバージョンで API は破壊的に変わりうる。

| 段階 | 方式                                                                                 | 状態           |
| ---- | ------------------------------------------------------------------------------------ | -------------- |
| A    | メッシュ単位の離散 LoD（meshoptimizer で簡略化 → `THREE.LOD` 相当で切替, `AutoLod`） | 実装済み       |
| B    | HLOD（空間分割 + 遠景はまとめて簡略化, `Hlod`）。大規模時は 3D Tiles 出力も検討      | 実装済み       |
| C    | クラスタ LoD（Nanite 風, meshoptimizer `clusterlod`, WebGPU）                        | 将来オプション |

切り替えはどちらもディザによるクロスフェード（影も含む）。用語は `docs/glossary.md`。

## 崩してはいけない前提

- `src/simplify/simplifyCore.ts` / `prepareCore.ts` / `mergeCore.ts`、`src/io/decodeCore.ts` は **three.js を import しない**（Worker のバンドルに three が入る）。
- Worker プールは dispatch 時に **空いている Worker だけ** を使い、busy な Worker を待たない（待つと deadlock しうる）。
- **ユーザーの入力・マテリアルを変更しない**（LoD / HLOD は clone、フェードはマテリアルのクローンを差し替えて戻す）。
- `buildLod`（同期）と `buildLodAsync`（Worker）の結果は一致させる。
- スキニング / モーフのメッシュは LoD 対象外（Instanced / Batched はインスタンスごとの LoD、HLOD では対象外）。UV シーム・法線などの頂点属性を壊さない。
- `three` は peerDependency。three 内部（`three/src/...`）には依存しない。addons は `three/addons/...`。

## どこに何があるか

| 知りたいこと                            | 読むもの                                                         |
| --------------------------------------- | ---------------------------------------------------------------- |
| 使い方・オプション・公開 API            | `docs/guide/*.md`、`docs/api.md`                                 |
| アルゴリズム・仕組み                    | `docs/logic/*.md`（全体像は `docs/logic/overview.md`）           |
| 用語                                    | `docs/glossary.md`                                               |
| 計測結果                                | `docs/logic/performance.md`                                      |
| 制限事項                                | `docs/limitations.md`                                            |
| 実装上の注意・three.js の落とし穴・経緯 | `.claude/rules/*.md`（該当ファイルを触ると自動で読まれる。下表） |

`.claude/rules/` の構成:

| ファイル              | 対象                                           |
| --------------------- | ---------------------------------------------- |
| `lod-and-simplify.md` | `src/simplify/`, `src/worker/`, `src/lod/`     |
| `hlod.md`             | `src/hlod/`                                    |
| `cross-fade.md`       | `src/render/`, `AutoLod.ts`, `Hlod.ts`         |
| `examples.md`         | `examples/`（ビューアの機能と **計測の方法**） |
| `release.md`          | `package.json`, `src/index.ts`, CHANGELOG 等   |
| `docs-site-build.md`  | `docs/`, `scripts/build-docs.js`               |
| `docs-site.md`        | 常に読み込み（ドキュメント更新のルール）       |

新しく分かった実装上の注意や経緯は、このファイルではなく該当する `.claude/rules/*.md` に書く。
利用者にも関係すること（仕様・計測結果・制限）は `docs/` に書く。

## コマンド

```sh
npm install          # 依存関係のインストール（開発には Node 22 以上）
npm run dev          # examples の開発サーバ（http://localhost:5173/gltf/ , /hlod/）
npm run build        # dist/ へビルド
npm run build:examples # examples を dist-examples/ へ静的ビルド
npm run docs:dev     # ドキュメントサイトの開発サーバ（examples は含まない）
npm run docs:build   # docs/.vitepress/dist へサイト + examples をビルド
npm run docs:preview # ビルドしたサイトの確認（http://localhost:4173/three-auto-lod/）
npm run typecheck    # 型チェック（src + test + examples）
npm run lint         # ESLint（lint:fix で自動修正）
npm run format       # Prettier で整形（format:check でチェックのみ）
npm test             # Vitest を 1 回実行（test:watch で watch）
npm run check        # typecheck + lint + format:check + test（コミット前に必ず通す）
```

単一テストの実行: `npx vitest run test/utils/countTriangles.test.ts`

## ディレクトリ構成

```
src/            ライブラリ本体（公開 API は src/index.ts の export だけ）
  └ simplify/   簡略化（three 非依存の core と three 側）
  └ worker/     Worker プール・プロトコル
  └ lod/        メッシュ単位 LoD（AutoLod, buildLod）
  └ hlod/       HLOD（buildHlod, Hlod, 結合, 焼き込み）
  └ render/     クロスフェード（FadeController, FadeMaterials, precompileFade）
  └ io/         保存データのコンテナ形式（exportLod / exportHlod が使う）
  └ utils/      三角形数の数え上げなど
test/           テスト（src と同じ階層構造をミラー: src/utils/foo.ts → test/utils/foo.test.ts）
  └ helpers/    テスト用ヘルパー（FakeWorker など。*.test.ts ではないので実行対象外）
examples/       動作確認用ページ（Vite の root。ライブラリは ../../src/index.js から直接 import）
  └ gltf/       glTF ビューア（メッシュ単位 LoD）
  └ hlod/       HLOD ビューア（生成した街）
docs/           ドキュメントサイト（VitePress, GitHub Pages）。.vitepress/config.mts にナビ・サイドバー
scripts/        build-docs.js（サイト + examples のビルド）
.claude/rules/  実装メモ（上表）
dist/ dist-examples/ docs/.vitepress/{dist,cache}/  ビルド成果物（git 管理外）
```

## コーディング規約

- TypeScript（`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` 有効）。
- ESM のみ。`module: NodeNext` なので **相対 import には `.js` 拡張子を付ける**（実体は `.ts`）。
- 型のみの import は `import type`（ESLint で強制）。
- 整形は Prettier（シングルクォート、セミコロンあり、printWidth 100、LF）。ESLint はスタイルに関与しない。
- 改行コードは LF（Windows でも）。
- 公開 API には TSDoc コメントを書く。export の追加は必要になってから（減らすのは破壊的変更）。

## テスト

- Vitest。`test/**/*.test.ts` が対象。実行環境は `node` で **WebGL / WebGPU は使えない**。
  テストはジオメトリ操作・選択ロジックなどレンダラ非依存の部分に書き、描画の確認は examples で行う
  （方法は `.claude/rules/examples.md`）。
- テストから本体は `../../src/...js` のように相対パスで import する（内部モジュールも直接 import してよい）。
- 新しい機能・バグ修正にはテストを追加する。

## 作業の完了条件

- `npm run check` がすべて成功していること。
- 仕様変更・機能追加では `docs/` も更新していること（`.claude/rules/docs-site.md`）。`npm run docs:build` が通ること。
- 公開 API を変えた場合は `src/index.ts`、README.md、`docs/api.md` を更新すること。
