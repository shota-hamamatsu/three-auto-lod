---
paths:
  - 'src/hlod/**'
  - 'test/hlod/**'
  - 'examples/hlod/**'
---

# HLOD の実装メモ

利用者向けの説明は `docs/guide/hlod.md` と `docs/logic/hlod.md`。ここには実装上の注意と経緯を書く。
クロスフェード部分は `cross-fade.md`。

処理の流れ: `buildHlod(root, { pool })` → 毎フレーム `hlod.update(camera, viewportHeight, timeSeconds)` →
`renderer.render`。構築後に `await precompileFade(renderer, scene, camera)`。不要になったら `hlod.dispose()`
（proxy ジオメトリを解放し、フェード中のマテリアルを戻す）。

## buildHlod.ts（構築）

- 分割: メッシュ中心のバウンディングボックスの最長軸で中央値分割する 2 分木。葉は最大 `maxMeshesPerLeaf` 個。
- proxy: 各ノードで子の表現（葉 = 元メッシュ、内部 = 子の proxy）を `mergeMeshes` で結合し、Worker で簡略化。
  下の階層から順に、同じ深さのノードは並列に作る。結果は `compact` で **proxy 専用の小さな頂点バッファ** にする
  （結合入力の頂点を参照し続けるとメモリが深さ倍になるため）。
- **誤差予算**: proxy は「ノード半径 × `proxyErrorRatio`（既定 0.01）」の誤差まで簡略化する（三角形比率ではない）。
  `maxError` を与えないと meshoptimizer の `Prune` が軽い目標でもオブジェクトを丸ごと消して誤差が跳ね上がる
  （実測: 比率 0.5 で誤差 2.26 → 予算方式で 0.11）。
- ノードの誤差 = 子の誤差の最大 + 自分の簡略化誤差（根に向かって単調増加）。
- 元メッシュは clone（geometry / material 共有）を HLOD ルートからの相対行列で配置する。**入力は変更しない**。
  Skinned / Instanced / Batched / morph / 非表示のメッシュは対象外。ライト等のメッシュ以外も持ち越さない。
- proxy の `castShadow` / `receiveShadow` は、その下の元メッシュのどれかが持っていれば true（`applyShadowFlags`）。

- テクスチャの平均色・細部の解析は 1024² で約 6 ms/枚。`createBake` でまとめて行うと Sponza（25 枚）で
  165 ms の Long Task になったので、先に `analyzeTextures` で 8 ms ごとに yield しながら解析しておく
  （結果はテクスチャごとにキャッシュされるので、後の `createBake` / `leafTextureError` は再計算しない）。

## 保存データ（hlodData.ts）

- `exportHlod` は `Hlod.nodes` の順にノード（箱・誤差・子・葉の元メッシュ番号・proxy の属性 / index / group、
  焼き込み版の group）を書き出す。元メッシュは `originalIndices`（clone → 入力の走査順の番号の WeakMap、
  `cloneOriginal` が設定）で入力と対応付ける。マテリアルは入力メッシュの初出順の番号か、焼き込みマテリアル
  （roughness / metalness）として保存する。
- `importHlod` は `collectItems` で入力を同じ順に集め、メッシュ数と各メッシュの三角形数で照合する。
  球はビルドと同じく箱から求める。影のフラグは `applyShadowFlags` でやり直す。
- 焼き込みマテリアル数の統計は `bakeCounts`（WeakMap）に持ち、保存データにも入れる。
- `collectItems` / 分割 / `applyBakeLayouts` の順序を変えると保存データとの対応が変わるので `FORMAT_VERSION` を上げる。

## mergeMeshes.ts（結合, メインスレッド）

- 行列で座標と法線を変換（鏡映変換では巻き順を反転）、`normal` / `uv` / `color` は全入力が持つときだけ残す。
  三角形をマテリアル順に並べ、`MaterialTable`（HLOD 全体で共有するマテリアル配列）の番号で group を作る。
- **頂点カラーへの焼き込み**（`proxyVertexColors`、既定 true）: `bakedColorOf`（`bakeMaterial.ts`）が
  色を返すマテリアル（不透明・FrontSide の MeshStandard/Physical で、発光・alphaMap・alphaTest・
  クリッピングなし）は、その色を `color` 属性に書き込み、共有の `hlod-baked` マテリアル（`vertexColors: true`）
  1 つの group にまとめる。
