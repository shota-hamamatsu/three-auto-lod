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

利用者向けの説明は `docs/guide/mesh-lod.md`、`docs/guide/bundlers.md`、`docs/logic/simplification.md`、
`docs/logic/screen-space-error.md`。ここには実装上の注意と経緯を書く。

## 処理の流れ

- ブラウザ: `buildLodAsync(root, { pool })` → `updateLodThresholds(root, camera, height, pixelError)` →
  （任意）`await precompileFade(renderer, scene, camera)`
- 同期版（Node・テスト用）: `await initSimplifier()` → `buildLod(root)` → `updateLodThresholds(...)`

## src/simplify/

- `simplifyCore.ts` / `prepareCore.ts`: **typed array だけを扱い three.js を import しない**
  （Worker で動くため。ここに three を import すると Worker バンドルに three が入る）。
  - `simplifyCore`: meshoptimizer 呼び出し本体（`simplifyArrays`）。
  - `prepareCore`: `RawGeometry`（three の属性をプレーンにしたもの）から簡略化入力を作る（`prepareArrays`）。
    正規化整数・インターリーブ・half float の属性をデコードし、material group を range に分け、
    group 間で共有される頂点をロックする。
  - 非インデックスジオメトリは **全属性がビット単位で一致する頂点** を溶接する（three の `mergeVertices` と違い
    許容誤差なし）。溶接後の属性は元の配列型のまま（de-interleave して）返し、level ジオメトリはそれを参照する。
- `simplifyGeometry.ts`: three.js 側の薄い層。
  - `toRawGeometry(geometry, { forTransfer })`: `BufferGeometry` → `RawGeometry`。`forTransfer` のとき、
    大きな buffer の一部を指す view（GLTFLoader で一般的）だけをコピーして transfer 対象にする
    （そのまま postMessage すると下の buffer 全体が複製されるため）。
  - `prepareGeometry` / `simplifyGeometry`: 同期版（`prepareArrays` を呼ぶだけ。Worker 版と同じコード）。
  - `createLevelGeometry` / `createWeldedSource`: Worker の結果から level ジオメトリを組み立てる（コピーなし）。
  - 出力は **元の頂点属性を共有し、index だけ新しい** `BufferGeometry`。
    index は頂点数が 65535 以下なら Worker 側で 16bit に変換して返す。
  - `ErrorAbsolute` を使うので、誤差は **ローカル座標の単位**。
  - material group ごとに簡略化し（`Sparse`）、group 間で共有される頂点はロックして隙間を防ぐ。

## src/lod/

- `AutoLod.ts`: `THREE.LOD` のサブクラス。`levelErrors`（ローカル単位の誤差）から画面上の誤差（px）が
  `pixelError` 以下になる距離を計算し、`levels[i].distance` に入れる。ワールドスケールも考慮する。
  - `addErrorLevel` は仮の距離として `defaultDistance(error)`（fov 50°・1080 px・2 px、`DEFAULT_SCREEN_SPACE_ERROR`）を入れる。
    0.2 までは誤差そのものを距離にしていたので、`updateLodThresholds` を呼び忘れるとほぼどこからでも最も粗いレベルになった。
    `addLevel` は距離順に挿入するので、`levelErrors` は挿入位置に splice する。`InstancedLod` / `BatchedLod` も同じ既定距離。
    ヒステリシスの既定値は `DEFAULT_HYSTERESIS`（0.1、`buildLod` と共通）。`AutoLod.addLevel` は `THREE.LOD` の API なので 0 のまま。
  - `THREE.LOD.copy` はレベル以外の子を落とすので `copy` を上書きしている。
  - `update(camera, time?)` を上書きし、レベル選択は `THREE.LOD` と同じ（距離 / zoom、表示中レベルにだけ
    hysteresis）にしたうえで、切り替えをクロスフェードする（`cross-fade.md`）。レンダラが `autoUpdate` で呼ぶので
    時刻は `fadeClock.now()`（テストでは差し替える）。
    WebGPU のシャドウパスからの呼び出し（影用のカメラ）は `inShadowPass` で無視する（`InstancedLod` / `BatchedLod` も同じ。
    詳細は `cross-fade.md` の WebGPU）。
  - `THREE.LOD` は表示中レベルを `visible` で判定するが、フェード中は複数レベルが見えるため、
    選択中レベルを自前で持つ（`getCurrentLevel()` も上書き）。最初の `update` で選択外のレベルを隠す。
  - レイキャスト: Raycaster は `visible` を見ずに子へ再帰するので、`THREE.LOD.raycast` のままだと全レベル + 距離で
    選んだレベル（2 回目）にヒットしていた。`addLevel` を上書きしてレベルの `raycast` を no-op にし（元の関数は
    WeakMap に保存、`removeLevel` で戻す）、`AutoLod.raycast` がレベル 0 だけを元の関数で当てる（`object` はレベル 0）。
    `raycast` で `false` を返して再帰を止める方式は、レベル以外の子（元メッシュの子）まで当たらなくなるので使わない。
    `THREE.LOD.copy` は `this.addLevel` を呼ぶので clone でも効く（Object3D.copy は own の raycast を写さない）。
