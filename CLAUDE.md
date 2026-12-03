# CLAUDE.md

このリポジトリで作業する人（および Claude などのエージェント）向けのガイドです。

## プロジェクト概要

`three-auto-lod`（仮称）は、three.js で読み込んだ任意の 3D オブジェクト（glTF / OBJ / FBX / STL など）に
LoD（Level of Detail）を自動生成し、表示するためのオブジェクトを提供する TypeScript パッケージです。

- 入力は **形式ではなく three.js の `Object3D` / `BufferGeometry`** に正規化して扱う。
  形式ごとのローダーはこのパッケージでは持たず、three.js 標準ローダーの出力を受け取る。
- **IFC は対象外**（IFC は That Open の Fragments などに既存の LoD があるため）。
- 0.x（初版 0.1.0 を準備済み・未公開）。マイナーバージョンで API は破壊的に変わりうる。
- 利用者向けの説明は README.md（英語）とドキュメントサイト `docs/`（日本語, VitePress, GitHub Pages）。変更履歴は CHANGELOG.md。
- 仕様変更・機能追加のときはドキュメントサイトも更新する（`.claude/rules/docs-site.md`）。

### 設計方針（調査結果より）

| 段階 | 方式                                                                                         | 状態           |
| ---- | -------------------------------------------------------------------------------------------- | -------------- |
| A    | メッシュ単位の離散 LoD（meshoptimizer で簡略化 → `THREE.LOD` 相当で切替）                    | PoC 対象       |
| B    | HLOD（空間分割 + 遠景はまとめて簡略化）。大規模時は 3D Tiles 出力 + 3DTilesRendererJS も検討 | PoC 済み       |
| C    | クラスタ LoD（Nanite 風, meshoptimizer `clusterlod`, WebGPU）                                | 将来オプション |

注意点:

- スキニング / モーフを持つメッシュは簡略化で壊れやすいので、原則 LoD 対象外にする。
- 簡略化は重い処理なので、ブラウザでは Web Worker（`buildLodAsync`）で行う。
- UV シーム・法線などの頂点属性を壊さないこと（`simplifyWithAttributes` 等を検討）。

### 現在の実装（段階 A）

処理の流れ（ブラウザ推奨）:
`buildLodAsync(root, { pool })` → `updateLodThresholds(root, camera, height, pixelError)` →
（任意）`await precompileFade(renderer, scene, camera)`（フェード用マテリアルの事前コンパイル、下記）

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
  - `update(camera, time?)` を上書きし、レベル選択は `THREE.LOD` と同じ（距離 / zoom、表示中レベルにだけ
    hysteresis）にしたうえで、レベル切り替えを **クロスフェード** する（`fadeDuration` 既定 0.25 秒、
    HLOD と同じ仕組み、下記）。レンダラが `autoUpdate` で呼ぶので時刻は `fadeClock.now()`
    （既定 `performance.now() / 1000`、テストでは差し替える）。
  - `THREE.LOD` は表示中レベルを `visible` で判定するが、フェード中は複数レベルが見えるため、
    選択中レベルを自前で持つ（`getCurrentLevel()` も上書き）。最初の `update` で選択外のレベルを隠す。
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

### HLOD（段階 B, `src/hlod/`）

小さなメッシュが大量にあるシーン（街並み、プラント等）向け。メッシュ単位 LoD では draw call が減らないので、
遠くの領域を「結合 + 簡略化した代理メッシュ（proxy）」1 つで描く。

処理の流れ: `buildHlod(root, { pool })` → 毎フレーム `hlod.update(camera, viewportHeight, timeSeconds)` →
`renderer.render`。構築後に `await precompileFade(renderer, scene, camera)` を呼んでおくと、最初のフェードで
シェーダのコンパイルが起きない。不要になったら `hlod.dispose()`（proxy ジオメトリを解放し、フェード中のマテリアルを戻す）。

