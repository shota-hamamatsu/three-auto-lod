---
name: docs-figures
description: ドキュメントサイト（docs/）の図（手書き SVG）・スクリーンショット・README の GIF を作る・直す手順。docs/public/images/ の画像を足すか変えるときに使う。
---

# ドキュメントの図・スクリーンショット・GIF

置き場所と参照のルール（`docs/public/images/`、`x.svg` / `x.en.svg` の対、SVG のエスケープ）は `.claude/rules/docs-site-build.md`。

## 図（手書きの SVG）

- ダークモードでも読めるよう、背景（`#f8fafc` の角丸矩形）を SVG 自身に持たせる。
- 文字を含む図は `x.svg`（日本語）と `x.en.svg`（英語）の両方を直す。英語は文字が長くなるので、はみ出していないか
  `npm run docs:build` → `npm run docs:preview` の表示で確認する（日本語ページも）。
- `dither.svg` / `dither.en.svg` はシェーダと同じノイズ式から `node scripts/make-dither-figure.js` で生成する。手で編集しない。

## スクリーンショット

- examples を 800×480 のビューポートで開き、lil-gui・HUD・stats を隠して撮る（JPEG）。文字を写さないので日英共通。
- バックグラウンドのタブは描画が間引かれるので、決まったフレームが要るときは `renderer.setAnimationLoop(null)` にして
  `hlod.update` を明示的な時刻で呼んでから描く。
- レベルの色分けはビューアの「色分け」表示を使う。
- ドット絵のように拡大して見せたい画像は Markdown で `{.pixelated}` を付ける。直後の段落を `_..._` だけにするとキャプションになる。

- 並べて比べる画像（`pixel-error.jpg`・`proxy-kinds.jpg`）は 1 枚ずつ撮り、ffmpeg の `hstack` / `vstack` でつなぐ。
  何を並べたかはキャプションに書く（画像に文字を入れない）。
- proxy の種類ごとの絵は `hlod.update` を空の関数に差し替え、ある深さのノードの `node.proxies` の `mesh.visible` を
  手で切り替えて撮る（skill `/measure` の「画質」）。
- 影のフェード（`shadow-fade.png`）: HLOD の街は建物が箱で proxy でも影の形が変わらないので、glTF ビューアを
  `ratios` 0.004・grid 1 でビルドし、メッシュを layer 1 に移してカメラから隠す（`sun.shadow.camera.layers.enableAll()`、
  地形は非表示、`ShadowMaterial` の地面と明るい背景）。カメラに写らない LOD はレンダラが `update` しないので、
  各 `AutoLod` の `update(camera)` を描く前に呼ぶ。`BasicShadowMap` でブロブの影の真上から撮る。
- 撮影中に `src/` が変わると Vite がページを再読み込みし、コンソールで作った関数が消える。設定から撮影まで 1 回の実行で行う。

## HLOD・クロスフェードの GIF（`hlod-zoom.gif`・`cross-fade.gif`）

- `lod-levels.gif` と同じく描画ループを止め、`hlod.update(camera, 480, t)` に仮想時刻を渡して 1 フレームずつ描く。
- `hlod-zoom.gif`: 深さで色分けし、カメラを近景 → 遠景 → 近景に動かす。10fps・480px・32 色で約 1.6 MB。
- `cross-fade.gif`: カメラ固定で pixelError を 2 → 16 → 2、`fadeDuration` 1 秒を 1/30 秒刻み（半分の速さ）で撮り、
  中央を切り出して nearest で 1.5 倍にする（ディザの画素が見えるように。パレットは 48 色・ディザなし）。

## README 冒頭の `lod-levels.gif`

- glTF ビューア（3x3、色分け）を 800×480 で、`renderer.setAnimationLoop(null)`・`lib.fadeClock.now` を仮想時刻に差し替え、
  カメラを遠景 → 近景 → 遠景と動かす（初期配置のカメラを視線方向に、原点までの距離の -0.2 → 0.75 倍だけ
  smoothstep で前後させる。静止 13・移動 42・静止 12・移動 42・静止 11 の 120 フレーム）。
- 毎フレーム `toDataURL` の PNG をローカルの小さな HTTP サーバへ POST して保存する。POST の body に `type` 付きの Blob を
  渡すと CORS のプリフライトで失敗する。
- 録画の前に同じ経路を 1 往復（保存しない）してから録る。ヒステリシスで粗いレベルから来たか細かいレベルから来たかで
  同じ位置でも選ばれるレベルが変わり、いきなり録るとループの始めと終わりの色が合わない。保存した最初と最後の
  フレームが一致するか確かめる。
- ffmpeg（palettegen=max_colors=32:stats_mode=diff / paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle、
  560px、15fps）で GIF にする（約 2MB）。
- サンプルは簡略化の誤差が小さく、既定の pixel error 2 ではほぼ全体が最も粗いレベルになるので、`updateLodThresholds` で 0.04 にする。