- `buildLod.ts`: 階層をたどり、対象の `Mesh` を `AutoLod` に置き換える（既定では clone に対して）。
  同じジオメトリを共有するメッシュは 1 回だけ簡略化する。Skinned / morph / 小さいメッシュはスキップし、
  `stats.skipped` に理由ごとの件数を記録する。`InstancedMesh` → `InstancedLod`、`BatchedMesh` → `BatchedLod`
  （`convertInstances: false` ならスキップ）。計画の entry は `kind`（mesh / instanced / batched）で分かれる。
  - `buildLod`（同期）と `buildLodAsync`（Worker）は計画（`createPlan`）と適用（`applyPlan`）を共有し、
    準備と簡略化の実行場所だけが違う。**両者の結果は一致させる**（テストとブラウザで確認済み）。
  - `buildLodAsync` ではメインスレッドは `toRawGeometry` + postMessage と、結果のラップだけを行う。
  - 大きいジオメトリから投入する（長いジョブを先に始め、並列化の効果を得るため）。
- `InstancedLod.ts`: `isLOD = true` を duck typing で持たせて、レンダラ（WebGL / WebGPU の projectObject）に
  `update(camera)` を呼ばせる（シャドウパスでは呼ばれない）。`THREE.LOD` は継承しない
  （レンダラは `isLOD` のオブジェクト自体を描かないので、描画はレベルごとの子 `InstancedMesh` が行う）。
  - 元の `InstancedMesh` は `source`（シーンに入れない）。行列・色の正は `source` で、`instanceMatrix.version` /
    `instanceColor.version` / `count` の変化を見て位置・拡大率をキャッシュし直す。
  - レベルの `InstancedMesh` は容量 = 元の容量。変化（選択・フェード・インスタンス）があったフレームだけ
    全インスタンスを書き直す。フェードは `previous`（フェードアウト中のレベル）と `progress` をインスタンスごとに持つ
    （3 つ目のレベルへ移るときは古い previous を捨てる）。
  - `lodFade` 属性はユーザー / レベルのジオメトリを変えないよう、属性・index を共有する別 `BufferGeometry`
    （`shareGeometry`）に付ける。**この共有ジオメトリは dispose しない**（WebGL の geometry dispose は共有している
    属性の GPU バッファも消すため）。`dispose()` はレベルの `InstancedMesh.dispose()`（インスタンスバッファ）だけ。
  - バウンディングスフィアは `source` の全インスタンス分を全レベルで共有（レベルごとに計算し直さない）。
  - `frustumCulling`（既定 off。シャドウパスは update を呼ばないので、on だと視野外の影が消える）:
    インスタンスごとの球（ジオメトリの球 × 最大拡大率）を local 空間の視錐台（proj * view * matrixWorld）で判定。
    遅延: 描くのは視野 + `cullingMargin * 距離` 以内。カリング中のものが視野に入る / 描画中のものが 2 倍の余裕より
    外に出たときだけ計算し直す（回転中も 10° 程度ごと）。local→clip 行列が前回と同じなら判定自体を省く。
    カリング中のインスタンスはフェードなしで切り替え、フェード中にカリングされたらフェードを終える
    （画面外のフェードでクローンへの差し替えが続かないように）。選択（getLevelAt）は全インスタンスで続ける。
    計測は 10 万球で中から 14 ms → 4.7 ms（docs/logic/performance.md「Many instances」）。
  - **選択の省略**（`sameSelection`）: local 空間のカメラ位置・距離スケール・インスタンス数・各レベルの distance /
    hysteresis を `selectionKey` に覚え、同じで `updateCulling` の変化もフェード中のものもなければ選択を省く
    （マテリアルの差し替えだけはやり直す）。レベルは距離だけで決まるので回転では省ける。100 万インスタンスで
    静止 10 ms → 0、平行移動中は 35 ms のまま（インスタンス数に比例）。
  - レイキャストは `source` に委譲し、`object` を `InstancedLod` に書き換える。
  - Object3D には r18x で `count` があるので、インスタンス数の getter は `instanceCount`。