- `buildHlod.ts`: 構築。
  - 分割: メッシュ中心のバウンディングボックスの最長軸で中央値分割する 2 分木。葉は最大 `maxMeshesPerLeaf` 個。
  - proxy: 各ノードで子の表現（葉 = 元メッシュ、内部 = 子の proxy）を `mergeMeshes` で結合し、Worker で簡略化。
    下の階層から順に、同じ深さのノードは並列に作る。結果は `compact` で **proxy 専用の小さな頂点バッファ** にする
    （結合入力の頂点を参照し続けるとメモリが深さ倍になるため）。
  - **誤差予算**: proxy は「ノード半径 × `proxyErrorRatio`（既定 0.01）」の誤差まで簡略化する（三角形比率ではない）。
    3D Tiles の geometric error と同じ考え方。`maxError` を与えないと meshoptimizer の `Prune` が
    軽い目標でもオブジェクトを丸ごと消して誤差が跳ね上がる（実測: 比率 0.5 で誤差 2.26 → 予算方式で 0.11）。
  - ノードの誤差 = 子の誤差の最大 + 自分の簡略化誤差（根に向かって単調増加）。
  - 元メッシュは clone（geometry / material 共有）を HLOD ルートからの相対行列で配置する。入力は変更しない。
    Skinned / Instanced / Batched / morph / 非表示のメッシュは対象外。ライト等のメッシュ以外も持ち越さない。
  - proxy の `castShadow` / `receiveShadow` は、その下の元メッシュのどれかが持っていれば true（`applyShadowFlags`）。
- `mergeMeshes.ts`: 結合（メインスレッド）。行列で座標と法線を変換（鏡映変換では巻き順を反転）、
  `normal` / `uv` / `color` は全入力が持つときだけ残す。三角形をマテリアル順に並べ、`MaterialTable`
  （HLOD 全体で共有するマテリアル配列）の番号で group を作る。
  - **頂点カラーへの焼き込み**（`proxyVertexColors`、既定 true）: `bakedColorOf`（`bakeMaterial.ts`）が
    色を返すマテリアル（不透明・FrontSide の MeshStandard/Physical で、発光・alphaMap・alphaTest・
    クリッピングなし）は、その色を `color` 属性に書き込み、共有の `hlod-baked` マテリアル（`vertexColors: true`）1 つの group にまとめる。
    → 焼けるマテリアルだけのシーンなら **proxy 1 つ = draw call 1 回**。
  - **テクスチャ付きマテリアル**（`bakeTextures`、既定 true）: `map` の平均色 × `color` で焼く。
    平均色は `analyzeTexture` がメインスレッドで画像を最大 256 texel に縮小して計算する（sRGB は画素ごとに
    linear に変換してから平均、テクスチャごとにキャッシュ）。DataTexture（RGBA の 8bit / float）は直接計算。
    圧縮テクスチャ・未ロード画像・CORS で読めない画像は焼けない（従来どおり自分の group）。
    normal / roughness / metalness / ao / bump / light map は無視する（proxy ではその細部が失われる）。
  - 元マテリアルが `vertexColors` なら頂点色との積。焼いたマテリアル自体も焼ける（白 × 頂点色）ので、
    親ノードで子 proxy を結合しても色が保たれる。焼けないマテリアルは従来どおり自分の group を持つ。
  - `hlod-baked` の roughness / metalness は焼いたマテリアルの三角形数加重平均（1 つの値）。
    元マテリアルごとの roughness / metalness の差は proxy では失われる。
  - 複数マテリアルで共有される頂点は最初のマテリアルの色になる（頂点の複製はしない）。
  - HLOD では `keepMaterialGroups` で結合し、group をマテリアルごとに
    「焼ける・テクスチャなし → 焼ける・テクスチャあり → 焼けない」の順（`materialRank`）に並べる。
    頂点色は常に書き込むので、同じバッファを 2 通りの group 配置で描ける（次項）。
- **proxy の 2 つの描き方**（同じ頂点・index バッファを共有）:
  - `proxy`（テクスチャ版）: テクスチャなしの焼けるマテリアルを 1 group（頂点色）にまとめ、
    テクスチャ付き・焼けないマテリアルは自分の group（テクスチャを保つ）。誤差は `error`（幾何誤差のみ）。
  - `bakedProxy`（焼き込み版）: テクスチャ付きも平均色で焼き、焼けるもの全部で 1 group。
    誤差は `bakedError = max(error, textureError)`。テクスチャ付きの焼けるマテリアルがないノードでは
    `proxy` と同じになるので作らない（null）。
  - 実行時は「焼き込み版で足りるか → テクスチャ版で足りるか → 子へ」の順に選ぶ。遠くは 1 draw call、
    中距離はテクスチャを保った proxy、近くは元メッシュ。
