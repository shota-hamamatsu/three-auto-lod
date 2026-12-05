---
paths:
  - 'src/render/**'
  - 'src/lod/AutoLod.ts'
  - 'src/hlod/Hlod.ts'
  - 'test/render/**'
---

# クロスフェードの実装メモ

利用者向けの説明は `docs/guide/cross-fade.md` と `docs/logic/cross-fade.md`。ここには three.js の内部挙動に
起因する注意点と経緯を書く。変更するときは必ずブラウザで、プログラム数とフェード中の画素を確認する
（方法は `examples.md`）。

## 構成

- `FadeController`: オブジェクトごとの不透明度を管理し、`update(selected, time, all?)` で選択されたものを 1 へ、
  それ以外を 0 へ進める。部分的に見えるオブジェクトは、その部分木の全 `Mesh` を `FadeMaterials` で差し替える。
  途中で選択が戻ればその不透明度から逆向きに戻る。最初の `update` は即時。
  - 状態が変わりうるものだけを辿る: 不透明度 1 で落ち着いた選択中のものは `settled` に入れて飛ばし、
    「opacity を持つもの（settled 以外）・新たに選ばれたもの・`all` のうち未管理のもの」だけを処理する。
  - `idle(time)` は選択せずに時計だけ進める（`Hlod.update` が選択を省いたフレーム用）。
- ディザ: interleaved gradient noise。フェードイン（進捗 p）は noise < p、フェードアウト（残り p）は
  noise >= 1 - p を残すので、同じ進捗の 2 つは画素単位で相補的。
- `FadeMaterials`: フェード中のメッシュだけマテリアルをクローンに差し替え、終わったら戻す。
  クローンは `onBeforeCompile` を連結し、`customProgramCacheKey` に `|hlod-fade` を足す。
  **ユーザーのマテリアルは変更しない**。
- `FadeMaterialCache`（既定 `fadeMaterialCache`）: クローンを **全メッシュで共有**。不透明度を `FADE_STEPS`（16）段階に
  量子化し、元マテリアルごとに「段階 × 向き」= 30 個。フェードアウトは補数側から量子化する（`fadeLevel`）ので
  量子化後も相補的。元マテリアルが `dispose` されるとクローンも破棄。クローン作成後の元マテリアルの変更は
  反映されないので、変えたら `fadeMaterialCache.dispose()`（examples はマテリアル変更時にそうしている）。
  - 例外: `clippingPlanes` は配列ごと共有する（`createFadeClone`）。`Material.copy` は `Plane` を 1 つずつ clone
    するので、そのままだと断面表示などで動かした面がフェード中だけ古い位置になる。

## three.js の挙動による制約

- 組み込みマテリアルの uniform は **マテリアルが切り替わったときにしか送られない**（`uniformsNeedUpdate` は
  ShaderMaterial 専用）。共有マテリアルの uniform を描画ごとに書き換える方式は使えないので、値ごとにクローンを分ける。
- three.js はマテリアルごとに初回セットアップ（パラメータ計算・uniform の複製など）をする。最初は
  (メッシュ, マテリアル) ごとのクローンだったため、大きな切り替えの最初のフレームが重かった → 共有・量子化に変更。
- `setProgram` は map / side の変化ではプログラムを作り直さない（最初の使用で決まる）。
- outputColorSpace / toneMapping のプログラム変種は、レンダーターゲットが bind されているかで変わる。

## InstancedLod のフェード

- クローンは元マテリアルごとに 1 つ（`fadeMaterialCache.instanced`, `customProgramCacheKey` は `|hlod-fade-instanced`）。
  頂点シェーダに `attribute vec2 lodFade` → varying を注入し、フラグメントは uniform 版と同じディザ。
  影は `instancedShadow(kind, material)`（`allShadow(kind, variant, true)` の 1 個セット）。
- フェード中のインスタンスがあるレベルだけクローンに差し替える。レベルのマテリアルは `levels[i].material`
  （`object.material` は差し替わるので、利用者・examples はこちらを変える）。
- `precompileFade` は `lodFade` 属性を持つ `InstancedMesh` を見つけたら instanced クローンを、1 インスタンスの
  一時 `InstancedMesh` に付けてコンパイルする（プログラムは instancing / instanceColor の有無に依存し、数には依存しない）。
- 確認: glTF ビューアの InstancedMesh グリッドで 50 / 50 / 0%、プログラム数 9 → 9（影あり 13 → 13）。

## WebGPU（src/webgpu.ts, サブパス three-auto-lod/webgpu）

- WebGPURenderer は `onBeforeCompile` を無視し、組み込みマテリアルを `NodeLibrary.fromMaterial` でノードマテリアルに
  変換する（`for...in` で全プロパティをコピーするので、クローンに付けた `maskNode` も引き継がれる）。