- **テクスチャ付き**（`bakeTextures`、既定 true）: `map` の平均色 × `color` で焼く。平均色は `analyzeTexture` が
  画像を最大 256 texel に縮小して計算する（sRGB は画素ごとに linear に変換してから平均、テクスチャごとにキャッシュ）。
  DataTexture（RGBA の 8bit / float）は直接計算。圧縮テクスチャ・未ロード画像・CORS で読めない画像は焼けない。
  normal / roughness / metalness / ao / bump / light map は無視する。
- 元マテリアルが `vertexColors` なら頂点色との積。焼いたマテリアル自体も焼ける（白 × 頂点色）ので、
  親ノードで子 proxy を結合しても色が保たれる。
- `hlod-baked` の roughness / metalness は焼いたマテリアルの三角形数加重平均（1 つの値）。
- 複数マテリアルで共有される頂点は最初のマテリアルの色になる（頂点の複製はしない）。
- HLOD では `keepMaterialGroups` で結合し、group を「焼ける・テクスチャなし → 焼ける・テクスチャあり → 焼けない」
  の順（`materialRank`）に並べる。頂点色は常に書き込むので、同じバッファを 2 通りの group 配置で描ける。

## proxy の 2 つの描き方（同じ頂点・index バッファを共有）

- `proxy`（テクスチャ版）: テクスチャなしの焼けるマテリアルを 1 group、テクスチャ付き・焼けないマテリアルは
  自分の group。誤差は `error`（幾何誤差のみ）。
- `bakedProxy`（焼き込み版）: テクスチャ付きも平均色で焼き、焼けるもの全部で 1 group。
  誤差は `bakedError = max(error, textureError)`。テクスチャ付きの焼けるマテリアルがないノードでは作らない（null）。
- 最初の実装（proxy 1 種類で誤差に細部を足す）は、焼き込み版が使えない距離で元メッシュまで降りてしまい、
  斜め上で 1,426 calls（テクスチャを焼かない場合の 3 倍）になった。テクスチャ版を中間段に置いて解決した。

## テクスチャ細部の誤差（bakeMaterial.ts, `textureDetailTolerance` 既定 0.02）

- `analyzeTexture`: 画像を linear で mip ピラミッド（2x2 box）にし、各レベルの contrast
  （texel ごとの RGB 最大差の RMS）を求める。
- `textureDetailSize`: contrast が許容値以下になる最初の mip レベルの texel サイズ（UV 単位）。
- `uvWorldScale`: sqrt(ワールド面積 / UV 面積)（最大 512 三角形を標本）。
- `textureDetailError` = 細部サイズ × UV スケール / repeat。マテリアル色の最大成分で contrast を補正。
- 葉は元メッシュの最大値、内部ノードは子の最大値を `textureError` とする。
- 窓テクスチャの contrast は mip レベル 4→5 で 0.242→0.024 と急に落ちるため、tol 0.02 と 0.05 は同じ結果になる。

## Hlod.ts（実行時）

- ルートから辿り、ノード球の最近点で `bakedError` が許容値以下なら焼き込み版、`error` が以下ならテクスチャ版、
  どちらも駄目なら子へ（葉なら元メッシュ）。視錐台外のノードは丸ごとスキップ。ワールドスケールも考慮。
- 選択は毎フレーム全ノードを辿る単純な実装（ノード数に比例）。

## 既知の制限（利用者向けは docs/limitations.md）

- 隣接ノードの proxy は独立に簡略化するため、連続した面を分割すると境界に隙間が出うる。
- テクスチャアトラス化は未実装（焼けないマテリアルは draw call が残る）。
- テクスチャ細部の誤差は近似（UV スケールは面積比の平均で、縦横で伸び方が違う面では過小評価しうる。
  contrast は linear の RMS で sRGB の暗部は考慮しない）。tol 0.02 でも上空で 3.5% の画素差が残る。
- 結合はメインスレッド（ノード単位に分割して yield 済み）。巨大な葉があると長いタスクになりうる。