- **テクスチャ細部の誤差**（`textureDetailTolerance`、既定 0.02、`Infinity` で無効）: `bakeMaterial.ts`
  - `analyzeTexture`: 画像を linear で mip ピラミッド（2x2 box）にし、各レベルの「平均色との差」
    （texel ごとの RGB 最大差の RMS = contrast）を求める。
  - `textureDetailSize`: contrast が許容値以下になる最初の mip レベルの texel サイズ（UV 単位）。
    元メッシュは「texel ≒ 1 画素」の mip で描かれるので、その texel が十分小さく映る距離からは平均色との差が
    許容値以下になる、という考え方。
  - `uvWorldScale`: ジオメトリ × 行列の「UV 1 あたりのワールド長」= sqrt(ワールド面積 / UV 面積)（最大 512 三角形を標本）。
  - `textureDetailError` = 細部サイズ × UV スケール / repeat。マテリアル色の最大成分で contrast を補正。
  - 葉は元メッシュの最大値、内部ノードは子の最大値を `textureError` とする。
- `Hlod.ts`: 実行時。ルートから辿り、ノード球の最近点で `bakedError` が `pixelError` px 以下なら焼き込み版、
  `error` が以下ならテクスチャ版の proxy を表示、どちらも駄目なら子へ（葉なら元メッシュ）。視錐台外のノードは丸ごとスキップ。ワールドスケールも考慮。
  選択は毎フレーム全ノードを辿る単純な実装（ノード数に比例）。
