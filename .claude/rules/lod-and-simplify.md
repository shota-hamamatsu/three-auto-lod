---
paths:
  - 'src/simplify/**'
  - 'src/worker/**'
  - 'src/lod/**'
  - 'test/simplify/**'
  - 'test/worker/**'
  - 'test/lod/**'
  - 'test/helpers/**'
---

# 簡略化・Worker・メッシュ LoD の実装メモ

仕組みは `docs/logic/simplification.md` / `screen-space-error.md` / `saved-data.md`、フェードは `cross-fade.md`。
three 非依存のファイル・Worker の方針・同期版との一致は CLAUDE.md の前提。ここには守ること（と理由 1 行）だけを書く。
**経緯と計測値は `.claude/notes/lod-and-simplify.md`**（挙動を変える前に該当節を読む）。

## src/simplify/

- `prepareCore`: `RawGeometry` → 簡略化入力（属性のデコード・group を range に・group 間共有頂点のロック・
  非インデックスの完全一致溶接）。溶接後の属性は元の配列型のまま返し、level ジオメトリはそれを参照する。
- `simplifyGeometry.ts`（three 側）: `toRawGeometry(geometry, { forTransfer })` は大きな buffer の一部を指す view だけ
  コピーする（そのまま postMessage すると buffer 全体が複製される）。同期版も Worker 版と同じ `prepareArrays`。
  `createLevelGeometry` / `createWeldedSource` はコピーなしで組み立てる。
- `simplifyCore` は `vertexLock` があれば属性なしでも `simplifyWithAttributes`（`simplify` はロックを受け取らない）。

## src/lod/

- `AutoLod`:
  - `addErrorLevel` の仮の距離は `defaultDistance(error)`（`DEFAULT_SCREEN_SPACE_ERROR`）。`addLevel` は距離順に挿入する
    ので `levelErrors` も同じ位置に splice。`InstancedLod` / `BatchedLod` も同じ既定距離。ヒステリシスの既定は
    `DEFAULT_HYSTERESIS`（`AutoLod.addLevel` は `THREE.LOD` の API なので 0 のまま）。
  - `THREE.LOD.copy` はレベル以外の子を落とすので `copy` を上書きしている。
  - `update(camera, time?)` の選択は `THREE.LOD` と同じ。時刻は `fadeClock.now()`（テストで差し替える）。
    WebGPU のシャドウパスからの呼び出しは `inShadowPass` で無視する（Instanced / Batched も同じ）。
  - フェード中は複数レベルが見えるので、選択中レベルを自前で持つ（`getCurrentLevel()` も上書き）。
  - レイキャスト: `addLevel` でレベルの `raycast` を no-op（元の関数は WeakMap、`removeLevel` で戻す）にし、
    `AutoLod.raycast` がレベル 0 だけを当てる。`raycast` で `false` を返して再帰を止める方式は使わない
    （レベル以外の子に当たらなくなる）。
- `buildLod`: 同期版と Worker 版は `createPlan` / `applyPlan` を共有し、準備と簡略化の実行場所だけが違う。
  同じジオメトリは 1 回だけ簡略化。大きいジオメトリから投入する。スキップ理由は `stats.skipped`。
- `InstancedLod`:
  - `isLOD = true` の duck typing でレンダラに `update(camera)` を呼ばせる（`THREE.LOD` は継承しない）。
  - 行列・色の正は `source`（シーンに入れない）。`instanceMatrix.version` / `instanceColor.version` / `count` の変化で
    キャッシュし直す。変化があったフレームだけ全インスタンスを書き直す。
  - `lodFade` は属性・index を共有する別 `BufferGeometry`（`shareGeometry`）に付ける。**この共有ジオメトリは dispose
    しない**（WebGL の geometry dispose は共有属性の GPU バッファも消す）。
  - `frustumCulling` は既定 off（シャドウパスは update を呼ばないので、on だと視野外の影が消える）。カリング中の
    インスタンスはフェードなしで切り替え、フェード中にカリングされたらフェードを終える。選択は全インスタンスで続ける。
  - 選択の省略は `sameSelection` / `selectionKey`。レイキャストは `source` に委譲して `object` を書き換える。
  - インスタンス数の getter は `instanceCount`（Object3D に r18x で `count` がある）。
- `BatchedLod`:
  - `getGeometryRangeAt`（index は vertexStart を足した値）。レベルは `compactGeometry` で使う頂点だけに詰める。
    元のジオメトリを同じ順で先に足して ID を揃え、インスタンスは `_instanceInfo` を辿って addInstance、削除済みは
    追加後に deleteInstance。`_instanceInfo` / `_geometryInfo` は private だが r170 / r187 にある。
  - レベルが変わったものだけ `setGeometryIdAt`。`owners` 表で元の ID で足したインスタンスにも対応。フェードしない。

## 保存データ（lodData.ts, src/io/）

- `exportLod` は `lodRecords`（WeakMap）から書く。`importLod` は保存した `ratios` / `minTriangles` で `createPlan` し直して
  照合する。**`createPlan` の対象判定や走査順を変えたら `FORMAT_VERSION` を上げる**。
- 溶接したジオメトリは溶接後の属性も保存する。`levelGeometry` がビルドと読み込みの共通部分。
- 読み込んだ配列はデータの buffer の view（コピーしない）。

## 中断（AbortSignal）

- 待ち行列のジョブは除いて reject、実行中は `failJob`（その Worker を terminate。次の dispatch で作り直す）。
- 投入済みジョブの Promise には `catch` を付けておく（unhandled にしない）。
- 置き換え（`applyPlan`）は全ジョブの完了後なので、中断しても `inPlace` の入力は変わらない。

## src/worker/

- レベル並列化: preparer が準備して `MessageChannel` で helper へ送る。`distribute()` は preparer の担当を最少にする。
  preparer の失敗は helper に error を送り、クラッシュ時は同じジョブの他の Worker を terminate してから reject。
- `createSimplifyWorker()` の `new Worker(new URL('./simplify.worker.js', import.meta.url), { type: 'module' })` の形を
  崩さない（Vite / webpack 5 が解釈する）。差し替えは `createWorker`（サブパス `three-auto-lod/worker` がエントリ）。
- `simplify.worker.ts` は薄いラッパーで、本体は `handleSimplifyRequest.ts`。HLOD 用のリクエスト（`protocol.ts`）は
  `mergeAndSimplify`（`quantize` は compact 後、位置・UV は Float32 のまま）、`borders`、`decode`。
  `PrepareOptions.lockPositions` は `lockMatchingVertices` で `vertexLock` に足す。
- `mergeCore` は `prepareCore` の `weld` / `positionRemap` を使う（逆向きは循環するので、共通部分は `prepareCore` に置く）。
- テストでは `test/helpers/FakeWorker.ts`（`structuredClone` + transfer で buffer を detach する）を `createWorker` に渡す。
