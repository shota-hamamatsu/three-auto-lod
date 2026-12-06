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

## README 冒頭の `lod-levels.gif`

- glTF ビューア（3x3、色分け）を 800×480 で、`renderer.setAnimationLoop(null)`・`lib.fadeClock.now` を仮想時刻に差し替え、
  カメラを遠景 → 近景 → 遠景と動かす。
- 毎フレーム `toDataURL` の PNG をローカルの小さな HTTP サーバへ POST して保存する。POST の body に `type` 付きの Blob を
  渡すと CORS のプリフライトで失敗する。
- ffmpeg（palettegen / paletteuse、560px、15fps、32 色）で GIF にする。
- サンプルは簡略化の誤差が小さく、既定の pixel error 2 ではほぼ全体が最も粗いレベルになるので、`updateLodThresholds` で 0.04 にする。