- **クロスフェード**（`src/render/`, `fadeDuration` 既定 0.25 秒, 0 で即時切り替え）: HLOD と `AutoLod` で共通。
  - `FadeController`: オブジェクトごとの不透明度を管理し、`update(selected, time, all?)` で選択されたものを 1 へ、
    それ以外を 0 へ進める。部分的に見えるオブジェクトは、その部分木の全 `Mesh` を `FadeMaterials` で差し替える。
  - 選択集合が変わると、外れたメッシュは不透明度 1→0、新しく選ばれたメッシュは 0→1 へ `fadeDuration` かけて
    変化する。途中で選択が戻ればその不透明度から逆向きに戻る。最初の `update` は即時。
  - 描画はアルファブレンドではなく **スクリーンドア（ディザ）**: 画面座標のノイズ（interleaved gradient noise）
    と閾値で fragment を discard する。フェードイン（進捗 p）は noise < p を残し、フェードアウト（残り p）は
    noise >= 1 - p を残すので、同じ進捗の 2 つは **画素単位で相補的**（どの画素もどちらか一方だけ）。
    不透明・深度書き込みのまま、ソート不要。
  - フェード中のメッシュだけ、マテリアルを「ディザを注入したクローン」に差し替える（`FadeMaterials`）。
    `onBeforeCompile` を連結し、`customProgramCacheKey` に `|hlod-fade` を足す（同じ元マテリアルのクローンは
    1 つのプログラムを共有）。**ユーザーのマテリアルは変更しない**。終わったら元のマテリアルに戻す。
  - クローンは **全メッシュで共有**（`FadeMaterialCache`, 既定は `fadeMaterialCache`）: 不透明度を
    `FADE_STEPS`（16）段階に量子化し、元マテリアルごとに「段階 × 向き（in / out）」= 30 個のクローンを持つ。
    フェード値はクローンごとに固定の uniform。フェードアウトは補数側から量子化する（`fadeLevel`）ので、
    p で入るものと 1 - p で出るものは量子化後も相補的。元マテリアルが `dispose` されるとクローンも破棄する。
    クローン作成後の元マテリアルの変更（色・wireframe など）はクローンに反映されないので、変えたら
    `fadeMaterialCache.dispose()`（examples はマテリアル変更時にそうしている）。
  - 最初は (メッシュ, マテリアル) ごとのクローンだったが、three.js はマテリアルごとに初回セットアップ
    （パラメータ計算・uniform の複製など）をするため、大きな切り替えの最初のフレームが重かった（下記の計測）。
  - 共有マテリアルの uniform を描画ごとに書き換える方式は使えない: three.js は組み込みマテリアルの uniform を
    マテリアルが切り替わったときにしか送らない（`uniformsNeedUpdate` は ShaderMaterial 専用）。
    そのため値ごとにクローンを分けている。
  - **影もフェードする**: フェード中のメッシュには `customDepthMaterial` / `customDistanceMaterial` として
    ディザ入りの `MeshDepthMaterial` / `MeshDistanceMaterial`（`fadeMaterialCache.shadow(kind, material, ...)`）
    を付け、終わったら元の値（通常 undefined）に戻す。メッシュが自前の custom depth/distance マテリアルを持つ場合は
    それのクローンをディザする。ディザはシャドウマップの texel 単位で相補的なので、影も新旧が画素単位で混ざる。
    - three.js（`WebGLShadowMap.getDepthMaterial`）は描画ごとに、メッシュのマテリアルの side / map / alphaMap /
      alphaTest / displacement / clipping を depth マテリアルへコピーし、alpha test 等が必要なマテリアル
      （`shadowVariantOf`）には専用の depth マテリアルを使う。同じ分け方で、専用セット（元マテリアルごと）と
      共有セット（`null`）を持つ。元マテリアルが dispose されると専用セットも破棄。
    - map の有無はプログラムを変えるが three は map の変化ではプログラムを作り直さないため、共有セットは
      最初に描いたメッシュ次第でプログラムが決まってしまう。共有セットでは map / alphaMap は効果がない
      （alpha test なし）ので、プロパティを常に null に固定している（`pinNull`）。
    - マテリアル配列のメッシュは先頭のマテリアルでセットを選ぶ（three もグループごとに状態をコピーするだけ）。
  - **事前コンパイル**（`precompileFade(renderer, scene, camera, sources?)`, `src/render/precompileFade.ts`）:
    `fadeObjects()` を持つオブジェクト（`AutoLod` / `Hlod`、既定は scene 内から探す）のメッシュについて、
    (元マテリアル, 頂点レイアウト) ごとに 1 つ、全クローンを付けた一時メッシュ（ジオメトリ共有）を作り、
    `renderer.compileAsync(一時メッシュ, camera, scene)`（無ければ `compile`）でそれだけをコンパイルする
    （scene のライト・霧・環境を使う。scene 自体のマテリアルや scene の構造には触れない）。
    ライト・霧・影でプログラムが変わるので、それらを設定した後に呼ぶ。フェード中のメッシュは元マテリアルで数える
    （`fadeMaterialCache.sourceOf`）。
    - `renderer.shadowMap.enabled` で影を落とすライトがあれば、castShadow のメッシュのディザ影マテリアル
      （平行光・スポットは depth、点光源は distance）も、シャドウパスと同じ条件でコンパイルする:
      1x1 のレンダーターゲットを bind（トーンマッピングなし・linear 出力）、scene のライトは使うが霧・環境は
      一時的に外す（シャドウパスは scene なしで描くため）。一時メッシュには `copyShadowState` で three と同じ状態を写す。

HLOD の PoC で分かったこと（生成した街 40x40: 5,649 メッシュ, 183 万三角形, 7 マテリアル, RTX 4060）:

- 影のフェード（examples/hlod の shadows を on、BasicShadowMap で硬い影にして計測）: 建物をメインカメラから
  隠し（layers）影だけを描いて、pixelError 2→16 / 2→64 の切り替えの半分時点を前後と比較。
  影が変わる画素のうち 前 50% / 後 50% / どちらでもない 0%（ディザなしで描くと 前 99% / 後 1% =
  フェード中は古い影のまま残り、終わった瞬間に切り替わる）。
  影あり（PCF）の事前コンパイルは 510 + 影 60 マテリアル。最初のフェードでプログラムは増えない（9 → 9）。
  最初は影の一時メッシュを空の Scene でコンパイルしたため（ライトなし = シャドウ関連の define が違う）、また共有セットに
  map を写したため（uv あり）、それぞれ 1 つプログラムが漏れていた。
  `AutoLod`（glTF ビューアの shadows を on）でも、36 個の LoD が L0〜L3 → L4 に切り替わる半分時点で、影が変わる画素の
  前 54% / 後 46% / どちらでもない 0%（ディザなしなら 前 93.5% / 後 6.5%）。最初のフェードでプログラムは増えない（12 → 12）。
  影用の地面（`ShadowMaterial`）は暗い背景の上では差が小さいので、計測時は背景を白・不透明度 1 にした。
