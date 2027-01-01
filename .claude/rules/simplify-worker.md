---
paths:
  - 'src/simplify/**'
  - 'src/worker/**'
  - 'test/simplify/**'
  - 'test/worker/**'
  - 'test/helpers/FakeWorker.ts'
---

# 簡略化・Worker の実装メモ

仕組みは `docs/logic/simplification.md`。three 非依存のファイル・Worker の方針・同期版との一致は CLAUDE.md の前提。
ここには守ること（と理由 1 行）だけを書く。**経緯と計測値は `.claude/notes/lod-and-simplify.md`**（挙動を変える前に該当節を読む）。

## src/simplify/

- `prepareCore`: `RawGeometry` → 簡略化入力（属性のデコード・group を range に・group 間共有頂点のロック・
  非インデックスの完全一致溶接）。溶接後の属性は元の配列型のまま返し、level ジオメトリはそれを参照する。
- `simplifyGeometry.ts`（three 側）: `toRawGeometry(geometry, { forTransfer })` は大きな buffer の一部を指す view だけ
  コピーする（そのまま postMessage すると buffer 全体が複製される）。同期版（`simplifyOnThisThread`）も Worker 版と
  同じ `prepareArrays` + `simplifyLevels` で、レベルはどちらも `createLevels` で組み立てる（同期版と結果を一致させるため、
  経路を分けない）。`createLevels` / `createWeldedSource` はコピーなしで組み立てる。
- 変形（`deformationCore.ts` の試験ポーズ、`deformedError.ts`）: 簡略化の属性（`streams`）と誤差の測定（`poses`）の両方に使う。
  誤差を meshopt の値だけに戻さない（基本姿勢で平らな面は誤差 0 になり、至近距離で粗いレベルが出る）。乱数は固定（同期版と Worker で一致）。
- モーフ属性は `RawGeometry.attributes` に `morphKey` の名前で入れる（溶接・詰め・保存がそのまま使える）。モーフのあるレベルは
  `levelGeometry` で頂点を詰める（three はジオメトリごとに全ターゲットのテクスチャを作る）。元の index は `levelSourceOf`（保存用）。
- 半精度の属性は内部では Uint16Array のビット列 + `float16`。three との受け渡しは `src/utils/halfFloat.ts` だけで行い、
  `Float16BufferAttribute` を直接使わない（r188 で中身が Uint16Array のビットから Float16Array / Float32Array の数値に変わった）。
- `simplifyCore` は `vertexLock` があれば属性なしでも `simplifyWithAttributes`（`simplify` はロックを受け取らない）。

## src/worker/

- レベル並列化: preparer が準備して `MessageChannel` で helper へ送る。`distribute()` は preparer の担当を最少にする。
  preparer の失敗は helper に error を送り、クラッシュ時は同じジョブの他の Worker を terminate してから reject。
- `createSimplifyWorker()` の `new Worker(new URL('./simplify.worker.js', import.meta.url), { type: 'module' })` の形を
  崩さない（Vite / webpack 5 が解釈する）。差し替えは `createWorker`（サブパス `three-auto-lod/worker` がエントリ）。
- `simplify.worker.ts` は薄いラッパーで、本体は `handleSimplifyRequest.ts`。HLOD 用のリクエスト（`protocol.ts`）は
  `mergeAndSimplify`（結果は proxy 専用の `MergedProxy`。`quantize` は compact 後、[-1, 1] の UV は `floatToHalf` で半精度、
  位置は Float32 のまま。Int16 化はメインで親の後）、`borders`、`decode`。
  `PrepareOptions.lockPositions` は `lockMatchingVertices` で `vertexLock` に足す。
- `mergeCore` は `prepareCore` の `weld` / `positionRemap` を使う（逆向きは循環するので、共通部分は `prepareCore` に置く）。
- テストでは `test/helpers/FakeWorker.ts`（`structuredClone` + transfer で buffer を detach する）を `createWorker` に渡す。

## 中断（AbortSignal）

- 待ち行列のジョブは除いて reject、実行中は `failJob`（その Worker を terminate。次の dispatch で作り直す）。
- 投入済みジョブの Promise には `catch` を付けておく（unhandled にしない）。ビルダーは `failFast`（`src/utils/failFast.ts`）の
  `fail` を付け、1 つの失敗で同じビルドの他のジョブを取り消す。
- 失敗（エラー応答・クラッシュ）の後の dispatch は `dispatchLater`（1 タスク後。同期だとビルダーの取り消しより先に次の
  ジョブを Worker に渡してしまう）。`messageerror` は Worker 側が `UNREADABLE_REQUEST_ID` で返し、メイン側は
  `onmessageerror` でそのジョブを失敗させる。`split` の例外もジョブの reject にする。
