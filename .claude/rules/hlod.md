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
- 大規模シーン（100x100 の街, 35,299 メッシュ）では分割 163 ms・元メッシュの clone 227 ms・境界の固定 307 ms が
  メインスレッドで続き、最長 435 ms の Long Task になった。`createSlicer`（8 ms ごとに yield、中断も確認）で
  `partition`（async。ノード番号は深さ優先のままにするため子を順に await）・clone のループ・`nodeBorderLocks` の
  ループを区切り、50 ms 以下にした。`collectItems` も async で、`traverse` で集めてからメッシュごとのループを区切る
  （200x200 の街で 178 ms の Long Task だった）。`createSlicer` は `src/utils/slicer.ts`（保存データの読み書きと共有）。
- `BuildHlodOptions` は簡略化のオプションのうち `normalWeight` / `colorWeight` / `prune` だけを受け付け、Worker へも
  この 3 つだけを渡す（`maxError` と `lockPositions` はノードごとに上書きするため。0.2 までは受け付けて黙って無視していた）。
- proxy: 各ノードで子の表現（葉 = 元メッシュ、内部 = 子の proxy）を Worker で結合して簡略化する
  （`pool.mergeAndSimplify`）。メインスレッドは `createMergeJob` で入力（生ジオメトリは 1 回だけ列挙し、
  行列・マテリアル番号・rank・焼き込み色・アトラスのタイルを range ごとに）を作るだけ。`mergeTimeMs` はこの準備時間。
  下の階層から順に、同じ深さのノードは並列に作る。結果は `compact` で **proxy 専用の小さな頂点バッファ** にする
  （結合入力の頂点を参照し続けるとメモリが深さ倍になるため）。
  - 子の proxy を再結合するとき、`MERGE_ATTRIBUTES` にない属性は落ちる。`atlasTile` を入れ忘れて
    ルートだけタイルがなくなったことがある（テストあり）。
- **量子化**（`quantizeProxies`）: Worker で compact 後に法線 Int8x4 / 色 Uint8x4（normalized）。位置・UV は Float32
  （保存データでは格子に量子化する。下の「保存データ」）。街の保存データ 99 → 66 MB。
- **境界の固定**（`lockNodeBorders`, `nodeBorderLocks`）: Worker（`borders`）で各メッシュの開いた境界の位置を求め、
  メインスレッドで結合と同じ `transformPoint` で変換する（ビット単位で一致させるため）。葉は深さ優先の番号で、
  各ノードの葉は連続範囲。位置に接する葉の一部だけを含むノードでその位置をロック（`lockPositions` で Worker へ）。
  Sponza 48 頂点。
- **誤差予算**: proxy は「ノード半径 × `proxyErrorRatio`（既定 0.01）」の誤差まで簡略化する（三角形比率ではない）。
  `maxError` を与えないと meshoptimizer の `Prune` が軽い目標でもオブジェクトを丸ごと消して誤差が跳ね上がる
  （実測: 比率 0.5 で誤差 2.26 → 予算方式で 0.11）。
- ノードの誤差 = 子の誤差の最大 + 自分の簡略化誤差（根に向かって単調増加）。
- **proxy なしのノード**（`lost`）: どの物体も予算より小さいと `Prune` が全部消す（200x200 の街のルート。
  空の proxy が選ばれて遠くから街が消えていた）。入力に三角形があるのに結果が空なら proxy を作らず、
  誤差は子の誤差の最大（= 子へ降りる）にする。子が `lost` のノードも結合せず `lost`（結合すると穴が開く）。
  保存データでは proxy が null のノードとしてそのまま往復する（テストあり）。
- 元メッシュは clone（geometry / material 共有）を HLOD ルートからの相対行列で配置する。**入力は変更しない**。
  `cloneOriginal` は `Mesh.clone()` ではなく `new Mesh(geometry, material).copy(source)`（`clone()` は既定引数で
  捨てるジオメトリとマテリアルを作る。35,299 個で 137 → 105 ms）。サブクラスは `clone()` のまま。残りは `Object3D` の
  コンストラクタ自体（defineProperties・uuid）で、three を変えずには縮まない。
  Skinned / Instanced / Batched / morph / 非表示のメッシュは対象外（`collectItems` の `skipReasonOf`、`stats.skipped` に理由ごと）。ライト等のメッシュ以外も持ち越さない。
  階層は平らになるので、入力の内側の `ClippingGroup`（WebGPU のクリップ）は効かない（docs/limitations.md）。
