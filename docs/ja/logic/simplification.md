# 簡略化と Worker

## meshoptimizer の使い方

簡略化は [meshoptimizer](https://github.com/zeux/meshoptimizer) の `simplifyWithAttributes` で行います。

- **誤差は絶対値**（`ErrorAbsolute`）: 誤差はローカル座標の単位で返り、そのまま切り替え距離の計算に使います。
- **頂点属性を考慮**: 法線（`normalWeight`, 既定 0.5）と頂点カラー（`colorWeight`, 既定 1）の差も誤差に含め、
  UV シームや法線の境界を壊しにくくしています。
- **material group ごと**: group ごとに range を分けて簡略化し（`Sparse`）、group 間で共有される頂点は
  ロックして隙間ができないようにします。
- **小さな部分の除去**（`Prune`, 既定 on）: 誤差以下の孤立した小部分は丸ごと消せます。

## 出力: index だけ新しいジオメトリ

簡略化後のジオメトリは **元の頂点属性を共有し、index だけを新しく** 持ちます。追加のメモリは index 分だけです。
頂点数が 65535 以下なら index は Worker 側で 16bit に変換して返します。

![元の頂点属性を共有し、レベルごとに index だけを持つジオメトリ](/images/index-share.svg)

_レベルを増やしても、増えるのは index だけ_

## 準備（`prepareCore`）

three.js の属性をそのまま meshoptimizer に渡せないため、Worker 内で次を行います。

- 正規化整数・インターリーブ・half float の属性をデコード
- 非インデックスジオメトリは **全属性がビット単位で一致する頂点を溶接**（three の `mergeVertices` と違い許容誤差なし）。
  溶接後の属性は元の配列型のまま返し、レベルのジオメトリはそれを参照します
- material group を range に分け、group 間で共有される頂点のロック配列を作る

`simplifyCore` / `prepareCore` は three.js を import しません。Worker のバンドルに three を入れないためです。

## メインスレッドでやること

メインスレッドは `toRawGeometry`（属性をプレーンな配列にする）と `postMessage`、結果のラップだけを行います。

- GLTFLoader の属性は大きな buffer の一部を指す view であることが多く、そのまま送ると下の buffer 全体が
  複製されます。そういう view だけをコピーして transfer します。
- 準備もメインスレッドで行っていた版と比べ、巨大メッシュでの最長 Long Task は
  420 万三角形で 270 ms → 63 ms、非インデックス 100 万三角形で 345 ms → 66 ms になりました。
  残りはほぼ `postMessage` の構造化複製です。

## Worker プールとレベル並列化

`SimplifyWorkerPool` は Worker を遅延生成し、最大 `size` 個で並列に処理するキューです。

- `buildLodAsync` は大きいジオメトリから投入します（長いジョブを先に始めるため）。
- **レベル並列化**: 三角形数が `parallelLevelsMinTriangles`（既定 10 万）以上のジオメトリは、
  レベル（ratio）を複数の Worker で分担します。
  1. 1 つの Worker（preparer）が準備し、準備済み配列を `MessageChannel` 経由で他の Worker（helper）へ直接送る。
     複製は preparer のスレッドで起きるので、メインスレッドの負荷は増えません。
  2. ジョブは dispatch の時点で **空いている Worker だけ** を使い、busy な Worker は待ちません
     （helper はポートからの入力を待つので、待ち合わせると deadlock しうるため）。
  3. preparer が失敗したら helper に error を送り、Worker がクラッシュしたら同じジョブの他の Worker を
     terminate してから reject します。
- **失敗**: 読めない（デシリアライズできない、`messageerror`）リクエスト・レスポンスはそのジョブを失敗させます（待ち続けません）。
  `buildLodAsync` / `buildHlod` のジョブが 1 つ失敗すると、そのビルドの他のジョブを取り消します（待ち行列から外し、実行中の
  ものは terminate）。プールが無駄に処理を続けないようにするためです。

![preparer が準備した配列を MessageChannel で helper に送り、レベルを分担する様子](/images/worker-levels.svg)

_4 レベルを 3 つの Worker で分担する例_

- 効果: 420 万三角形 × 4 レベル（Worker x4）で 16.4 秒 → 6.1〜6.4 秒（約 2.6 倍）。結果は完全に一致します。
  4 倍にならないのは、preparer が準備と複製も担当することと、レベルごとに処理時間が違うためです。