- シャドウパス（`Renderer._getShadowNodes`）は `maskShadowNode || maskNode` を使うので、影もフェードする。
  `customDepthMaterial` は WebGPU では使われない（付けても無害）。
  - シャドウパスは共有の影用マテリアル（`scene.overrideMaterial`）にマスクを写して描くので、`materialReference` は
    影用マテリアルを参照し `lodFade` が undefined になって `NodeUniformsGroup.updateVector2` で落ちた
    （影あり・`autoUpdate` のままフェードすると再現）。`fadeReference` は `updateReference` を差し替え、
    `state.material` に `lodFade` がなければ `state.object.material`（フェード用クローン。配列なら `lodFade` を
    持つもの。同じメッシュのクローンは同じ値）から読む（`fadeSourceOf`）。`fadeSourceOf` と `FADE_PROPERTY` は
    `src/render/webgpuFadeSource.ts`（`three-auto-lod/webgpu` の公開 export にしないため `src/webgpu.ts` の外に置く）。
  - 確認方法: 手動で `render` を呼ぶだけではシャドウマップが更新されない（`nodeFrame.frameId` は
    アニメーションループでしか進まない）。各フレームの前に `renderer._nodes.nodeFrame.update()` を呼ぶ。
    片方のレベルを見えない大きさにして影の中の地面の明るさを測ると、フェードに対して線形（78→129）。
- WebGPU のシャドウパスはシーンを影用のカメラでもう一度 project し、`isLOD` のオブジェクトの `update(camera)` を
  呼ぶ（WebGL は呼ばない）。`AutoLod` / `InstancedLod` / `BatchedLod` は `inShadowPass`（`src/lod/shadowPass.ts`、
  ルートの `overrideMaterial` の `isShadowPassMaterial`（r174+）/ `isShadowNodeMaterial`（r170〜173））で無視する。
- クリップ: r171 以降の WebGPU は `ClippingGroup` だけを使い、`material.clippingPlanes` は無視する
  （r170 はマテリアルの面を使う）。クリップの文脈はシーングラフで決まるので、マテリアルの差し替え（フェード）の
  影響を受けない。
- **同じキャッシュキーのマテリアルはノードのビルド結果を共有する**。不透明度をクローンごとの定数にすると全クローンが
  最初にビルドされたクローンの値になる（フェード中の画素の 93% が「どちらでもない」になった）。そのため不透明度は
  クローンのプロパティ `lodFade`（Vector2）を `materialReference` で読む。instanced は `attribute('lodFade')`。
- `enableWebGPUFade` は `cache.setNodeFade(applier)` で、既存・今後のクローンに maskNode を付ける
  （元の maskNode は WeakMap に覚えて `and` する。2 回呼んでも重ならない）。シャドウ用クローンには付けない。
- main エントリは `three/tsl` / `three/webgpu` を import しない（WebGL 利用者のバンドルにノードシステムを入れない、
  r170/171 では three.webgpu.js が core を共有しない）。
- `precompileFade` は `renderer.isWebGPURenderer` なら影のステージングをしない（WebGL の 1x1 RT 方式は合わない）。
- 確認: `?renderer=webgpu`（ブラウザペインの Chromium で WebGPU バックエンド）で AutoLod / InstancedLod とも 50 / 50 / 0%。
  WebGPU の読み戻しは、render 直後に同じタスク内で canvas を 2D canvas に drawImage して getImageData。
  影だけの画素比較（layers で本体を隠す）は差が出ず判定できなかった。
  HLOD も HLOD ビューアの `?renderer=webgpu` で 50 / 50 / 0%（アトラス版 173 個を含む）。
- `NodeFadeApplier` は `(clone, spec, source)`。HLOD のアトラスのクローンに TSL のシェーダを付け直すため。
- 時刻を与えて手動でフェードを検証するとき、切り替える `update` を前回と **同じ時刻** で呼ぶと dt = 0 で
  新しいものが不透明度 0 のまま消える（フェードしない）。切り替えは少し進めた時刻（+0.001 秒など）で呼ぶ。

## 影

- フェード中のメッシュには `customDepthMaterial` / `customDistanceMaterial` としてディザ入りの
  `MeshDepthMaterial` / `MeshDistanceMaterial`（`fadeMaterialCache.shadow(kind, material, ...)`）を付け、
  終わったら元の値（通常 undefined）に戻す。メッシュが自前の custom depth/distance を持つ場合はそのクローンをディザする。
- `WebGLShadowMap.getDepthMaterial` は描画ごとに、メッシュのマテリアルの side / map / alphaMap / alphaTest /
  displacement / clipping を depth マテリアルへコピーし、alpha test 等が必要なマテリアル（`shadowVariantOf`）には
  専用の depth マテリアルを使う。同じ分け方で、専用セット（元マテリアルごと）と共有セット（`null`）を持つ。
