---
paths:
  - 'src/hlod/**'
  - 'test/hlod/**'
  - 'examples/hlod/**'
---

# HLOD の実装メモ

仕組みは `docs/logic/hlod.md` / `docs/logic/saved-data.md`、フェードは `cross-fade.md`。
ここには守ること（と理由 1 行）だけを書く。**経緯と計測値は `.claude/notes/hlod.md`**（挙動を変える前に該当節を読む）。

流れ: `buildHlod(root, { pool })` → 毎フレーム `hlod.update(camera, viewportHeight, timeSeconds)` → render。
構築後に `await precompileFade(...)`、不要になったら `hlod.dispose()`（proxy を解放し、フェード中のマテリアルを戻す）。

## 構築（buildHlod.ts）

- メインスレッドの長いループ（`partition`・clone・`nodeBorderLocks`・`collectItems`・`analyzeTextures`・保存データの
  読み書き）は `createSlicer`（`src/utils/slicer.ts`, 8 ms ごとに yield・中断確認）で区切る。ループを足すときも区切る。
  `partition` はノード番号を深さ優先に保つため子を順に await する。
- `BuildHlodOptions` は簡略化のオプションのうち `normalWeight` / `colorWeight` / `prune` だけを受け付けて Worker へ渡す
  （`maxError` / `lockPositions` はノードごとに上書きするため）。
- proxy の結合・簡略化は Worker（`pool.mergeAndSimplify`）。メインは `createMergeJob` で入力を作るだけ（`mergeTimeMs`）。
  結果は `compact` で proxy 専用の頂点バッファにする（結合入力を参照し続けるとメモリが深さ倍）。
- 子 proxy の再結合では `MERGE_ATTRIBUTES` にない属性が落ちる。proxy に属性を足したらここにも足す（テストあり）。
- 境界の固定: 位置は Worker（`borders`）で求め、メインで結合と **同じ `transformPoint`** で変換する（ビット一致のため）。
- 誤差予算は `maxError` で渡す（比率だけだと `Prune` が物体を丸ごと消す）。三角形があったのに結果が空なら proxy を
  作らず `lost`（誤差は子の最大）。子が `lost` なら親も `lost`（結合すると穴）。保存データでは proxy が null のノード。
- 元メッシュは `cloneOriginal`（`new Mesh(geometry, material).copy(source)`。サブクラスは `clone()`）で、
  `originalIndices` を設定する（保存データの対応付け）。対象外は `collectItems` の `skipReasonOf`。ライト等は持ち越さない。
- proxy の影フラグは `applyShadowFlags`（下の元メッシュのどれかが持てば true）。
- `readLinearTexture`: sRGB は最大 512 px で読み、画素ごとに linear にしてから box 縮小（canvas の縮小は sRGB のまま
  平均して暗くなる）。linear は 256 px で直接。解析結果はテクスチャごとにキャッシュ。

## 結合・焼き込み（mergeMeshes.ts / mergeCore.ts / bakeMaterial.ts）

- 本体は three 非依存の `mergeCore.mergeArrays`（Worker でも同期でも同じコード）。`mergeMeshes` は薄い層。
- 欠けた属性の扱いは docs/logic/hlod.md の通り。`uv` などを「全入力が持つときだけ」に戻さない。
- 焼けるかは `bakedColorOf`、roughness / metalness は `bakedSurfaceOf`（Phong は sqrt(2 / (shininess + 2))、
  Lambert は 1、どちらも metalness 0）。**`roughnessMap` / `metalnessMap` の平均（G / B）を必ず掛ける**
  （glTF は係数 1 + マップ）。読めないマップは roughness 1 / metalness 0。`transmission > 0` は焼かない。
- 複数マテリアルで共有される頂点は最初のマテリアルの色（頂点を複製しない）。
- group は `materialRank` 順（0 焼ける・テクスチャなし → 1 アトラス → 2 その他のテクスチャ → 3 焼けない）。頂点色は
  常に書くので、`applyBakeLayouts` で同じバッファを 3 通りの group（テクスチャ版 rank 0 / アトラス版 0〜1 /
  焼き込み版 0〜2）で描く。

