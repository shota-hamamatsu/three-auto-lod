---
paths:
  - 'src/render/**'
  - 'src/webgpu.ts'
  - 'test/render/**'
  - 'test/webgpu.test.ts'
---

# クロスフェードの実装メモ

仕組みは `docs/logic/cross-fade.md`。ここには three.js の内部挙動に起因する守ること（と理由 1 行）だけを書く。
**経緯・確認結果・計測値は `.claude/notes/cross-fade.md`**（挙動を変える前に該当節を読む）。
変更したら必ずブラウザで、プログラム数とフェード中の画素を確認する（方法と手動検証の落とし穴は skill `/measure`）。

## FadeController / FadeMaterials

- 状態が変わりうるものだけを辿る（不透明度 1 で落ち着いた選択中のものは `settled` で飛ばす）。
  `idle(time)` は選択せず時計だけ進める（`Hlod.update` が選択を省いたフレーム用）。
- 「落ち着いた後にもう一度 update する」ケースをテストに含める（表示し終えたメッシュが消える回帰があった）。
- `FadeMaterialCache`: クローンは全メッシュで共有し、元マテリアルが `dispose` されたら破棄。元マテリアルは弱参照
  （`WeakMap` + `dispose` / `setNodeFade` で辿る `WeakRef` の集合）。`Map` に戻さない（手放したモデルが解放されない）。
- 元マテリアルのクローンは `createLiveClone`（`Object.create(source)`。プロパティを元から読むので後からの変更も反映）。
  `id`（three のカウンタ。WebGLRenderer は id でマテリアルの切り替えを判定）・`uuid`・`_listeners`・`version`（元に追従）は
  自前で持つ。`ShaderMaterial` は `uniforms` を浅いコピーにする（フェードの uniform を元に足さない）。
  影用（ライブラリが作る depth / distance）は `clone()` のまま（`pinNull` / `copyShadowState` が自前のプロパティを書く）。
- `FadeController.update` の `instant` を true にしたものはフェードせずに切り替える（Hlod のカリングの出入り）。

## three.js の挙動による制約

- 組み込みマテリアルの uniform は **マテリアルが切り替わったときにしか送られない** → 値ごとにクローンを分ける。
- `setProgram` は map / side の変化ではプログラムを作り直さない（最初の使用で決まる）。
- outputColorSpace / toneMapping のプログラム変種は、レンダーターゲットが bind されているかで変わる。

## InstancedLod

- クローンは元マテリアルごとに 1 つ（`fadeMaterialCache.clone(material, 'instanced')`、キーは `|hlod-fade-instanced`）。
  影は `shadowClone(kind, material, 'instanced')`。差し替えは `FadeMaterials` と同じ `fadeClonesOf`。
- 差し替えるのはフェード中のインスタンスがあるレベルだけ。レベルのマテリアルは `levels[i].material`
  （`object.material` は差し替わるので、利用者・examples はこちらを変える）。
- `precompileFade` は `lodFade` 属性を持つ `InstancedMesh` に、1 インスタンスの一時 `InstancedMesh` でコンパイルする。

## WebGPU（src/webgpu.ts, サブパス three-auto-lod/webgpu）

- main エントリは `three/tsl` / `three/webgpu` を import しない（WebGL 利用者のバンドルに入れない。r170/171 では core を共有しない）。
- **同じキャッシュキーのマテリアルはノードのビルド結果を共有する** → 不透明度はクローンのプロパティ `lodFade` を
  `materialReference` で読む（定数にしない）。instanced は `attribute('lodFade')`。
- シャドウパスは影用マテリアル（`scene.overrideMaterial`）にマスクを写して描くので、`fadeReference` は `updateReference` を
  差し替え、`state.material` に `lodFade` がなければ `fadeSourceOf` で `state.object.material` から読む。
  `fadeSourceOf` / `FADE_PROPERTY` は `src/render/webgpuFadeSource.ts`（`three-auto-lod/webgpu` の公開 export にしないため）。