- **VSM**（`VSMShadowMap`, 街, pixelError 2→16）:
  - three.js は VSM では side を反転せず（`shadowSide` がなければマテリアルの side のまま）、receiveShadow の
    メッシュもシャドウマップに描き、点光源の影は描かない。最初は事前コンパイルが side を反転していたため
    depth プログラムが 1 つ漏れた（16→17）。`copyShadowState(target, material, vsm)` と `precompileFade`
    （`renderer.shadowMap.type` を見て、受けるだけのメッシュも含め、distance は作らない）を直して 16→16。
  - VSM は深度をぼかしてから Chebyshev の不等式で影の濃さを出すので、ディザした深度はぼかしで平均され、
    影は **画素単位の入れ替わりではなく濃さが連続的に変わる**。消える影の画素の進み具合（輝度で前 0 → 後 1）の
    中央値はフェード 25 / 50 / 75% で 0 / 0.34 / 0.65（ディザなしでは常に 0 = 終わった瞬間に消える）。
    変わらないはずの画素のノイズは 0%。理屈の上でも、深度が「遮蔽物 z_c の割合 w」と「その奥の受け手 z_g」の
    2 値なら Chebyshev の上界は 1 - w ちょうどになり、明るさは被覆率に比例する（輝度ではトーンマップ・sRGB の分だけ
    曲がる）。
  - ただし遮蔽物の奥がシャドウマップに何もない（far のまま）と、平均深度が受け手より奥になり「完全に照らされている」
    と判定されて、ディザした遮蔽物の影がほぼ消える（地面を layers でシャドウパスから外した計測では、消える影が
    フェード 25% の時点で既に「後」と同じ明るさになった）。受け手が receiveShadow で描かれる普通のシーンでは起きない。

- 構築: 1,023 proxy を約 0.9 秒（Worker x4）。メインスレッドでの結合は合計約 0.36 秒だが、
  ノードごとに分けて yield しているため 50ms 超の Long Task は 0 件。
- 描画（`update` + render + GPU 同期の 1 フレーム）:
  俯瞰 11.5 ms / 5,650 calls → 1.3 ms / 129 calls、斜め上 13.2 ms → 2.4 ms / 474 calls、
  地上近く 13.4 ms / 4,003 calls → 7.3 ms / 1,022 calls。
- 見た目: HLOD なしとの画素差（RGB 差 > 30）は pixelError 2 で 0.13%、8 でも 0.22%。
  （以上はマテリアル別 group の場合。）
- 頂点カラー焼き込み（8 マテリアルを焼き込み）: 葉の proxy の draw call 合計 2,758 → 512（1 proxy 1 回）。
  同じ条件で交互に計測した 1 フレーム（中央値）: 地上近く 3.34 ms / 1,022 calls → 2.58 ms / 233 calls、
  斜め上 2.55 ms / 857 → 1.54 ms / 119、俯瞰 1.35 ms / 129 → 1.27 ms / 17。
  画素差は 0.3〜0.7%（roughness を平均化した分だけ増える）。構築時間・Long Task は変わらず（0.55 秒 / 0 件）。
- テクスチャの平均色焼き込み（5 種の建物マテリアルのうち 3 種に窓模様のテクスチャ, 交互計測の中央値）:
  葉の draw call 合計 1,291 → 512。地上近く 2.31 ms / 550 calls → 1.58 ms / 233、斜め上 1.89 ms / 430 → 1.25 ms / 120、
  上空 1.41 ms / 240 → 1.05 ms / 61。構築 0.7 秒 / Long Task 0 件。
  見た目: 8x8 / 16x16 画素のブロック平均では HLOD なしとの差 0%（平均色は正しい）が、画素単位では
  斜め上で 20.7%（窓の模様が平板な色になる分）。テクスチャを焼かない場合は 1.0%。
