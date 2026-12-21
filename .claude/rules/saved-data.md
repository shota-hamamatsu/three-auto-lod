---
paths:
  - 'src/io/**'
  - 'src/lod/lodData.ts'
  - 'src/hlod/hlodData.ts'
  - 'test/io/**'
  - 'test/lod/lodData.test.ts'
  - 'test/hlod/hlodData.test.ts'
---

# 保存データ（exportLod / importLod / exportHlod / importHlod）の実装メモ

形式と圧縮の仕組みは `docs/logic/saved-data.md`。経緯と計測値は `.claude/notes/hlod.md` と `.claude/notes/lod-and-simplify.md` の「保存データ」。

## 共通（src/io/）

- 形式は `src/io/container.ts`。読み込んだ配列はデータの buffer の view（コピーしない）。配列の一覧はバイナリの表
  （JSON に戻さない。ヘッダの解析は区切れない 1 タスク）。ノード数に比例するリストはヘッダに入れず `jsonChunks.ts` で
  チャンクに分ける（200x200 の街で 24 MB のヘッダが 100〜160 ms の Long Task だった）。ヘッダに配列ごと・頂点属性ごとの記述を足すときは既定値を省く。
  **互換性のない変更・走査順の変更では `FORMAT_VERSION` を上げる**。
- 展開（meshopt + 格子 → Float32）は `src/io/decodeCore.ts`（Worker に入る）。格子の `position` は `gridSpecOf` で
  `packed`: 収まれば Int16（保存値 − `PACKED_OFFSET`。中心は `origin + PACKED_OFFSET` で、ビルドの `packPositions` と同じ）。読み込み中は `reader.get(ref, true)` で使い回すバッファへ展開する。
- 読み書きは async（`MeshoptEncoder/Decoder.ready` を待つ）で、`createSlicer` で区切る。

## メッシュ LoD（lodData.ts）

- `exportLod` は `lodRecords`（`applyPlan` が `result.root` をキーに記録する WeakMap）から書く。`importLod` は保存した `ratios` / `minTriangles` で
  `createPlan` し直し、`plan.geometries` と頂点数・三角形数で照合してから `applyPlan` する。
- 溶接したジオメトリは溶接後の属性も保存する（再溶接より速く決定的）。`levelGeometry` がビルドと読み込みの共通部分。

## HLOD（hlodData.ts）

- 照合はメッシュ数と各メッシュの三角形数（`collectItems` で入力を同じ順に集める）。元メッシュは `hlodRecords`（WeakMap）の `originalIndices` で対応付け。
  マテリアルは入力メッシュの初出順の番号か焼き込みマテリアル。読み込み後、球は箱から求め、影のフラグは `applyShadowFlags` でやり直す。
- 統計とアトラスも `hlodRecords`。保存データ内の名前は旧名（`bakedMaterials` など）のまま。
- 位置・UV の格子は **0 基準**（proxy ごとの範囲基準だと境界で一致させた位置が別の値に丸まる）。読んだステップは
  `readGrids`（WeakMap）に覚えて再保存で使う（読み直して保存し直すとバイト一致。テストあり）。
- index buffer コーデックは三角形の頂点を回転するので、`rotationSafe`（`atlasTile` が三角形内で一様）な proxy だけ。
- Worker での展開（`decodeInWorkers`）:
  - チャンクは `reader.buffer.slice` のコピー（利用者の `data` を detach しない）。
  - `take(node)` は `waiting` / `queued` なら取り戻して（queued は abort）メインで展開し、`running` のときだけ待つ
    （busy な Worker を待たない）。`take` は reject しない（失敗チャンクはメインで展開）。
  - 送るのは `poolBusy()` でないときだけ。**取り戻しただけでは送信を止めない**。`take` のたびに `pump`。
  - 中断の signal のリスナーは全ジョブで 1 つ。
  - 同時に送るのは `pool.size × importTuning.chunksPerWorker` まで。`pool` なしは `importTuning.minWorkerBytes` 以上で一時プール。
  - `pump` は 1 回に 1 チャンクだけ送り、次は `yieldToEventLoop` の後（4 MB のコピーと送信をまとめると 50 ms を超える）。
    チャンク分けのループも `slice` で区切る。