- proxy の `castShadow` / `receiveShadow` は、その下の元メッシュのどれかが持っていれば true（`applyShadowFlags`）。

- テクスチャの解析を `createBake` でまとめて行うと Sponza（25 枚）で 165 ms の Long Task になったので、
  先に `analyzeTextures` で 8 ms ごとに yield しながら解析しておく（結果はテクスチャごとにキャッシュされるので、
  後の `createBake` / `leafTextureError` は再計算しない）。roughness / metalness マップもここで解析する。
- 画像の読み込み（`readLinearTexture`）: canvas の縮小は sRGB のまま平均するので、コントラストの強い
  テクスチャが暗くなる。sRGB は最大 512 px で読んで画素ごとに linear にしてから box で縮小する。
  linear のテクスチャは canvas の平均で正しいので 256 px で直接読む。sRGB 1 枚約 15 ms（1024 px で読むと
  Sponza の構築が 1.85 秒になったので 512 に下げた）。

## 保存データ（hlodData.ts）

- `exportHlod` は `Hlod.nodes` の順にノード（箱・誤差・子・葉の元メッシュ番号・proxy の属性 / index / group、
  焼き込み版の group）を書き出す。元メッシュは `originalIndices`（clone → 入力の走査順の番号の WeakMap、
  `cloneOriginal` が設定）で入力と対応付ける。マテリアルは入力メッシュの初出順の番号か、焼き込みマテリアル
  （roughness / metalness）として保存する。
- `importHlod` は `collectItems` で入力を同じ順に集め、メッシュ数と各メッシュの三角形数で照合する。
  照合の後、proxy の配列を連続するノードごとに約 4 MB のチャンクにして Worker（`decode` リクエスト）で展開する
  （`decodeInWorkers`）。チャンクは `reader.buffer.slice` のコピー（利用者の `data` を detach しない）。配列は 8 バイト
  境界に並ぶので、先頭の配列の位置から切れば raw 配列の view も揃う。`take` は reject しない
  （失敗したチャンクは `decoded` に入らず、`readAttributes` / `readIndex` が `reader.get` でメインスレッドで展開する）。
  送るのは `pool.size × importTuning.chunksPerWorker`（2）チャンクまで（コピーのピークメモリを抑える）。
  `take(node)` はチャンクが `waiting`（未送信）/ `queued`（`decodeArrays` の `onStart` がまだ = Worker 未着手）なら
  取り戻して（queued は job を abort → プールのキューから除かれる）メインスレッドで展開し、`running` のときだけ待つ。
  共有プールがビルド中でも import がメインスレッド版より遅くならないため（「busy な Worker を待たない」）。
  送るのは `poolBusy()` でないときだけ: ほかのジョブがキューにいる（`pool.pending` > 自分の queued 数）か、ほかのジョブが
  全 Worker を使っている（`pool.busyWorkers` − 自分の running 数 ≥ size）。取り戻しただけでは送信を止めない
  （d767080 では止めていた。FIFO なので空いたプールで自分のチャンクを取り戻すことはまずないが、ビルドが一時的に
  いただけで以後ずっと Worker を使わなくなった）。`take` のたびに `pump` するので、プールが空けば送信を再開する。
  中断用の signal は全ジョブで 1 つのリスナーにまとめる（ジョブごとに付けると Node で MaxListeners の警告）。
  `pool` なしでは proxy が `importTuning.minWorkerBytes`（2 MB）以上のときだけ一時プールを作る（テストで値を変える）。
  展開（meshopt + 格子 → Float32）は `src/io/decodeCore.ts` で、three を import しない（Worker に入る）。
  球はビルドと同じく箱から求める。影のフラグは `applyShadowFlags` でやり直す。
- 焼き込みマテリアル数・アトラス・境界の固定数の統計は `buildCounts`（WeakMap）に持ち、保存データにも入れる
  （保存データ内の名前は `bakedMaterials` などの旧名のまま。stats の `bake.materials` などに対応する）。
- アトラスは `{ tileSize, tiles }`（タイルの texel 列）として保存し、読み込みでテクスチャとマテリアルを作り直す。
  マテリアルは `{ atlas: { roughness, metalness } }`。ノードは `atlasGroups` / `atlasTextureError` / `atlasError`。
