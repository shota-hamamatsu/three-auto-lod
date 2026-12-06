---
paths:
  - 'src/**'
  - 'examples/**'
  - 'docs/**'
  - 'README.md'
---

# ドキュメントサイトの更新

仕様変更・機能追加・挙動の変わるバグ修正をしたときは、同じ作業の中でドキュメントサイト（`docs/`, VitePress,
GitHub Pages で公開）も更新する。コードだけ変えてドキュメントを後回しにしない。

## どこを更新するか

| 変更の種類                                    | 更新するページ                                                      |
| --------------------------------------------- | ------------------------------------------------------------------- |
| 公開 API の追加・変更・削除（`src/index.ts`） | `docs/api.md`、該当するガイド（`docs/guide/*.md`）、README.md       |
| オプション・既定値の変更                      | 該当するガイドのオプション表                                        |
| アルゴリズム・内部の仕組みの変更              | `docs/logic/*.md` の該当ページ                                      |
| 新しい計測結果                                | `docs/logic/performance.md`                                         |
| 制限事項が増えた・解消した                    | `docs/limitations.md`（と README の Limitations）                   |
| examples の GUI・表示項目の変更               | `docs/examples.md`                                                  |
| 新しいページを足した                          | `docs/.vitepress/config.mts` の両言語の `sidebar`（必要なら `nav`） |

- docs は利用者向けの説明、`.claude/rules/*.md` は開発者向けの短い実装メモ（守ること）、`.claude/skills/` は手順（計測・図・リリース）、
  `.claude/notes/*.md` は経緯と数値、CLAUDE.md は毎回読む入口。利用者に関係することは docs に書き、CLAUDE.md は増やさない。
- 新しい用語を導入したら `docs/glossary.md` と `docs/ja/glossary.md` に足す。
- ドキュメントは英語（`docs/`, サイトの既定）と日本語（`docs/ja/`）の 2 言語。**どちらか一方だけを更新しない**。
  ページは同じパスで対になる（`docs/guide/hlod.md` ↔ `docs/ja/guide/hlod.md`）。ページを足したら両方に作り、
  `config.mts` の `jaSidebar()` と `enSidebar()` の両方に足す。日本語ページ内のリンクは `/ja/...`（相対リンクはそのまま）。
  README.md は英語。
- 内部の関数名（非公開 API）はロジック解説で説明に使ってよいが、ガイドでは公開 API だけを使う。

## 確認

- `npm run docs:build` が通ること（リンク切れはビルドエラーになる）。
- 見た目を変えた・ページを足したときは、`npm run docs:preview` で表示を確認する（日本語ページも）。
