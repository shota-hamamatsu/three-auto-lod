---
paths:
  - 'package.json'
  - 'src/index.ts'
  - 'CHANGELOG.md'
  - 'README.md'
  - 'tsconfig.build.json'
  - '.github/workflows/**'
---

# パッケージ・公開 API・CI

リリースの手順は skill `/release`、パッケージとしての確認は skill `/verify-package`。

- `src/index.ts` の export だけが公開 API で、高水準の API に絞っている。簡略化の core、結合・焼き込み、フェードの内部は
  内部扱い（テストはモジュールから直接 import する）。サブパスのエントリ（`src/webgpu.ts`）の export もすべて公開 API に
  なるので、テスト用の内部関数は別モジュールに置く。
- 命名の約束（0.3 で揃えた）: `Build<Thing>Options` / `Build<Thing>Result` / `Build<Thing>Stats`、
  `Export<Thing>Options` / `Import<Thing>Options`。stats の段ごとの値はオブジェクトの配列（`levels[i].triangles`、
  `depths[d].drawCalls.baked`）、スキップは `skipped: Record<SkipReason, number>`（`src/utils/skipReason.ts`）。
  ビルダーのオプションは効くものだけを `Pick` / `Omit` で受け付ける。
- パッケージには `dist`・`src`（ソースマップの参照先）・`CHANGELOG.md` を含める（CHANGELOG は npm が自動で含めないので `files` に明記）。
- サブパス `three-auto-lod/webgpu` は `three/tsl` を import する。`dist/webgpu.js` は `dist/render/crossFade.js` を import し、
  main と同じ `fadeMaterialCache` を共有する。`three-auto-lod/worker` は Worker のエントリ。
- **公開 API・Worker の読み込み・exports / files を変えたら `/verify-package` をやり直す**（examples では見つからない）。
- peerDependency は `three >=0.170.0`。下限を動かすときは実際にその版で確認する。
- three r170 との差（CI の `three` ジョブで見つかったもの）: `Object3D.dispose` がない（`dispatchEvent({ type: 'dispose' })`
  にする）、`BatchedMesh.copy` が色を落とす（`cloneRoot` で補う）、削除済みインスタンスで `getGeometryIdAt` が throw しない、
  TSL の `varying().setInterpolation` がない、`three/tsl` が Node で読めない（r170 / r171。`test/webgpu.test.ts` を除外）。
- CI は `.github/workflows/ci.yml`（check / build / build:examples / docs:build / pack --dry-run）。ジョブ `three` は
  `0.170.0` と `latest` を `--no-save` で入れて test と build（型は固定の @types/three）。Ruleset の必須チェックには入れていない。
- **CI のジョブ名 `check` を変えたら Ruleset の必須チェックも変える**（変えないと PR がマージできなくなる）。