- `collectItems` / 分割 / `applyBakeLayouts` の順序を変えると保存データとの対応が変わるので `FORMAT_VERSION` を上げる。
- 形式 3（`src/io/container.ts`）: 配列ごとに meshopt の vertex / index sequence / index buffer（`'triangles'`）コーデック。
  縮まなければ raw。配列の offset は JSON に持たず順に積む。利用者向けの説明と計測は `docs/logic/saved-data.md`。
  - proxy の位置は「ノード誤差 / 32 以下の 2 のべき」、UV は 2⁻¹² の **0 基準の格子**（`quantizeToGrid`, Uint32）。
    proxy ごとの範囲を基準にすると、境界の固定で一致させた位置が proxy ごとに別の値に丸まる。
    ステップは最大値の float32 8 ulp 以上（読み直して保存し直すとバイト一致。テストあり）。読んだ配列のステップは
    `readGrids`（WeakMap）に覚えて再保存で使う。
  - index buffer コーデックは三角形の頂点を回転する（provoking vertex が変わる）ので、`atlasTile`（flat varying）が
    三角形内で一様な proxy だけに使う（`rotationSafe`）。index sequence との差は 100x100 の街で 13.1 vs 26.8 MB。
  - 読み書きは async（`MeshoptEncoder/Decoder.ready` を待つ）で、`createSlicer` で区切る。最初は量子化した配列を
    毎回新しく確保して展開し、`i % itemSize` で戻していたので遅かった（100x100 で展開 + 変換 0.4 秒）。
    `reader.get(ref, true)` で読み込み中に使い回すバッファへ展開し、itemSize 2 / 3 は展開したループで変換する。
  - 保存の最後の 108 MB のコピーが 1 タスクで 160〜240 ms になったので、配列ごとに区切った。
  - 計測時は描画ループを止める（`renderer.setAnimationLoop(null)`）。止めないと区切りの間に街の描画（初回のシェーダ
    コンパイルなど）が入り、Long Task として数えられる。

## mergeMeshes.ts / mergeCore.ts（結合）

- `mergeMeshes` は three 側の薄い層（`createMergeJob` → `mergeArrays`）。本体は three 非依存の `mergeCore.mergeArrays`
  （Worker でも同期でも同じコード）。行列で座標と法線を変換（鏡映変換では巻き順を反転）。`normal` / `uv` / `uv1` はどれかの入力が持てば残し、
  欠けた UV は 0（three が属性なしで読む値）、欠けた法線は結合後の位置から面積加重の面法線（`writeFaceNormals`,
  鏡映は符号反転）。`color` は全入力が持つか焼き込むときだけ。以前は「全入力が持つときだけ」で、テクスチャなしの
  背景と結合した proxy から `uv` が消え、テクスチャ付きマテリアルが 1 texel だけを読んでいた
  （TextureTransformMultiTest）。`uv1` は常に落ちていた。
  三角形をマテリアル順に並べ、`MaterialTable`（HLOD 全体で共有するマテリアル配列）の番号で group を作る。
- **頂点カラーへの焼き込み**（`proxyVertexColors`、既定 true）: `bakedColorOf`（`bakeMaterial.ts`）が
  色を返すマテリアル（不透明・FrontSide の MeshStandard/Physical で、発光・alphaMap・alphaTest・
  クリッピングなし）は、その色を `color` 属性に書き込み、共有の `hlod-baked` マテリアル（`vertexColors: true`）
  1 つの group にまとめる。
- **テクスチャ付き**（`bakeTextures`、既定 true）: `map` の平均色 × `color` で焼く。平均色は `analyzeTexture` が
  linear で最大 256 texel に縮小して計算する（読み込みは上記、テクスチャごとにキャッシュ）。
  DataTexture（RGBA の 8bit / float）は直接計算。圧縮テクスチャ・未ロード画像・CORS で読めない画像は焼けない。
  normal / ao / bump / light map は無視する。
- MeshPhong / Lambert（OBJ / FBX のローダーが作る）も焼く（以前は焼けず、ABeautifulGame を Phong にすると
  どの版もルート 14 calls だった）。`bakedSurfaceOf` は Phong を roughness = sqrt(2 / (shininess + 2))、Lambert を 1、
  どちらも metalness 0 とする。`transmission > 0` の Physical（ガラス）は焼かない（不透明な色になっていた）。
- 元マテリアルが `vertexColors` なら頂点色との積。焼いたマテリアル自体も焼ける（白 × 頂点色）ので、
  親ノードで子 proxy を結合しても色が保たれる。
