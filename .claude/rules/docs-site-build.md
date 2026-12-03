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