- `BatchedLod.ts`: `BatchedMesh` から各ジオメトリを取り出し（`getGeometryRangeAt` の vertexStart / indexStart。
  BatchedMesh の index は vertexStart を足した値で入っている）、簡略化したレベルを **使う頂点だけに詰めて**
  （`compactGeometry`）新しい `BatchedMesh` に足す。元のジオメトリを先に同じ順で足すので ID は元と同じ。
  インスタンスは `_instanceInfo` を順に辿って addInstance し、削除済みのものは追加後に deleteInstance して ID を揃える。
  `_instanceInfo` / `_geometryInfo` は private だが r170 と r187 の両方にある（確認済み）。
  - 毎フレーム全インスタンスの行列を読み、レベルが変わったものだけ `setGeometryIdAt`。ジオメトリ ID →
    (元 ID, レベル) の表（`owners`）を持つので、利用者が元の ID でインスタンスを足しても動く。
  - フェードしない（BatchedMesh にはインスタンスごとの任意の値を渡す口がない）。

## 保存データ（src/lod/lodData.ts, src/io/）

- `exportLod(result)` は `lodRecords`（`applyPlan` が結果ごとに WeakMap に記録する、計画順の対象ジオメトリと
  残したレベル）から書き出す。`importLod` は保存した `ratios` / `minTriangles` で `createPlan` し直し、
  `plan.geometries`（走査順・初出順）と頂点数・三角形数で照合してから `applyPlan` する。
  **`createPlan` の対象判定や走査順を変えると保存データとの対応が崩れる**ので、そのときは `FORMAT_VERSION` を上げる
  （Instanced / Batched を対象に加えたときに 2 にした）。BatchedMesh は取り出したジオメトリが plan.geometries に入る。
- 溶接したジオメトリは、レベルが参照する溶接後の属性も保存する（再溶接より速く、決定的）。
- 形式（`src/io/container.ts`）: マジック "TALD" + 形式バージョン + JSON ヘッダ + 8 byte 境界の typed array 列。
  読み込んだ配列はデータの buffer の view（コピーしない）。互換性のない変更では `FORMAT_VERSION` を上げる。
- `levelGeometry(source, index, groups)` がレベルジオメトリの組み立ての共通部分（ビルドと読み込みで共有）。

## 中断（AbortSignal）

- `buildLodAsync` / `buildHlod` の `signal` はプールの `prepareAndSimplify(..., signal)` に渡す。
  プール側は、待ち行列のジョブなら取り除いて reject、実行中なら `failJob`（そのジョブの Worker を terminate）。
  Worker は次の dispatch で作り直される。
- 中断前に投入したジョブの reject が unhandled にならないよう、ジョブの Promise には `catch` を付けておく。
- 置き換え（`applyPlan`）は全ジョブの完了後なので、中断しても `inPlace` の入力は変わらない。

## src/worker/

