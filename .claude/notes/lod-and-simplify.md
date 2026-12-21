# 簡略化・Worker・メッシュ LoD の経緯と計測値

`.claude/rules/lod.md` / `simplify-worker.md`（旧 lod-and-simplify.md）の経緯・数値。自動では読み込まれない。触る箇所の節だけ読む。
仕組みは `docs/logic/simplification.md`、利用者向けの計測は `docs/logic/performance.md`。

## AutoLod

- `addErrorLevel`: 0.2 までは誤差そのものを距離にしていたので、`updateLodThresholds` を呼び忘れるとほぼどこからでも
  最も粗いレベルになった。
- レイキャスト: Raycaster は `visible` を見ずに子へ再帰するので、`THREE.LOD.raycast` のままだと全レベル + 距離で
  選んだレベル（2 回目）にヒットしていた。`THREE.LOD.copy` は `this.addLevel` を呼ぶので clone でも効く
  （`Object3D.copy` は own の raycast を写さない）。

## InstancedLod

- フェードで 3 つ目のレベルへ移るときは古い `previous` を捨てる。
- `frustumCulling` の遅延: 描くのは視野 + `cullingMargin * 距離` 以内。カリング中のものが視野に入る / 描画中のものが
  2 倍の余裕より外に出たときだけ計算し直す（回転中も 10° 程度ごと）。local→clip 行列が前回と同じなら判定自体を省く。
  10 万球で中から 14 ms → 4.7 ms（docs/logic/performance.md「Many instances」）。
- 選択の省略（`sameSelection`）: レベルは距離だけで決まるので回転では省ける。100 万インスタンスで静止 10 ms → 0、
  平行移動中は 35 ms のまま（インスタンス数に比例）。
- 平行移動中（0.4, 2026-12-14）: Node で 1 回 61 ms のうち `rebuild`（全レベルの書き直し）が約 49 ms、選択が 8〜12 ms。
  → スロットの差分更新（`LevelSlots`）と余裕距離による選択（`planNear`）で中央値 0.1 ms。ブラウザで毎フレーム全部
  （全選択 + 全書き直しを強制）と交互に: update 46.9 → 0.10 ms、1 フレーム 129 → 25 ms。
  - 全選択は最初 35 ms（余裕の計算でレベルを全部回し、`Math.log2` のヒストグラムを全件）→ 上下の閾値を先に求める
    `keepRanges`（O(1)）と 8192 件の標本で 13 ms。
  - `R` の初期値: 速さが分からない最初は 0（どこへ動いても全選択）。距離 0 のときは全選択しない（`outOfRange`）。
  - WebGPU の検証で canvas を `drawImage` して読むと、同じ描画でも毎回 1〜2% の画素が違った（読み戻しのタイミング）。
    `RenderTarget` + `readRenderTargetPixelsAsync` で読むと 0。
- レベルのバッファの伸縮（0.5, 2026-12-22）: 100 万インスタンス・4 レベル（切り替え 30 / 60 / 120）で地面の 3 上を
  3,000 フレーム移動（Node）。スロットの合計 400 万 → 最大 1,004,213（行列 + フェード + owners で 304 → 76 MB）。
  update 中央値 0.23 → 0.22 ms、最大 56 → 56〜63 ms（全選択。揺れの範囲）。
  - 属性を差し替える案は採らなかった: WebGL は `WebGLBindingStates` が instanceMatrix も比べるので追従するが、
    WebGPU r187 は参照パス（`canReferenceInstanceData`、頂点バッファ数が上限内）だけが追従し、オブジェクト固有ビルドと
    r170 の `InstanceNode` は構築時の属性を握る。メッシュごと作り直せば新しい RenderObject になる。
  - ジオメトリを作り直す案も採らなかった: WebGL の `WebGLBindingStates` は geometry.id ごとの状態に属性を強参照で持ち、
    geometry の dispose（共有属性の GPU バッファも消える）でしか解放されない。同じジオメトリで `setAttribute` すれば
    次の bind で状態が置き換わる。
  - ブラウザ: glTF ビューアの 40 × 40 グリッド（しきい値の距離を 50 倍）を歩き、伸縮後の画像と全書き直し後の画像を比較。
    WebGL は 13 ステップ中 1 回 2 画素（同じ深度の描画順）、WebGPU（RenderTarget で読み戻し）は 0。プログラム数 9 → 9。
- レベル選択のループ（`THREE.LOD` と同じ規則）は AutoLod / InstancedLod / BatchedLod で共通化しない。共有関数
  `selectLevel(levels, current, distance, scale)` にすると 100 万インスタンスの `update` が 32 → 42 ms（2026-12-08、
  Node で計測。既定引数をやめても同じ）。閾値の計算（`errorToDistance`）だけ共有している。

## 簡略化・Worker

- `simplify` はロックを受け取らないので、以前は group 間のロックが属性なしのジオメトリで効いていなかった
  （→ `vertexLock` があれば `simplifyWithAttributes`）。
- Vite の開発サーバでは Worker の `.js` 指定でも `.ts` に解決される。
- 準備を Worker に移した後も、メインスレッドの最長タスクは 70〜90 ms（Worker 起動直後の初回は Worker 生成分だけ長い）。
  残りはほぼ postMessage の構造化複製で、さらに減らすには SharedArrayBuffer（COOP/COEP ヘッダが必要）か、
  ジオメトリ単位より細かい分割が要る。
- レベル並列化が 4 倍にならないのは、preparer が準備と helper への複製も担当することと、レベルごとに処理時間が違うため。

## 保存データ

- `FORMAT_VERSION` は Instanced / Batched を対象に加えたときに 2 にした（現在は 3、`docs/logic/saved-data.md`）。