- テクスチャ細部の誤差（2 種の描き方 + `textureDetailTolerance`）。HLOD なしとの画素差と draw call:

  | 視点     | C: テクスチャを焼かない | B: 焼く・細部誤差なし | A: 焼く・tol 0.02 / 0.05 | A: tol 0.01 |
  | -------- | ----------------------- | --------------------- | ------------------------ | ----------- |
  | 地上近く | 563 calls / 0.44%       | 239 / 5.9%            | 476 / 0.42%              | 563 / 0.40% |
  | 斜め上   | 427 / 0.95%             | 120 / 19.1%           | 309 / 2.17%              | 427 / 0.82% |
  | 上空     | 244 / 0.47%             | 62 / 5.5%             | 94 / 3.48%               | 244 / 0.39% |
  | 俯瞰     | 65 / 0.48%              | 17 / 0.50%            | 17 / 0.50%               | -           |
  - A は常に C 以下の draw call。tol を下げるほど C に近づく（画質と draw call の調整つまみ）。
  - 窓テクスチャの contrast は mip レベル 4→5 で 0.242→0.024 と急に落ちるため、tol 0.02 と 0.05 は同じ結果。
  - 最初の実装（proxy 1 種類で誤差に細部を足す）は、焼き込み版が使えない距離で元メッシュまで降りてしまい、
    斜め上で 1,426 calls（C の 3 倍）になった。テクスチャ版を中間段に置くことで解決。

- GPU のクロック等で 1 フレームの時間は実行ごとに揺れるので、比較は **両方を同時に保持して交互に計測** する。
- クロスフェードの検証: カメラを固定して pixelError を 2→16 に変え、フェード前・半分・後の画像を比較。
  変化した画素のうち、半分時点の画素が「前」と一致 50%、「後」と一致 50%、どちらとも違う 0%（斜め上・地上近く）。
  → ディザが相補的に働き、穴や二重描画がないことを確認。シェーダのコンパイルエラーなし。
  `AutoLod`（glTF ビューア）でも同様に、L3→L4 に切り替わる 12 個の LoD で 前 50% / 後 50% / どちらでもない 0%。
  クローンを共有・量子化した後も同じ（423 メッシュがフェードする切り替えで 50% / 50% / 0%）。
- 事前コンパイル（街 40x40, pixelError 2→16 で 423 メッシュがフェードを始めるフレーム, update + render + GPU 同期）:
  - 事前コンパイルなし: 36〜47 ms（以降のフレームは 6〜9 ms）。このフレームでプログラムが 3→6 に増える。
  - (メッシュ, マテリアル) ごとのクローン + 事前コンパイル: 約 32 ms（プログラムは増えないが、
    update でのクローン作成 2 ms と three のマテリアル初期化が残る）。
  - 共有クローン + 事前コンパイル: 18〜21 ms、update 0.3 ms、プログラムは増えない。
    残りは主に初めて描く proxy ジオメトリの GPU 転送で、フェードなし（`fadeDuration` 0）でも同じ切り替えの
    最初のフレームは 7〜13 ms（以降 2〜3 ms）かかる。
  - 事前コンパイル自体: 17 バリアント × 30 = 510 マテリアルを約 0.3 秒（compileAsync, 非同期）。
    glTF ビューアは 4 バリアント / 120 マテリアルを約 0.08 秒。
  - 一時メッシュを 1x1 のシザーで実際に描いてドライバ側のシェーダ準備まで済ませる案も試したが、
    メインスレッドで 70〜450 ms かかり、最初のフレームはほとんど速くならなかったので採用しない。
- 実装中のバグ: 目標に達したメッシュの不透明度を「目標 > 現在なら増やす、そうでなければ減らす」で更新したため、
  表示し終えたメッシュが次の `update` で消えた。単体テストは「落ち着いた後にもう一度 update する」ケースが
  なかったので見逃した（回帰テスト追加済み）。
