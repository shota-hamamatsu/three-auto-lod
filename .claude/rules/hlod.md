---
paths:
  - 'src/hlod/**'
  - 'test/hlod/**'
---

# HLOD の実装メモ

仕組みは `docs/logic/hlod.md`。保存データ（hlodData.ts）は `saved-data.md`。フェード（`Hlod.update` の切り替え）を
変えるときは `src/render/` を読む（`cross-fade.md` が読み込まれる）。
ここには守ること（と理由 1 行）だけを書く。**経緯と計測値は `.claude/notes/hlod.md`**（挙動を変える前に該当節を読む）。

流れ: `buildHlod(root, { pool })` → 毎フレーム `hlod.update(camera, viewportHeight, timeSeconds)` → render。
構築後に `await precompileFade(...)`、不要になったら `hlod.dispose()`（proxy を解放し、フェード中のマテリアルを戻す）。

## 構築（buildHlod.ts と分割先）

- `buildHlod.ts` は流れ（分割・proxy の構築順・中断と後始末）だけ。入力の収集と複製は `hlodInputs.ts`、境界の固定は
  `borderLocks.ts`、焼き込み・アトラス・variant の group は `proxyBake.ts`、build と import が共有する組み立て
  （`createProxies`・影フラグ・統計・`hlodRecords`）は `hlodAssembly.ts`。
- メインスレッドの長いループ（`partition`・clone・`nodeBorderLocks`・`collectItems`・`createBake`（テクスチャ解析）・`buildAtlas`・保存データの
  読み書き）は `createSlicer`（`src/utils/slicer.ts`, 8 ms ごとに yield・中断確認）で区切る。ループを足すときも区切る。
  `partition` はノード番号を深さ優先に保つため子を順に await する。
- `BuildHlodOptions` は簡略化のオプションのうち `normalWeight` / `colorWeight` / `prune` だけを受け付けて Worker へ渡す
  （`maxError` / `lockPositions` はノードごとに上書きするため）。
- proxy の結合・簡略化は Worker（`pool.mergeAndSimplify`）。メインは `createMergeJob` で入力を作るだけ（`mergeTimeMs`）。
  結果は `compact` で proxy 専用の頂点バッファにする（結合入力を参照し続けるとメモリが深さ倍）。
- 子 proxy の再結合では `MERGE_ATTRIBUTES` にない属性が落ちる。proxy に属性を足したらここにも足す（テストあり）。
  UV はノードのどのマテリアルも読まない（`readsUv`）とき結合しない。
- 位置の Int16 化（`proxyPositions.ts` の `packPositions`）は **親を作り終えた深さだけ**（親の結合は子の Float32 の
  境界位置がロックと一致することに頼る）。格子は保存データと同じ `positionStep`（0 基準）で、proxy のメッシュ（3 種とも）に
  一様スケール + 平行移動の `matrix` を持たせ、箱・球も詰めた空間へ写す。収まらなければ格子を `MAX_COARSENING` 倍まで粗くする
  （ステップは保存データに入る）。書き出しは `unpackedPositions` で格子値に戻し、読み込みは Worker が保存値から直接 Int16 にして
  `adoptPackedPositions`（中心は min + 32767 で揃う。ビルドと読み込みで位置・行列が一致。テストあり）。
- 境界の固定: 位置は Worker（`borders`）で求め、メインで結合と **同じ `transformPoint`** で変換する（ビット一致のため）。
- 誤差予算は `maxError` で渡す（比率だけだと `Prune` が物体を丸ごと消す）。三角形があったのに結果が空なら proxy を
  作らず `lost`（誤差は子の最大）。子が `lost` なら親も `lost`（結合すると穴）。保存データでは proxy が null のノード。
- 元メッシュは `cloneOriginal`（`new Mesh(geometry, material).copy(source)`。サブクラスは `clone()`）で、
  呼び出し側が入力の番号を `originalIndices`（`hlodRecords` に入る）に記録する（保存データの対応付け）。**`collectItems` / 分割 / `bakeLayouts` の順序を変えたら
  保存データの `FORMAT_VERSION` を上げる**。対象外は `collectItems` の `skipReasonOf`。ライト等は持ち越さない。
- proxy の影フラグは `applyShadowFlags`（下の元メッシュのどれかが持てば true）。
- `readLinearTexture`: sRGB は最大 512 px で読み、画素ごとに linear にしてから box 縮小（canvas の縮小は sRGB のまま
  平均して暗くなる）。linear は 256 px で直接。解析結果はテクスチャごとにキャッシュ。

## 結合・焼き込み（mergeMeshes.ts / mergeCore.ts / bakeMaterial.ts）

- 本体は three 非依存の `mergeCore.mergeArrays`（Worker で動く）。`mergeMeshes.ts` はメインで入力を作る
  `createMergeJob` だけ（同期で結合するのはテスト用ヘルパー `test/helpers/mergeMeshes.ts`）。
- 結合結果は全属性一致の頂点を溶接する（元ジオメトリ内の重複が残ると proxy の簡略化が進まず、大きくなる）。
- 欠けた属性の扱いは docs/logic/hlod.md の通り。`uv` などを「全入力が持つときだけ」に戻さない。
- 焼けるかは `bakedColorOf`、roughness / metalness は `bakedSurfaceOf`（Phong は sqrt(2 / (shininess + 2))、
  Lambert は 1、どちらも metalness 0）。**`roughnessMap` / `metalnessMap` の平均（G / B）を必ず掛ける**
  （glTF は係数 1 + マップ）。読めないマップは roughness 1 / metalness 0。`transmission > 0` は焼かない。
- 複数マテリアルで共有される頂点は最初のマテリアルの色（頂点を複製しない）。
- group は `materialRank` 順（0 焼ける・テクスチャなし → 1 アトラス → 2 その他のテクスチャ → 3 焼けない）。頂点色は
  常に書くので、`bakeLayouts` と `createProxies` で同じバッファを 3 通りの group（テクスチャ版 rank 0 / アトラス版 0〜1 /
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

## 実行時（Hlod.ts）

- 選択を省いたフレームも `fader.idle(time)` で時計だけ進める（`FadeController`）。
- proxy（3 種）の `raycast` は no-op。元メッシュだけ当てる（非表示でも Raycaster は当てる）。
- 距離は `camera.zoom` で割る（`THREE.LOD` と同じ）。正投影は `orthographicDistance`。
- `cloneOriginal` は clone → 入力メッシュを WeakMap に記録（`Hlod.sourceOf`）。JSON でコピーできない `userData` は
  `cloneSharingUncopyableUserData`（`src/utils/userData.ts`、失敗したときだけ入力の userData を一時的に外して共有）。
- `frustumCulling` は既定 off（視野外のノードは何も選ばれず影が消えるため。InstancedLod と同じ）。カリングされたノード
  （今回と前回の選択、祖先を含む）のメッシュは `FadeController` の `instant` でフェードせずに切り替える。
- 選択の省略（`sameView`）: 選択に効く状態を足したら比較にも足す（`lastView` の長さも）。zoom は
  `updateProjectionMatrix()` 前でも効くので値そのものを比べる。
- `originalsGroup` / `proxiesGroup` は `StaticGroup`: 自分のワールド行列が前回と同じで子の追加もなければ子を更新しない
  （`force` も無視）。元メッシュ・proxy は `matrixAutoUpdate` off なので、動かすには `updateMatrix()` が要る。
  旧挙動の計測は子ごとに `updateMatrixWorld(true)` を呼んで再現する。
