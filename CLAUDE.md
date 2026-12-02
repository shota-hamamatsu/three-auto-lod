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
- 簡略化は重い処理なので、ブラウザでは Web Worker（`buildLodAsync`）で行う。
- UV シーム・法線などの頂点属性を壊さないこと（`simplifyWithAttributes` 等を検討）。

### 現在の実装（段階 A）

処理の流れ（ブラウザ推奨）:
`buildLodAsync(root, { pool })` → `updateLodThresholds(root, camera, height, pixelError)`

同期版（Node・テスト用）: `await initSimplifier()` → `buildLod(root)` → `updateLodThresholds(...)`

- `src/simplify/simplifyCore.ts` / `prepareCore.ts`: **typed array だけを扱い three.js を import しない**
  （Worker で動くため。ここに three を import すると Worker バンドルに three が入る）。
  - `simplifyCore`: meshoptimizer 呼び出し本体（`simplifyArrays`）。
  - `prepareCore`: `RawGeometry`（three の属性をプレーンにしたもの）から簡略化入力を作る（`prepareArrays`）。
    正規化整数・インターリーブ・half float の属性をデコードし、material group を range に分け、
    group 間で共有される頂点をロックする。
  - 非インデックスジオメトリは **全属性がビット単位で一致する頂点** を溶接する（three の `mergeVertices` と違い
    許容誤差なし）。溶接後の属性は元の配列型のまま（de-interleave して）返し、level ジオメトリはそれを参照する。
- `src/simplify/simplifyGeometry.ts`: three.js 側の薄い層。
  - `toRawGeometry(geometry, { forTransfer })`: `BufferGeometry` → `RawGeometry`。`forTransfer` のとき、
    大きな buffer の一部を指す view（GLTFLoader で一般的）だけをコピーして transfer 対象にする
    （そのまま postMessage すると下の buffer 全体が複製されるため）。
  - `prepareGeometry` / `simplifyGeometry`: 同期版（`prepareArrays` を呼ぶだけ。Worker 版と同じコード）。
  - `createLevelGeometry` / `createWeldedSource`: Worker の結果から level ジオメトリを組み立てる（コピーなし）。
  - 出力は **元の頂点属性を共有し、index だけ新しい** `BufferGeometry`（メモリ節約）。
    index は頂点数が 65535 以下なら Worker 側で 16bit に変換して返す。
  - `ErrorAbsolute` を使うので、誤差は **ローカル座標の単位**。
  - material group ごとに簡略化し（`Sparse`）、group 間で共有される頂点はロックして隙間を防ぐ。
- `src/lod/AutoLod.ts`: `THREE.LOD` のサブクラス。`levelErrors`（ローカル単位の誤差）から
  画面上の誤差（px）が `pixelError` 以下になる距離を計算し、`levels[i].distance` に入れる。
  ワールドスケールも考慮する。`THREE.LOD.copy` はレベル以外の子を落とすので `copy` を上書きしている。
- `src/lod/buildLod.ts`: 階層をたどり、対象の `Mesh` を `AutoLod` に置き換える（既定では clone に対して）。
  同じジオメトリを共有するメッシュは 1 回だけ簡略化する。Skinned / Instanced / Batched / morph /
  小さいメッシュはスキップし、`stats.skipped` に理由ごとの件数を記録する。
  `buildLod`（同期）と `buildLodAsync`（Worker）は計画（`createPlan`）と適用（`applyPlan`）を共有し、
  準備と簡略化の実行場所だけが違う。両者の結果は一致する（テストとブラウザで確認）。
  `buildLodAsync` ではメインスレッドは `toRawGeometry` + postMessage と、結果のラップだけを行う。
- `src/worker/`: Worker 関連。
  - `SimplifyWorkerPool`: Worker を遅延生成して最大 `size` 個で並列処理するキュー。
    - `prepareAndSimplify(raw, ratios, options, transfer)`: 準備と簡略化を Worker で行う（`buildLodAsync` が使う）。
    - `simplify(input, ratios)`: 準備済み配列の簡略化のみ（1 Worker）。入力の typed array は transfer される。
    - **レベル並列化**: 三角形数が `parallelLevelsMinTriangles`（既定 10 万）以上のジオメトリは、
      レベル（ratio）を複数の Worker に分けて簡略化する。
      - 1 つの Worker（preparer）が準備し、準備済み配列を `MessageChannel` 経由で他の Worker（helper）へ
        直接送る。複製は preparer のスレッドで起きるので、メインスレッドの負荷は増えない。
      - ジョブは FIFO。ジョブは dispatch 時点で **空いている Worker だけ** を（レベル数まで）使い、
        busy な Worker を待たない。helper はポートの入力を待つため、待ち合わせると deadlock しうるので
        この方針を崩さないこと。`distribute()` で ratio を割り振る（preparer の担当が最少）。
      - preparer の準備失敗は helper に error を送って伝える。Worker のクラッシュ時は、そのジョブの
        他の Worker（入力待ちのまま止まる可能性がある）を terminate してから reject する。
    - `buildLodAsync` は大きいジオメトリから投入する（長いジョブを先に始め、並列化の効果を得るため）。
  - `createSimplifyWorker()`: `new Worker(new URL('./simplify.worker.js', import.meta.url), { type: 'module' })`。
    この形は Vite / webpack 5 が解釈する。Vite の開発サーバでは `.js` 指定でも `.ts` に解決される。
    特殊なバンドラ構成では `new SimplifyWorkerPool({ createWorker })` で差し替える。
  - `simplify.worker.ts`: Worker のエントリ（薄いラッパー）。処理本体は `handleSimplifyRequest.ts`。
  - Node には Web Worker がないので、テストでは `test/helpers/FakeWorker.ts`（`structuredClone` + transfer で
    本物同様に buffer を detach する）を `createWorker` に渡す。

