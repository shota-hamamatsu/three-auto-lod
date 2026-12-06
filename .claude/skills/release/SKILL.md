---
name: release
description: three-auto-lod の新しいバージョンを npm に公開し、タグと GitHub Release を作る手順。利用者がリリースを指示したときだけ使う。
disable-model-invocation: true
---

# リリース手順

npm への公開・タグの push・Release の作成は外部に出る操作なので、各段階で利用者の了承を得てから行う。

1. パッケージとしての確認（`/verify-package`）が、今回の変更に対して済んでいるか確かめる。
2. `CHANGELOG.md` に節を足し、`package.json` の `version` を上げる。PR でマージする（`main` は保護されている。下）。
3. `npm publish`（`prepublishOnly` で check + build が走る）。
4. publish したコミットに注釈付きタグを付けて push する。
   - タグのコミットは npm の `gitHead`（`npm view three-auto-lod@X.Y.Z gitHead`）と一致させる。
   - `git tag -a vX.Y.Z -m vX.Y.Z <commit>` → `git push origin vX.Y.Z`
5. GitHub Release を作る: `gh release create vX.Y.Z --verify-tag --title vX.Y.Z --latest --notes-file <notes>`
   - 本文は CHANGELOG の該当節。相対リンク（`docs/...`）は Release では切れるので、
     `https://shota-hamamatsu.github.io/three-auto-lod/...` の URL に置き換える。
   - 0.3.0 ではタグと Release を作り忘れ、Releases の Latest が 0.2.0 のままになっていた。忘れない。
6. CLAUDE.md の「公開済み」のバージョンを更新する。

## main の保護（GitHub の Ruleset「Protect main」, Settings → Rules → Rulesets）

- PR 経由のマージのみ。CI の `check` ジョブの成功が必須。force push・ブランチ削除は禁止。
- 必要な承認数は 0（自分の PR は自分で承認できないため）。書き込み権限はオーナーだけ。
- リポジトリ管理者ロールは常にバイパス可（オーナーは直接 push や CI 失敗時のマージもできる）。Admin を増やすとその人も例外になる。