- `hlod-baked` の roughness / metalness は焼いたマテリアルの三角形数加重平均（1 つの値, `bakedSurfaceOf`）。
  **`roughnessMap` / `metalnessMap` の平均（G / B チャネル）も掛ける**。glTF は係数 1 + マップで値を持つので、
  係数だけだと metalness ≈ 1 になり、Sponza の proxy が上から真っ黒に見えた（明るさ比 0.23 → 0.98）。
  読めないマップは roughness 1 / metalness 0 とみなす。
- 複数マテリアルで共有される頂点は最初のマテリアルの色になる（頂点の複製はしない）。
- HLOD では `keepMaterialGroups` で結合し、group を `materialRank` 順（0 焼ける・テクスチャなし → 1 アトラスに入る
  テクスチャ → 2 その他のテクスチャ → 3 焼けない）に並べる。頂点色は常に書き込むので、同じバッファを
  3 通りの group 配置で描ける（`applyBakeLayouts`: テクスチャ版 = rank 0 を 1 group、アトラス版 = rank 0〜1、
  焼き込み版 = rank 0〜2）。

## proxy の 3 つの描き方（同じ頂点・index バッファを共有）

- `proxy`（テクスチャ版）: テクスチャなしの焼けるマテリアルを 1 group、テクスチャ付き・焼けないマテリアルは
  自分の group。誤差は `error`（幾何誤差のみ）。
- `bakedProxy`（焼き込み版）: テクスチャ付きも平均色で焼き、焼けるもの全部で 1 group。
  誤差は `bakedError = max(error, textureError)`。テクスチャ付きの焼けるマテリアルがないノードでは作らない（null）。
- `atlasProxy`（アトラス版）: rank 0〜1 を 1 group（`hlod-atlas` マテリアル）。誤差は
  `atlasError = max(error, atlasTextureError)`。アトラスに入るテクスチャがないノードでは null。
- 最初の実装（proxy 1 種類で誤差に細部を足す）は、焼き込み版が使えない距離で元メッシュまで降りてしまい、
  斜め上で 1,426 calls（テクスチャを焼かない場合の 3 倍）になった。テクスチャ版を中間段に置いて解決した。

## テクスチャアトラス（textureAtlas.ts）

- `buildAtlas`: 焼けるテクスチャ付きマテリアルの `map` のうち `isAtlasable`（sRGB・channel 0・変換なし・読める）
  なものを、`atlasTileSize`（2 のべき、4096² に収まるまで半分）の正方形タイルに `readTile` で縮小
  （linear 平均、flipY なら行を反転して v = 0 を先頭に）。8 ms ごとに yield。`bake.tileOf` を設定する。
- 頂点属性 `atlasTile`（Uint8x4, 非正規化）= [列, 行, wrapS + 3·wrapT, テクスチャ有無]。wrap は 0 repeat /
  1 clamp / 2 mirror。共有頂点は最初の range のタイル（`colorsBaked` の入力 = 子 proxy はそのまま引き継ぐ）。
- WebGPU では `onBeforeCompile` が効かず、アトラス版が焼き込み版と同じ見た目になっていた。`enableWebGPU()`
  （`src/webgpu.ts`）が `setAtlasNodeApplier` で TSL の `colorNode`（同じ読み方）を付ける。クローンでは消えるので、
  フェード用クローンには `NodeFadeApplier` の第 3 引数（元マテリアル）から `atlasInputsOf` で付け直す。
  **WebGPU は同じキャッシュキーのマテリアルでノードのビルド結果（テクスチャも）を共有する** ので、
  `customProgramCacheKey` にアトラスのテクスチャの uuid を入れている。uint8 非正規化の `atlasTile` は TSL では
  `attribute(ATLAS_TILE, 'uvec4')` を vec4 にして flat varying にする（r170 には `setInterpolation` がないので補間のまま。
  三角形の 3 頂点で同じ値なので丸め誤差しか出ない）。WebGPU / WebGL の画素差はほぼ同じ（2.91 / 3.00%）。
- `createAtlasMaterial`: vertexColors の MeshStandardMaterial に `onBeforeCompile` で注入。`flat varying` でタイル、
  UV は wrap 前の値の微分で `textureGrad`（wrap の継ぎ目で mip が跳ねない）。足跡はタイル以下に制限し、
  座標はその mip の半 texel だけタイル内側に clamp（隣のタイルの滲み防止）。頂点色は「色 × 平均色」なので、
  サンプルをタイルの最後の mip（平均）で割る。テクスチャは sRGB の DataTexture（mipmap あり）。
