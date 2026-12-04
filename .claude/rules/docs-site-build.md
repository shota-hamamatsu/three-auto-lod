---
paths:
  - 'docs/**'
  - 'scripts/build-docs.js'
  - '.github/workflows/docs.yml'
---

# ドキュメントサイトの構成とビルド

更新のルールは `docs-site.md`。ここはサイト自体を触るときの情報。

- VitePress（`docs/.vitepress/config.mts` にナビ・サイドバー）。ページを足したらサイドバーにも足す。
  - **2.0.0-alpha.21 に固定**（`^` なし）。1.6.4 は Vite 5 / esbuild 0.21 に依存し、開発サーバの脆弱性
    （`npm audit` で high 1 / moderate 2）が 1.x では直らないため上げた。設定・テーマの変更は不要だった。
    alpha を上げるときは `docs:build` と日英ページ・examples の埋め込み・検索を確認する。安定版が出たら移る。
- i18n は VitePress の `locales`。英語が root（`/`, `docs/`）、日本語が `/ja/`（`docs/ja/`）。サイトを開くと英語が表示される。ナビ・サイドバー・UI の文言は
  ロケールごとに `config.mts` で持つ（ローカル検索は自動でロケール別になる）。
- ページ固有の CSS は Markdown の `<style>` に書かず `docs/.vitepress/theme/custom.css` に置く（両言語のページで共有するため）。
- `.github/workflows/docs.yml` が main への push でビルドして GitHub Pages に公開する
  （リポジトリの Settings → Pages → Source を "GitHub Actions" にしておく）。base は `/<リポジトリ名>/`。
- `scripts/build-docs.js` が VitePress のビルドの後に examples を `<dist>/examples/` へ Vite でビルドする
  （`--base <base>examples/`）。`docs/examples.md` は `withBase` でそこへリンク・iframe 埋め込みする。
  `docs:dev` では examples は表示されない（`docs:build` + `docs:preview` で確認。`.claude/launch.json` の `docs-preview`）。
- `docs:preview` のサーバは起動時のファイル一覧を持つので、`docs:build` し直したらサーバも再起動する
  （しないと新しいハッシュのアセットが 404 になる）。
- ホームは `layout: home` ではなく `layout: doc` に既定テーマの `VPHomeHero` / `VPHomeFeatures` を置いている
  （home レイアウトはサイドバーを出さないため）。
  - VitePress 2 の `VPHomeFeatures` は `ul` / `li` / `h2` / `a` で組まれているので、`.vp-doc` のリスト・リンク・見出しの
    スタイルが効いて崩れる。`config.mts` で `postcssIsolateStyles({ includeFiles: [/vp-doc\.css/] })` を入れ、
    `.vp-raw` の中には vp-doc.css を当てない。既定の `includeFiles` は base.css も含み、そうするとリセットが外れて
    ブラウザ既定の黒丸・下線が戻るので vp-doc.css だけにする。
  - 既定テーマは 960px 以上で features を 4 列にするが、サイドバー付きの本文幅では狭いので `custom.css` で 2 列に固定。
- 数式（`$...$`）は使わない（markdown-it-mathjax3 を入れていない）。式はコードブロックで書く。
- Prettier は `::: details` などのコンテナの閉じ `:::` を直前のリストに取り込んでインデントすることがある。
  リストの後は空行を入れてから `:::` を書く。
- `vitepress` コマンドを引数なしで実行するとリポジトリ直下で開発サーバが起動し `.vitepress/cache` ができる。
  必ず `docs` ディレクトリを指定する（npm スクリプトを使う）。

## 画像

- 画像は `docs/public/images/` に置き、Markdown から `/images/x.svg` で参照する（base は自動で付く。生 HTML では `withBase`）。
  画像の直後の段落を `_..._` だけにするとキャプションの見た目になる（`docs/.vitepress/theme/custom.css`）。
  ドット絵のように拡大して見せたい画像は `{.pixelated}` を付ける。
- 図は手書きの SVG。ダークモードでも読めるよう、背景（`#f8fafc` の角丸矩形）を SVG 自身に持たせる。
- SVG は XML なので、文字の `<` / `&` は `&lt;` / `&amp;` にする（しないと画像全体が表示されない）。
- 文字を含む図は言語ごとに持つ: `x.svg`（日本語）と `x.en.svg`（英語）。英語ページ（`docs/`）は `.en.svg` を参照する。
  図を直したら両方を直し、英語は文字が長くなるのではみ出していないか表示で確認する。
  スクリーンショットは文字を写さないので共通。
- `dither.svg` / `dither.en.svg` はシェーダと同じノイズ式から `node scripts/make-dither-figure.js` で生成する。手で編集しない。
- スクリーンショットは examples を 800×480 のビューポートで開き、lil-gui・HUD・stats を隠して撮る（JPEG）。
  バックグラウンドのタブは描画が間引かれるので、決まったフレームが要るときは
  `renderer.setAnimationLoop(null)` にして `hlod.update` を明示的な時刻で呼んでから描く。
  レベルの色分けはビューアの「色分け」表示を使う。
- README 冒頭の `lod-levels.gif` は glTF ビューア（3x3、色分け）を 800×480 で、`renderer.setAnimationLoop(null)`・
  `lib.fadeClock.now` を仮想時刻に差し替えてカメラを遠景 → 近景 → 遠景と動かし、毎フレーム `toDataURL` の PNG を
  ローカルの小さな HTTP サーバへ POST して保存、ffmpeg（palettegen / paletteuse、560px、15fps、32 色）で作った。
  サンプルは簡略化の誤差が小さく、既定の pixel error 2 ではほぼ全体が最も粗いレベルになるので、`updateLodThresholds`
  で 0.04 にしてある。POST の body に `type` 付きの Blob を渡すと CORS のプリフライトで失敗する。