- 既知の制限:
  - 隣接ノードの proxy は独立に簡略化するため、地形のような **連続した面** を分割すると境界に隙間が出うる
    （今回の街のような独立オブジェクトの集まりでは問題にならない）。
  - 半透明・両面・発光・圧縮テクスチャなどのマテリアルは焼き込めず、マテリアルごとに draw call が残る
    （テクスチャアトラス化は未実装）。
  - テクスチャ細部の誤差は近似: UV スケールは面積比の平均（縦横で伸び方が違う面では過小評価しうる）、
    contrast は linear 空間の RMS（sRGB 表示で暗部の差が目立つ分は考慮しない）、画像は最大 256 texel に縮小して解析。
    tol 0.02 でも上空で 3.5% の画素差が残る。
  - 結合はメインスレッドで行う（ノード単位に分割済み）。巨大な葉があると長いタスクになりうる。
  - クロスフェード中は新旧両方を描くので draw call が一時的に増える（例: 地上近く 476 → 513）。
    VSM（`VSMShadowMap`）では、影を落とすメッシュの背後（光から見て）に何も描かれていないと、フェード中の
    影がほぼ消える（下記）。通常は影を受ける地面などが VSM のシャドウマップに描かれるので問題にならない。
    `precompileFade` を呼ばないと、フェード用マテリアルは最初に使われたフレームでコンパイルされる。
    事前コンパイルの頂点レイアウト判定は近似（属性名・color の要素数・morph・メッシュ種別）なので、
    漏れたバリアントは最初のフェード時にコンパイルされる。

## コマンド

```sh
npm install          # 依存関係のインストール（開発には Node 22 以上）
npm run dev          # examples/ の開発サーバ（Vite, http://localhost:5173/gltf/ , /hlod/）
npm run build        # dist/ へビルド（tsconfig.build.json）
npm run build:examples # examples を dist-examples/ へ静的ビルド（Worker のバンドル確認用）
npm run docs:dev     # ドキュメントサイトの開発サーバ（examples は含まない）
npm run docs:build   # docs/.vitepress/dist へサイト + examples をビルド（DOCS_BASE で base を指定、既定 /three-auto-lod/）
npm run docs:preview # ビルドしたサイトの確認（http://localhost:4173/three-auto-lod/）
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
  └ simplify/   簡略化（three 非依存の core と three 側）
  └ worker/     Worker プール・プロトコル
  └ lod/        メッシュ単位 LoD（AutoLod, buildLod）
  └ hlod/       HLOD（buildHlod, Hlod, 結合, 焼き込み）
  └ render/     描画補助（クロスフェード: FadeController, FadeMaterials, precompileFade）
test/           テスト（three.js と同様に src の外に置く）
  └ src と同じ階層構造をミラーする（src/utils/foo.ts → test/utils/foo.test.ts）
  └ helpers/    テスト用ヘルパー（FakeWorker など。*.test.ts ではないので実行対象外）
examples/       動作確認用ページ（Vite の root。ライブラリは ../../src/index.js から直接 import）
docs/           ドキュメントサイト（VitePress）
  └ .vitepress/config.mts  ナビ・サイドバー
  └ guide/      使い方、logic/ ロジック解説、api.md, examples.md, limitations.md
scripts/        build-docs.js（サイト + examples のビルド）
  └ gltf/       glTF PoC ビューア（メッシュ単位 LoD）
  └ hlod/       HLOD PoC ビューア（生成した街）
dist/           ビルド成果物（git 管理外。npm パッケージには dist と src を含める）
dist-examples/  examples の静的ビルド（git 管理外）
```

### glTF PoC ビューア（examples/gltf）

- 起動時に高ポリゴンのサンプルシーンを生成し、GLTFExporter → GLTFLoader を通して読み込む
  （外部アセット不要）。`.glb` はファイル選択またはドラッグ＆ドロップで差し替え可能。
  `?url=<glbのURL>` でも読み込める。Draco / meshopt 圧縮の glTF にも対応。
  外部ファイル参照のある `.gltf` はファイル選択では読めない（`.glb` を使う）。
- GUI: LoD の on/off、pixel error、クロスフェード時間、フェード用マテリアルの事前コンパイル、レベル別の色分け、ワイヤーフレーム、
  影（off の間は太陽と影用の地面を隠すので、既定の見た目は環境光のみのまま。on で平行光 + `ShadowMaterial` の地面を
  グリッド全体に合わせて置く。読み込んだメッシュは castShadow / receiveShadow を付け、buildLod がレベルへ写す）、Worker 使用の切替、
  簡略化率、グリッド複製数、再ビルド。
- 画面左下に、ビルド時間と実行場所、ビルド中のメインスレッド占有（Long Task の最長 / 合計）、フェード用マテリアルの事前コンパイル結果、
  レベル別の三角形数、実際に描画された三角形数 / draw call、使用中のレベル分布を表示する。