- 誤差 `leafAtlasError` = min(細部サイズ, 1 / tileSize) × UV スケール。タイル以下の大きさの map は 0。
- Sponza: 22 枚が 256² タイル。draw call は焼き込み版と同じ（深さ別 4 / 8 / 11 / 17、テクスチャ版 25 / 44 / 52 / 62）。
  遠景 56 → 13 calls、画素差 0.01% 以下。

## テクスチャ細部の誤差（bakeMaterial.ts, `textureDetailTolerance` 既定 0.02）

- `analyzeTexture`: 画像を linear で mip ピラミッド（2x2 box）にし、各レベルの contrast
  （texel ごとの RGB 最大差の RMS）を求める。
- `textureDetailSize`: contrast が許容値以下になる最初の mip レベルの texel サイズ（UV 単位）。
- `uvWorldScale`: sqrt(ワールド面積 / UV 面積)（最大 512 三角形を標本）。
- `textureDetailError` = 細部サイズ × UV スケール / repeat。マテリアル色の最大成分で contrast を補正。
- 葉は元メッシュの最大値、内部ノードは子の最大値を `textureError` とする。
- 窓テクスチャの contrast は mip レベル 4→5 で 0.242→0.024 と急に落ちるため、tol 0.02 と 0.05 は同じ結果になる。

## Hlod.ts（実行時）

- レイキャストは元メッシュだけ: コンストラクタで proxy（3 種）の `raycast` を no-op にする（以前は非表示の proxy・
  元メッシュが全部当たり、16 個の球で 1 本のレイが 19 ヒットだった）。元メッシュは非表示でも Raycaster は当てる。
- ルートから辿り、ノード球の最近点で `bakedError` → `atlasError` → `error` の順に許容値以下のものを選び
  （`fits(error)`）、どれも駄目なら子へ（葉なら元メッシュ）。視錐台外のノードは丸ごとスキップ。ワールドスケールも考慮。
- **選択の省略**（`sameView`）: カメラの matrixWorld・射影、HLOD の matrixWorld、ビューポートの高さ、pixelError、
  enabled、frustumCulling（Float64Array(52)）が前回と同じで、フェード中のものもなければ選択せず
  `fader.idle(time)` だけ呼ぶ。カメラが動いている間は全ノードを辿る（ノード数に比例）。
- **ワールド行列**: `originalsGroup` / `proxiesGroup` は `StaticGroup`。自分のワールド行列が前回と同じで子の追加も
  なければ子の `updateMatrixWorld` を呼ばない（`matrixAutoUpdate` / `matrixWorldNeedsUpdate` の子だけは呼ぶ）。
  three は `matrixAutoUpdate` の親の下を毎フレーム全部計算し直すので、200x200 の街（234,042 メッシュ）で 49 ms、
  100x100 で 16.5 ms / フレームかかっていた。`force` も無視する（自分の行列が変わらなければ子も変わらない）ので、
  旧挙動の計測は子ごとに `updateMatrixWorld(true)` を呼んで再現する。元メッシュ・proxy はもともと
  `matrixAutoUpdate` off なので、利用者が動かすなら `updateMatrix()`（`matrixWorldNeedsUpdate` が立つ）が必要で、
  その子は更新される。

## 既知の制限（利用者向けは docs/limitations.md）

- 境界の固定は位置の完全一致なので、わずかにずれて接する面の隙間は防げない。
- 焼けないマテリアル、アトラスに入らないテクスチャ（変換・uv1・非 sRGB・読めない）は draw call が残る。
- アルファテストのマテリアルは簡略化で穴の模様が動く（TransmissionTest の球で画素差 43〜47%）。幾何誤差では測れない。
- 200x200 の街: 保存データの JSON ヘッダが 47 MB（`JSON.stringify` / `parse` で 170〜270 ms の Long Task）、
  proxy のバッファ 2.0 GB。ヘッダを縮めるには形式の変更が要る。
- テクスチャ細部の誤差は近似（UV スケールは面積比の平均で、縦横で伸び方が違う面では過小評価しうる。
  contrast は linear の RMS で sRGB の暗部は考慮しない）。tol 0.02 でも上空で 3.5% の画素差が残る。
- アトラスのタイルは保存データに入るので、Sponza の保存データは 4.9 → 11.3 MB になった（形式 3 の圧縮で 4.3 MB）。
