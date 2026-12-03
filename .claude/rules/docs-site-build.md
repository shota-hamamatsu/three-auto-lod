---
paths:
  - 'docs/**'
  - 'scripts/build-docs.js'
  - '.github/workflows/docs.yml'
---

# ドキュメントサイトの構成とビルド

更新のルールは `docs-site.md`。ここはサイト自体を触るときの情報。

- VitePress（`docs/.vitepress/config.mts` にナビ・サイドバー）。ページを足したらサイドバーにも足す。
- `.github/workflows/docs.yml` が main への push でビルドして GitHub Pages に公開する
  （リポジトリの Settings → Pages → Source を "GitHub Actions" にしておく）。base は `/<リポジトリ名>/`。
- `scripts/build-docs.js` が VitePress のビルドの後に examples を `<dist>/examples/` へ Vite でビルドする
  （`--base <base>examples/`）。`docs/examples.md` は `withBase` でそこへリンク・iframe 埋め込みする。
  `docs:dev` では examples は表示されない（`docs:build` + `docs:preview` で確認。`.claude/launch.json` の `docs-preview`）。
- `docs:preview` のサーバは起動時のファイル一覧を持つので、`docs:build` し直したらサーバも再起動する
  （しないと新しいハッシュのアセットが 404 になる）。
- ホームは `layout: home` ではなく `layout: doc` に既定テーマの `VPHomeHero` / `VPHomeFeatures` を置いている
  （home レイアウトはサイドバーを出さないため）。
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
- `dither.svg` はシェーダと同じノイズ式から `node scripts/make-dither-figure.js` で生成する。手で編集しない。
- スクリーンショットは examples を 800×480 のビューポートで開き、lil-gui・HUD・stats を隠して撮る（JPEG）。
  バックグラウンドのタブは描画が間引かれるので、決まったフレームが要るときは
  `renderer.setAnimationLoop(null)` にして `hlod.update` を明示的な時刻で呼んでから描く。
  レベルの色分けはビューアの「色分け」表示を使う。