- 共有セットは map の有無でプログラムが決まってしまうが、共有セットでは map / alphaMap は効果がない
  （alpha test なし）ので、プロパティを常に null に固定している（`pinNull`）。
- マテリアル配列のメッシュは先頭のマテリアルでセットを選ぶ（three もグループごとに状態をコピーするだけ）。
- **VSM**: three は side を反転せず（`shadowSide` がなければマテリアルの side のまま）、receiveShadow の
  メッシュもシャドウマップに描き、点光源の影は描かない。`copyShadowState(target, material, vsm)` と
  `precompileFade`（`renderer.shadowMap.type` を見る）はこれに合わせている。
  VSM はディザした深度がぼかしで平均されるので、影は濃さが連続的に変わる（2 値の深度なら Chebyshev の上界は
  ちょうど 1 - w）。遮蔽物の奥がシャドウマップに何もないと、フェード中の影がほぼ消える。

## 事前コンパイル（precompileFade.ts）

- (元マテリアル, 頂点レイアウト) ごとに 1 つ、全クローンを付けた一時メッシュ（ジオメトリ共有）を作り、
  `renderer.compileAsync(一時メッシュ, camera, scene)`（無ければ `compile`）でそれだけをコンパイルする
  （scene のライト・霧・環境を使う。scene 自体には触れない）。compileAsync はプログラム生成を同期的に行う。
  フェード中のメッシュは元マテリアルで数える（`fadeMaterialCache.sourceOf`）。
- 影: castShadow（VSM では receiveShadow も）のメッシュのディザ影マテリアル（平行光・スポットは depth、
  点光源は distance、VSM では distance なし）を、シャドウパスと同じ条件でコンパイルする:
  1x1 のレンダーターゲットを bind、scene のライトは使うが霧・環境は一時的に外す（シャドウパスは scene なしで描く）。
  一時メッシュには `copyShadowState` で three と同じ状態を写す。
- 一時メッシュには元マテリアル（`base`）も付ける。まだ描かれていないレベル・proxy（焼き込み・アトラス版）の
  プログラムが最初のフェードで 1 つ増えていた（結果の `baseMaterials`）。
- 影は、ディザ用クローンに加えて three がフェードしていない影に使う素の depth / distance も、
  `plainShadowMaterial` でコンパイルする。three の共有 `_depthMaterial` と variant の分け方に合わせ、
  (kind, side, alpha test, map / alphaMap / displacementMap の有無, displacementScale, clipShadows の面数,
  clipIntersection) をキーにモジュールのキャッシュ（`plainShadowCache`）で使い回し、コンパイル後にテクスチャと
  clippingPlanes を外す（ユーザーのテクスチャを握らない）。結果の `baseShadowMaterials`。
- **three の `_depthMaterial` は r170〜r181 が `RGBADepthPacking`、r182 以降が既定（Basic）**。
  `createShadowMaterial(kind)`（crossFade.ts）が `REVISION` で合わせ、ディザ用の影クローンもこれで作る。
  合わせないと r170 で depth プログラムが 1 つ漏れた（`npm pack three@0.x` で r181 / r182 の境を確認）。
- 頂点レイアウトの判定（`layoutKey`: 属性名・color の要素数・morph・メッシュ種別）は近似。

## 経緯（プログラムの漏れ）

- 影の一時メッシュを空の Scene でコンパイルしていた → ライトなしでシャドウ関連の define が違い 1 つ漏れた。
- 共有セットに map を写していた → uv ありのプログラムが 1 つ漏れた（`pinNull` で解決）。
- VSM で side を反転していた → depth プログラムが 1 つ漏れた（16→17、修正後 16→16）。
- 0.3 より前はクローンだけをコンパイルしていた → 描いていないレベル / proxy の元マテリアルと、フェードしていない
  影の素の depth が漏れた（確認用シーンで LoD 12→13、HLOD 16→17。修正後 13→13、17→17。r170 / r187 とも）。
  examples ではレベルがすでに描かれているので再現しない（確認は、最初に一部のレベルだけを描いたシーンで行う）。
- 一時メッシュを 1x1 のシザーで実際に描いてドライバ側の準備まで済ませる案は、メインスレッドで 70〜450 ms かかり
  最初のフレームはほとんど速くならなかったので採用しない。
- 実装中のバグ: 目標に達したメッシュの不透明度を「目標 > 現在なら増やす、そうでなければ減らす」で更新したため、
  表示し終えたメッシュが次の `update` で消えた（回帰テストあり）。「落ち着いた後にもう一度 update する」ケースを
  テストに含めること。

## 計測結果

`docs/logic/performance.md` のクロスフェードの節。影あり（PCF）の事前コンパイルは街で 510 + 影 60 マテリアル、
最初のフェードでプログラムは増えない（街 9 → 9、glTF ビューア 12 → 12）。
