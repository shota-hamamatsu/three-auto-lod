# CLAUDE.md

## プロジェクト概要

`three-auto-lod` は、three.js で読み込んだ任意の 3D オブジェクト（glTF / OBJ / FBX / STL など）に
LoD（Level of Detail）を自動生成し、表示するためのオブジェクトを提供する TypeScript パッケージ。

- 入力は **形式ではなく three.js の `Object3D` / `BufferGeometry`**。形式ごとのローダーは持たない。
- **IFC は対象外**（That Open の Fragments などに既存の LoD があるため）。
- 0.x（0.4.0 を npm で公開済み）。マイナーバージョンで API は破壊的に変わりうる。
- メッシュ単位の LoD（`AutoLod`）と HLOD（`Hlod`）を実装済み。切り替えはどちらもディザによるクロスフェード（影も含む）。

## 崩してはいけない前提

- `src/simplify/` の `simplifyGeometry.ts` 以外、`src/io/decodeCore.ts` は **three.js を import しない**（Worker のバンドルに three が入る）。
- Worker プールは dispatch 時に **空いている Worker だけ** を使い、busy な Worker を待たない（待つと deadlock しうる）。
- **ユーザーの入力・マテリアルを変更しない**（LoD / HLOD は clone、フェードはマテリアルのクローンを差し替えて戻す）。
- `buildLod`（同期）と `buildLodAsync`（Worker）の結果は一致させる。
- スキニング / モーフのメッシュは、全レベルが元のスケルトン・モーフ値を共有する（アニメーションを壊さない）。Instanced / Batched は
  インスタンスごとの LoD。いずれも HLOD では対象外。UV シーム・法線などの頂点属性を壊さない。
- `three` は peerDependency。three 内部（`three/src/...`）には依存しない。addons は `three/addons/...`。

## どこに何があるか

| 知りたいこと                         | 読むもの                                                                            |
| ------------------------------------ | ----------------------------------------------------------------------------------- |
| 使い方・オプション・公開 API         | `docs/guide/*.md`、`docs/api.md`                                                    |
| アルゴリズム・仕組み                 | `docs/logic/*.md`（全体像は `docs/logic/overview.md`）                              |
| 用語                                 | `docs/glossary.md`                                                                  |
| 計測結果                             | `docs/logic/performance.md`                                                         |
| 制限事項                             | `docs/limitations.md`                                                               |
| 実装上の注意・three.js の落とし穴    | `.claude/rules/*.md`（frontmatter の `paths` に合うファイルを読むと自動で読まれる） |
| 経緯・計測値（なぜそうなっているか） | `.claude/notes/*.md`（自動では読まれない。挙動を変える前に該当節を読む）            |
| 計測・図の作成・リリースの手順       | `.claude/skills/`（`/measure`、`/docs-figures`、`/verify-package`、`/release`）     |

実装上の注意は該当する `.claude/rules/*.md` に「守ること + 理由 1 行」で、経緯と数値は `.claude/notes/`、繰り返す手順は `.claude/skills/` に書く
（rules は読むたびにコンテキストに入るので短く保つ。CLAUDE.md も増やさない）。
利用者にも関係すること（仕様・計測結果・制限）は `docs/` に書く。

## コマンド

```sh
npm run dev          # examples の開発サーバ（http://localhost:5173/gltf/ , /hlod/）
npm run docs:build   # docs/.vitepress/dist へサイト + examples をビルド（docs:preview で確認）
npm run check        # typecheck + lint + format:check + test（コミット前に必ず通す）
```

開発には Node 22 以上。その他のスクリプトは `package.json`。単一テストの実行: `npx vitest run test/utils/countTriangles.test.ts`

## コーディング規約

- TypeScript（`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` 有効）。
- ESM のみ。`module: NodeNext` なので **相対 import には `.js` 拡張子を付ける**（実体は `.ts`）。
- 型のみの import は `import type`（ESLint で強制）。
- 整形は Prettier（シングルクォート、セミコロンあり、printWidth 100、LF）。ESLint はスタイルに関与しない。
- 改行コードは LF（Windows でも）。
- 公開 API は `src/index.ts`（とサブパスのエントリ）の export だけ。TSDoc コメントを書く。export の追加は必要になってから（減らすのは破壊的変更）。

## テスト

- Vitest。`test/**/*.test.ts` が対象。実行環境は `node` で **WebGL / WebGPU は使えない**。
  テストはジオメトリ操作・選択ロジックなどレンダラ非依存の部分に書き、描画の確認は examples で行う
  （方法は skill `/measure`）。
- `test/` は `src/` の階層をミラーする（`src/utils/foo.ts` → `test/utils/foo.test.ts`）。`test/helpers/` はテスト用ヘルパー。
- テストから本体は `../../src/...js` のように相対パスで import する（内部モジュールも直接 import してよい）。
- 新しい機能・バグ修正にはテストを追加する。

## 作業の完了条件

- `npm run check` がすべて成功していること。
- 仕様変更・機能追加では `docs/` も更新していること（`.claude/rules/docs-site.md`）。`npm run docs:build` が通ること。
- 公開 API を変えた場合は `src/index.ts`、README.md、`docs/api.md` を更新すること。