- `SimplifyWorkerPool`: Worker を遅延生成して最大 `size` 個で並列処理するキュー。
  - `prepareAndSimplify(raw, ratios, options, transfer)`: 準備と簡略化を Worker で行う（`buildLodAsync` が使う）。
  - `simplify(input, ratios)`: 準備済み配列の簡略化のみ（1 Worker）。入力の typed array は transfer される。
  - **レベル並列化**: 三角形数が `parallelLevelsMinTriangles`（既定 10 万）以上のジオメトリは、
    レベル（ratio）を複数の Worker に分けて簡略化する。
    - 1 つの Worker（preparer）が準備し、準備済み配列を `MessageChannel` 経由で他の Worker（helper）へ
      直接送る。複製は preparer のスレッドで起きるので、メインスレッドの負荷は増えない。
    - ジョブは FIFO。ジョブは dispatch 時点で **空いている Worker だけ** を（レベル数まで）使い、
      busy な Worker を待たない。**helper はポートの入力を待つため、待ち合わせると deadlock しうるので
      この方針を崩さないこと**。`distribute()` で ratio を割り振る（preparer の担当が最少）。
    - preparer の準備失敗は helper に error を送って伝える。Worker のクラッシュ時は、そのジョブの
      他の Worker（入力待ちのまま止まる可能性がある）を terminate してから reject する。
- `createSimplifyWorker()`: `new Worker(new URL('./simplify.worker.js', import.meta.url), { type: 'module' })`。
  この形は Vite / webpack 5 が解釈する。Vite の開発サーバでは `.js` 指定でも `.ts` に解決される。
  特殊なバンドラ構成では `new SimplifyWorkerPool({ createWorker })` で差し替える
  （パッケージのサブパス `three-auto-lod/worker` がエントリ）。
- `simplify.worker.ts`: Worker のエントリ（薄いラッパー）。処理本体は `handleSimplifyRequest.ts`。
- HLOD 用のリクエスト（`protocol.ts`）:
  - `mergeAndSimplify`（`pool.mergeAndSimplify(job, ratio, options)`）: `mergeCore.mergeArrays` で結合してから
    `prepareAndSimplify` と同じ処理（準備・簡略化・compact）を行い、`quantize` なら compact 後に法線を Int8x4、
    色を Uint8x4（どちらも normalized）にする。位置と UV は Float32 のまま（境界の位置の完全一致のため）。
  - `borders`（`pool.borderPositions(raw)`）: `mergeCore.borderPositions` でメッシュの開いた境界の位置を返す。
  - `PrepareOptions.lockPositions`（Float32 の xyz 列）: `prepareArrays` が `lockMatchingVertices` で一致する頂点を
    `vertexLock` に足す。
- `simplifyCore` は `vertexLock` があれば属性なしでも `simplifyWithAttributes` を使う
  （`simplify` はロックを受け取らないので、以前は group 間のロックが属性なしのジオメトリで効いていなかった）。
- `mergeCore.ts` も three 非依存（Worker で動く）。`prepareCore` の `weld` / `positionRemap` を使う
  （逆向きの import は循環になるので、共通部分は `prepareCore` に置く）。
- Node には Web Worker がないので、テストでは `test/helpers/FakeWorker.ts`（`structuredClone` + transfer で
  本物同様に buffer を detach する）を `createWorker` に渡す。

## 経緯・計測から分かったこと

- 巨大な単一メッシュでのメインスレッド占有（最長 Long Task）は、準備を Worker に移して
  420 万三角形 270 ms → 63 ms、非インデックス 100 万三角形 345 ms → 66 ms。残りはほぼ postMessage の構造化複製。
  さらに減らすには SharedArrayBuffer（COOP/COEP ヘッダが必要）か、ジオメトリ単位より細かい分割が要る。
- レベル並列化（420 万三角形 x 4 レベル, Worker x4）: 16.4 秒 → 6.1〜6.4 秒。結果は完全に一致。
  メインスレッドの最長タスクはどちらも 70〜90 ms（Worker 起動直後の初回は Worker 生成分だけ長い）。
  4 倍にならないのは、preparer が準備と helper への複製も担当することと、レベルごとに処理時間が違うため。
- その他の計測値は `docs/logic/performance.md`。
