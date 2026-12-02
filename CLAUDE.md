# CLAUDE.md

このリポジトリで作業する人（および Claude などのエージェント）向けのガイドです。

## プロジェクト概要

`three-auto-lod`（仮称）は、three.js で読み込んだ任意の 3D オブジェクト（glTF / OBJ / FBX / STL など）に
LoD（Level of Detail）を自動生成し、表示するためのオブジェクトを提供する TypeScript パッケージです。

- 入力は **形式ではなく three.js の `Object3D` / `BufferGeometry`** に正規化して扱う。
  形式ごとのローダーはこのパッケージでは持たず、three.js 標準ローダーの出力を受け取る。
- **IFC は対象外**（IFC は That Open の Fragments などに既存の LoD があるため）。
- 現在は PoC 段階。API は破壊的に変わりうる。

### 設計方針（調査結果より）

| 段階 | 方式                                                                                         | 状態           |
| ---- | -------------------------------------------------------------------------------------------- | -------------- |
| A    | メッシュ単位の離散 LoD（meshoptimizer で簡略化 → `THREE.LOD` 相当で切替）                    | PoC 対象       |
| B    | HLOD（空間分割 + 遠景はまとめて簡略化）。大規模時は 3D Tiles 出力 + 3DTilesRendererJS も検討 | 後続           |
| C    | クラスタ LoD（Nanite 風, meshoptimizer `clusterlod`, WebGPU）                                | 将来オプション |

注意点:

- スキニング / モーフを持つメッシュは簡略化で壊れやすいので、原則 LoD 対象外にする。
- 簡略化は重い処理なので、ブラウザでは Web Worker + WASM で行う前提で設計する。
- UV シーム・法線などの頂点属性を壊さないこと（`simplifyWithAttributes` 等を検討）。

## コマンド

```sh
npm install          # 依存関係のインストール
npm run build        # dist/ へビルド（tsconfig.build.json）
npm run typecheck    # 型チェック（src + test）
npm run lint         # ESLint
npm run lint:fix     # ESLint 自動修正
npm run format       # Prettier で整形
npm run format:check # 整形チェックのみ
npm test             # Vitest を 1 回実行
npm run test:watch   # Vitest watch モード
npm run check        # typecheck + lint + format:check + test（コミット前に必ず通す）
```

単一テストの実行: `npx vitest run test/utils/countTriangles.test.ts`

## ディレクトリ構成

```
src/            ライブラリ本体（公開 API は src/index.ts から export）
test/           テスト（three.js と同様に src の外に置く）
  └ src と同じ階層構造をミラーする（src/utils/foo.ts → test/utils/foo.test.ts）
dist/           ビルド成果物（git 管理外）
```

## コーディング規約

- 言語は TypeScript（`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` 有効）。
- ESM のみ。`module: NodeNext` なので **相対 import には `.js` 拡張子を付ける**
  （例: `import { foo } from './utils/foo.js'`。実体は `.ts`）。
- 型のみの import は `import type` を使う（ESLint で強制）。
- `three` は **peerDependency**。バンドルに含めない。three 内部（`three/src/...`）には依存しない。
  addons が必要な場合は `three/addons/...` を使う。
- 整形は Prettier に任せる（シングルクォート、セミコロンあり、printWidth 100、LF）。
  ESLint はスタイルに関与しない設定（`eslint-config-prettier`）。
- 改行コードは LF（`.gitattributes` / `.editorconfig` で指定済み。Windows でも LF）。
- 公開 API には TSDoc コメントを書く。

## テスト

- フレームワークは Vitest。`test/**/*.test.ts` が対象。
- 実行環境は `node`。**WebGL / WebGPU は使えない**ので、テストは
  ジオメトリ操作・LoD 選択ロジックなどレンダラ非依存の部分に対して書く。
  レンダラが必要な確認は別途 examples（未作成）で行う。
- テストから本体は `../../src/...js` のように相対パスで import する。
- 新しい機能・バグ修正にはテストを追加する。

## 作業の完了条件

- `npm run check` がすべて成功していること。
- 公開 API を変えた場合は `src/index.ts` の export と、このファイルの記述を更新すること。