- ブラウザのコンソールから `window.lodDebug` で scene / camera / LoD の一覧を参照できる。

### HLOD PoC ビューア（examples/hlod）

- 起動時に街（建物・屋根・木）を生成して HLOD を構築する。`.glb` の読み込みも可（メッシュ数の多いモデル向け）。
- GUI: HLOD の on/off、pixel error、クロスフェード時間、フェード用マテリアルの事前コンパイル、深さ別の色分け（元メッシュは白）、ワイヤーフレーム、
  影（太陽の影。生成した街・glb のメッシュは castShadow / receiveShadow を付けて読む）、
  頂点カラー焼き込みの on/off、テクスチャの平均色焼き込みの on/off、テクスチャ細部の誤差の on/off と許容 contrast、窓テクスチャ付きの街の on/off、街のサイズ、葉あたりのメッシュ数、proxy の誤差予算（半径比）、再ビルド。
- HUD: 構築時間 / メインスレッドでの結合時間 / Long Task、事前コンパイルしたフェード用マテリアル数と時間、深さ別の proxy 三角形数と draw call、
  実際の描画量、選択状況（元メッシュ数、深さ別 proxy 数、カリングされたノード数、フェード中のメッシュ数）。
- コンソールから `window.hlodDebug`（scene / camera / `getHlod()` / `lib` など）を参照できる。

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

## 公開 API とパッケージ

- `src/index.ts` の export だけが公開 API。高水準の API（`buildLodAsync` / `AutoLod` / `buildHlod` / `Hlod` /
  `SimplifyWorkerPool` / `precompileFade` / `fadeMaterialCache` など）に絞っている。簡略化の core（`simplifyArrays`,
  `prepareArrays` 等）、結合・焼き込み（`mergeMeshes`, `bakedColorOf` 等）、フェードの内部（`injectFade`,
  `FadeMaterials`, `copyShadowState` 等）は内部扱い。テストはモジュールから直接 import する。
  export を増やすのは簡単だが減らすのは破壊的変更なので、追加は必要になってから。
- パッケージには `dist`（tsc 出力）と `src`（ソースマップの参照先）を含める。`npm run build` は dist を消してから作る。
- サブパス `three-auto-lod/worker` は Worker のエントリ（`createWorker` を差し替える利用者向け。Vite の `?worker` で確認済み）。
- 利用者側での確認（0.1.0 準備時）: `npm pack` した tgz を別プロジェクトに入れ、Vite 8（dev / build）と
  webpack 5 で Worker を含め動作。three r170 と r187 で LoD・HLOD・フェード・影の事前コンパイルが
  シェーダエラーなく動き、フェード中にプログラムが増えない。peerDependency は `three >=0.170.0`。
- リリース手順: CHANGELOG と version を更新 → `npm publish`（`prepublishOnly` で check + build）。
  公開 API や Worker の読み込みを変えたときは、上記の tgz での確認をやり直す。
- CI は `.github/workflows/ci.yml`（check / build / build:examples / docs:build / pack --dry-run）。

## ドキュメントサイト（docs/）

- VitePress。`.github/workflows/docs.yml` が main への push でビルドして GitHub Pages に公開する
  （リポジトリの Settings → Pages → Source を "GitHub Actions" にしておく）。base は `/<リポジトリ名>/`。
- `scripts/build-docs.js` が VitePress のビルドの後に examples を `<dist>/examples/` へ Vite でビルドする
  （`--base <base>examples/`）。`docs/examples.md` は `withBase` でそこへリンク・iframe 埋め込みする。
  `docs:dev` では examples は表示されない（`docs:build` + `docs:preview` で確認）。
- ホームは `layout: home` ではなく `layout: doc` に既定テーマの `VPHomeHero` / `VPHomeFeatures` を置いている
  （home レイアウトはサイドバーを出さないため）。
- ガイドは公開 API だけで書く。ロジック解説は内部の仕組み（このファイルの内容を利用者向けにしたもの）。

## 作業の完了条件

- `npm run check` がすべて成功していること。
- 公開 API を変えた場合は `src/index.ts` の export と、このファイル・README.md の記述を更新すること。