## テクスチャアトラス（textureAtlas.ts）

- `isAtlasable`（sRGB・channel 0・変換なし・読める）。`readTile` は flipY なら行を反転（v = 0 を先頭に）。
- `atlasTile`（Uint8x4, 非正規化）= [列, 行, wrapS + 3·wrapT, テクスチャ有無]。wrap は 0 repeat / 1 clamp / 2 mirror。
- `createAtlasMaterial`: `onBeforeCompile` で注入。wrap 前の UV の微分で `textureGrad`、足跡はタイル以下、座標はその mip の
  半 texel 内側に clamp、サンプルはタイルの最後の mip（平均）で割る（頂点色が「色 × 平均色」なので）。
- WebGPU: `enableWebGPU()` が `setAtlasNodeApplier` で TSL の `colorNode` を付ける。クローンでは消えるので、フェード用
  クローンには `NodeFadeApplier` の第 3 引数から `atlasInputsOf` で付け直す。**WebGPU は同じキャッシュキーで
  ノードのビルド結果を共有する** ので `customProgramCacheKey` にアトラスのテクスチャの uuid を入れる。
  TSL では `attribute(ATLAS_TILE, 'uvec4')` を vec4 にする。

## 保存データ（hlodData.ts, src/io/）

- **`collectItems` / 分割 / `applyBakeLayouts` の順序を変えたら `FORMAT_VERSION` を上げる**。
- 照合はメッシュ数と各メッシュの三角形数。読み込み後、球は箱から求め、影のフラグは `applyShadowFlags` でやり直す。マテリアルは入力メッシュの初出順の番号か焼き込みマテリアル。
- 統計は `buildCounts`（WeakMap）。保存データ内の名前は旧名（`bakedMaterials` など）のまま。
- 位置・UV の格子は **0 基準**（proxy ごとの範囲基準だと境界で一致させた位置が別の値に丸まる）。読んだステップは
  `readGrids`（WeakMap）に覚えて再保存で使う（読み直して保存し直すとバイト一致。テストあり）。
- index buffer コーデックは三角形の頂点を回転するので、`rotationSafe`（`atlasTile` が三角形内で一様）な proxy だけ。
- 展開は `src/io/decodeCore.ts`（three を import しない）。読み込み中は `reader.get(ref, true)` で使い回すバッファへ。
- Worker での展開（`decodeInWorkers`）:
  - チャンクは `reader.buffer.slice` のコピー（利用者の `data` を detach しない）。
  - `take(node)` は `waiting` / `queued` なら取り戻して（queued は abort）メインで展開し、`running` のときだけ待つ
    （busy な Worker を待たない）。`take` は reject しない（失敗チャンクはメインで展開）。
  - 送るのは `poolBusy()` でないときだけ。**取り戻しただけでは送信を止めない**。`take` のたびに `pump`。
  - 中断の signal のリスナーは全ジョブで 1 つ。
  - 同時に送るのは `pool.size × importTuning.chunksPerWorker` まで。`pool` なしは `importTuning.minWorkerBytes` 以上で一時プール。

## 実行時（Hlod.ts）

- proxy（3 種）の `raycast` は no-op。元メッシュだけ当てる（非表示でも Raycaster は当てる）。
- 選択の省略（`sameView`）: 選択に効く状態を足したら比較にも足す。
- `originalsGroup` / `proxiesGroup` は `StaticGroup`: 自分のワールド行列が前回と同じで子の追加もなければ子を更新しない
  （`force` も無視）。元メッシュ・proxy は `matrixAutoUpdate` off なので、動かすには `updateMatrix()` が要る。
  旧挙動の計測は子ごとに `updateMatrixWorld(true)` を呼んで再現する。