- シャドウパスは影用のカメラで `isLOD` の `update(camera)` を呼ぶ → `inShadowPass`（`src/lod/shadowPass.ts`、
  `isShadowPassMaterial`（r174+）/ `isShadowNodeMaterial`（r170〜173））で無視する。
- `customDepthMaterial` は WebGPU では使われない。クリップは r171+ では `ClippingGroup` だけ（r170 はマテリアルの面）で、
  フェードの影響を受けない。
- `enableWebGPU` は `cache.setNodeFade(applier)`（と `setAtlasNodeApplier`）。元の maskNode は WeakMap に覚えて `and` する（2 回呼んでも重ならない）。
  シャドウ用クローンには付けない。`NodeFadeApplier` は `(clone, spec, source)`（HLOD のアトラスを付け直すため）。
- three のノードのキャッシュキーはマテリアル自身のプロパティ（`Object.keys`）だけを見る。クローンは元を継承するので、
  `customProgramCacheKey` に `materialStateKey(source)` を足す（ないと map の有無が違うクローンがシェーダを共有し、r170 で落ちる）。
- r184 以前の WebGPU は 4 の倍数でない頂点ストライドを描けない → `enableWebGPU` が `setPositionPacking(false)` にする。
  r187 以前は half float のビット（Uint16Array）を 32 bit 整数に広げて壊す → `setHalfFloatBits(false)` で Float32 にする。
- `precompileFade` は `renderer.isWebGPURenderer` なら影のステージングをしない。
- `src/webgpu.ts` は HLOD のアトラスの TSL（`setAtlasNodeApplier`）も持つ。注意は `hlod.md` の「テクスチャアトラス」。

## 影

- フェード中は `customDepthMaterial` / `customDistanceMaterial` にディザ入りのもの（`fadeMaterialCache.shadowClone(...)`）を付け、
  終わったら元の値に戻す。メッシュが自前の custom を持つならそのクローンをディザする。
- three の `getDepthMaterial` と同じ分け方で、専用セット（`shadowVariantOf`、元マテリアルごと）と共有セット（`null`）。
  共有セットは map / alphaMap を常に null に固定する（`pinNull`。map の有無でプログラムが決まってしまうため）。
- マテリアル配列のメッシュは先頭のマテリアルでセットを選ぶ。
- three は利用者の custom 影マテリアルにも side / alphaTest などを写す → `precompileFade` はそのクローンにも
  `copyShadowState`（先頭のマテリアルから。利用者の custom 自体には写さない）。
- VSM: three は side を反転せず、receiveShadow のメッシュも描き、点光源の影は描かない。`copyShadowState(target, material, vsm)`
  と `precompileFade`（`renderer.shadowMap.type` を見る）はこれに合わせる。

## 事前コンパイル（precompileFade.ts）

- (元マテリアル, 頂点レイアウト `layoutKey`) ごとに、全クローンと元マテリアル（`base`）を付けた一時メッシュを
  `renderer.compileAsync(一時メッシュ, camera, scene)`（無ければ `compile`）でコンパイルする。scene 自体には触れない。
  フェード中のメッシュは `fadeMaterialCache.sourceOf` で元マテリアルとして数える。
- 一時メッシュは `visible = true`・`frustumCulled = false` にする（WebGPU の `compileAsync` は非表示・視野外を飛ばす）。
- 影: シャドウパスと同じ条件（1x1 のレンダーターゲットを bind、ライトは使い霧・環境は一時的に外す）。一時メッシュには
  `copyShadowState` で three と同じ状態を写す。
- フェードしていない影の素の depth / distance も `plainShadowMaterial` でコンパイルする。キーは (kind, side, alpha test,
  map / alphaMap / displacementMap の有無, displacementScale, clipShadows の面数, clipIntersection)、`plainShadowCache` で
  使い回し、コンパイル後にテクスチャと clippingPlanes を外す（ユーザーのテクスチャを握らない）。
- **three の `_depthMaterial` は r170〜r181 が `RGBADepthPacking`、r182 以降が既定**。`createShadowMaterial(kind)` が
  `REVISION` で合わせ、ディザ用の影クローンもこれで作る。
