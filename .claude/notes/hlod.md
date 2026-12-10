# HLOD の経緯と計測値

`.claude/rules/hlod.md` から移した経緯・数値。自動では読み込まれない。触る箇所の節だけ読む。
仕組みは `docs/logic/hlod.md`、利用者向けの計測は `docs/logic/performance.md`。

## 構築（buildHlod.ts）

- 100x100 の街（35,299 メッシュ）で、分割 163 ms・元メッシュの clone 227 ms・境界の固定 307 ms がメインスレッドで
  続き、最長 435 ms の Long Task だった → `createSlicer` で区切って 50 ms 以下。`collectItems` は 200x200 の街で
  178 ms の Long Task だった。
- `BuildHlodOptions`: 0.2 までは `maxError` / `lockPositions` も受け付けて黙って無視していた。
- 量子化（`quantizeProxies`）で街の保存データ 99 → 66 MB。
- 境界の固定: Sponza で 48 頂点。
- 誤差予算: 比率 0.5 で誤差 2.26 → 予算方式で 0.11。
- `lost`: 200x200 の街のルートで空の proxy が選ばれ、遠くから街が消えていた。
- `cloneOriginal`: `Mesh.clone()` は既定引数で捨てるジオメトリとマテリアルを作る。35,299 個で 137 → 105 ms。
  残りは `Object3D` のコンストラクタ自体（defineProperties・uuid）で、three を変えずには縮まない。
- テクスチャの解析を `createBake` でまとめて行うと Sponza（25 枚）で 165 ms の Long Task → `createBake` のループを `createSlicer` で区切って解析（以前は `analyzeTextures` で先に解析していた）。
- `readLinearTexture`: sRGB 1 枚約 15 ms。1024 px で読むと Sponza の構築が 1.85 秒になったので 512 に下げた。

## 結合・焼き込み

- `normal` / `uv` / `uv1` は以前「全入力が持つときだけ」残していたので、テクスチャなしの背景と結合した proxy から
  `uv` が消え、テクスチャ付きマテリアルが 1 texel だけを読んでいた（TextureTransformMultiTest）。`uv1` は常に落ちていた。
- Phong / Lambert を焼けなかった頃、ABeautifulGame を Phong にするとどの版もルート 14 calls だった。
  `transmission > 0` の Physical（ガラス）は焼くと不透明な色になっていた。
- roughness / metalness マップを掛けていなかった頃、Sponza の proxy が上から真っ黒に見えた（明るさ比 0.23 → 0.98）。
- 最初の実装（proxy 1 種類で誤差に細部を足す）は、焼き込み版が使えない距離で元メッシュまで降り、斜め上で
  1,426 calls（テクスチャを焼かない場合の 3 倍）になった。テクスチャ版を中間段に置いて解決。
- `atlasTile` を `MERGE_ATTRIBUTES` に入れ忘れて、ルートだけタイルがなくなったことがある（テストあり）。
- 窓テクスチャの contrast は mip レベル 4→5 で 0.242→0.024 と急に落ちるため、tol 0.02 と 0.05 は同じ結果になる。

## テクスチャアトラス

- Sponza: 22 枚が 256² タイル。draw call は焼き込み版と同じ（深さ別 4 / 8 / 11 / 17、テクスチャ版 25 / 44 / 52 / 62）。
  遠景 56 → 13 calls、画素差 0.01% 以下。
- WebGPU で `onBeforeCompile` が効かず、アトラス版が焼き込み版と同じ見た目になっていた（→ `setAtlasNodeApplier`）。
  TSL の `atlasTile` は r170 に `setInterpolation` がないので補間のまま（3 頂点で同じ値なので丸め誤差のみ）。
  WebGPU / WebGL の画素差はほぼ同じ（2.91 / 3.00%）。

## 保存データ

- index buffer コーデックと index sequence の差は 100x100 の街で 13.1 vs 26.8 MB。
- 最初は量子化した配列を毎回新しく確保して展開し、`i % itemSize` で戻していたので遅かった（100x100 で展開 + 変換
  0.4 秒）→ `reader.get(ref, true)` で使い回すバッファへ展開し、itemSize 2 / 3 は展開したループで変換。
- 保存の最後の 108 MB のコピーが 1 タスクで 160〜240 ms になったので、配列ごとに区切った。
- ヘッダ（100x100 で 11.3 MB の JSON）の `JSON.parse` が 1 タスク 37〜46 ms → 配列の一覧をバイナリの表に、属性の false の
  フラグを省略（形式 5、JSON 6.2 MB、開く処理 30〜42 ms）。書き換えたヘッダでの `JSON.parse` の比較: 表をバイナリにして
  25 ms、フラグも省略して 21 ms、さらに属性をタプルにして 17 ms（読みにくさに見合わないのでやめた）。
  残りは箱（780 KB）・group・items など。
- 計測時は描画ループを止める（`renderer.setAnimationLoop(null)`）。止めないと区切りの間に街の描画（初回のシェーダ
  コンパイルなど）が入り、Long Task として数えられる。
- `decodeInWorkers`: d767080 では取り戻したら送信を止めていた。FIFO なので空いたプールで自分のチャンクを取り戻すことは
  まずないが、ビルドが一時的にいただけで以後ずっと Worker を使わなくなった。
- 2026-12: 簡略化のために `decodeInWorkers` を消すか検討し、残すと決めた。メインのみは 100x100 で約 1.7 倍遅い
  （中央値 925 vs 559 ms）が、Long Task はむしろ少なかった（Worker 側は 9 回中 4〜6 回、最大 281 ms）。
  原因は `performance.now` を差し替えて区切りの間隔とスタックを取って調べた（LoAF では slicer の再開としか出ない）。
  長いものは続けて import したときの GC（各回の前に 8 秒待つと消える）。50〜56 ms はチャンク分け（区切りなし約 25 ms）
  - 最初の 8 チャンクのコピーと送信を 1 タスクでしていたため → 区切って 1 タスク 1 チャンクにした。
    データを開く処理（ヘッダ）の 43〜54 ms は全方式で残っている。
    消すなら約 150 行の状態機械・`importTuning`・プールの `onStart` / `pending` / `busyWorkers` が不要になる。
- ジョブごとに signal のリスナーを付けると Node で MaxListeners の警告が出た。

## 実行時（Hlod.ts）

- レイキャスト: 以前は非表示の proxy・元メッシュが全部当たり、16 個の球で 1 本のレイが 19 ヒットだった。
- `StaticGroup` の前: three は `matrixAutoUpdate` の親の下を毎フレーム全部計算し直すので、200x200 の街
  （234,042 メッシュ）で 49 ms、100x100 で 16.5 ms / フレームかかっていた。

## 既知の制限の数字（利用者向けは docs/limitations.md）

- アルファテストのマテリアルは簡略化で穴の模様が動く（TransmissionTest の球で画素差 43〜47%）。幾何誤差では測れない。
- 200x200 の街: 保存データの JSON ヘッダが 47 MB（`JSON.stringify` / `parse` で 170〜270 ms の Long Task）、
  proxy のバッファ 2.0 GB。ヘッダを縮めるには形式の変更が要る。
- テクスチャ細部の誤差は tol 0.02 でも上空で 3.5% の画素差が残る。
- アトラスのタイルは保存データに入るので、Sponza の保存データは 4.9 → 11.3 MB になった（形式 3 の圧縮で 4.3 MB）。