PoC で分かったこと:

- meshoptimizer の誤差は幾何的な誤差なので、シェーディングの劣化（面の角張り）は過小評価されがち。
  見た目の基準として `pixelError` は 1〜2px 程度から調整する。
- 参考値（RTX 4060, 生成サンプル 3x3 = 約 740 万三角形）: LoD なし 約 1.6 ms/frame →
  あり 約 0.55 ms/frame（22 万三角形）。
- LoD 生成（同サンプル, 4 ジオメトリ, 計 83 万三角形）: メインスレッド 約 1.4〜1.8 秒（その間 UI 停止）→
  Worker x4 で 約 0.6〜0.8 秒、50ms 超のメインスレッド占有（Long Task）は 0 件。
- 巨大な単一メッシュでのメインスレッド占有（最長 Long Task）:
  インデックス付き 420 万三角形 270 ms → 63 ms、非インデックス 100 万三角形 345 ms → 66 ms
  （準備をメインスレッドで行っていた版 → Worker で行う版）。残りはほぼ postMessage の構造化複製（memcpy）。
  さらに減らすには SharedArrayBuffer（COOP/COEP ヘッダが必要）か、ジオメトリ単位より細かい分割が要る。
- 巨大な単一メッシュ（420 万三角形 x 4 レベル, Worker x4）のビルド時間: 1 Worker で約 16.4 秒 →
  レベル並列化で約 6.1〜6.4 秒（約 2.6 倍）。結果は完全に一致。メインスレッドの最長タスクは
  どちらも 70〜90 ms（Worker 起動直後の初回は Worker 生成分だけ長い）。
  4 倍にならないのは、preparer が準備と helper への複製も担当することと、レベルごとに処理時間が違うため。
- 隠れたタブでは `requestAnimationFrame` が間引かれるため、メインスレッドのブロック計測は
  フレーム間隔ではなく Long Tasks API で行う（ビューアの HUD もそうしている）。

## コマンド

```sh
npm install          # 依存関係のインストール
npm run dev          # examples/ の開発サーバ（Vite, http://localhost:5173/gltf/）
npm run build        # dist/ へビルド（tsconfig.build.json）
npm run build:examples # examples を dist-examples/ へ静的ビルド（Worker のバンドル確認用）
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
examples/       動作確認用ページ（Vite の root。ライブラリは ../../src/index.js から直接 import）
  └ gltf/       glTF PoC ビューア
  └ helpers/    テスト用ヘルパー（FakeWorker など。*.test.ts ではないので実行対象外）
dist/           ビルド成果物（git 管理外）
dist-examples/  examples の静的ビルド（git 管理外）
```

### glTF PoC ビューア（examples/gltf）

- 起動時に高ポリゴンのサンプルシーンを生成し、GLTFExporter → GLTFLoader を通して読み込む
  （外部アセット不要）。`.glb` はファイル選択またはドラッグ＆ドロップで差し替え可能。
  `?url=<glbのURL>` でも読み込める。Draco / meshopt 圧縮の glTF にも対応。
  外部ファイル参照のある `.gltf` はファイル選択では読めない（`.glb` を使う）。
- GUI: LoD の on/off、pixel error、レベル別の色分け、ワイヤーフレーム、Worker 使用の切替、
  簡略化率、グリッド複製数、再ビルド。
- 画面左下に、ビルド時間と実行場所、ビルド中のメインスレッド占有（Long Task の最長 / 合計）、
  レベル別の三角形数、実際に描画された三角形数 / draw call、使用中のレベル分布を表示する。
- ブラウザのコンソールから `window.lodDebug` で scene / camera / LoD の一覧を参照できる。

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
  レンダラが必要な確認は examples で行う。
- テストから本体は `../../src/...js` のように相対パスで import する。
- 新しい機能・バグ修正にはテストを追加する。

## 作業の完了条件

- `npm run check` がすべて成功していること。
- 公開 API を変えた場合は `src/index.ts` の export と、このファイルの記述を更新すること。
