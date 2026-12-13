# クロスフェード

`AutoLod`・`InstancedLod`・`Hlod` は、レベル（proxy）の切り替えを `fadeDuration` 秒（既定 0.25 秒）かけてクロスフェードします。
アルファブレンドではなく **ディザ（スクリーンドア）** で混ぜるので、マテリアルは不透明・深度書き込みのままで、
ソートも不要です。

```ts
lod.fadeDuration = 0.4; // AutoLod
hlod.fadeDuration = 0; // 0 で即時に切り替え
```

![HLOD のフェード途中の画面（深さで色分け）](/images/cross-fade-mid.jpg)

_pixelError を 2 → 16 に変えた直後のフェード途中。新旧の proxy が画素単位で混ざっている_

## ユーザーのマテリアルは変更しない

フェード中のメッシュだけ、マテリアルを「ディザを注入したクローン」に一時的に差し替え、終わったら元に戻します。
クローンは元マテリアルごとに作り、全メッシュで共有します（`fadeMaterialCache`）。

::: warning マテリアルを変更したら
クローンは最初にフェードしたときの元マテリアルから作られます。その後に元マテリアルの色・wireframe などを
変えた場合は、クローンを作り直させるために次を呼んでください。

```ts
import { fadeMaterialCache } from 'three-auto-lod';
fadeMaterialCache.dispose();
```

元マテリアルを `material.dispose()` した場合は、そのクローンは自動で破棄されます。

クリッピング面はクローンと共有します。`material.clippingPlanes` の `Plane` を動かす（断面表示など）だけなら
フェード中にも反映されます。配列自体を差し替えた場合だけ `fadeMaterialCache.dispose()` が必要です。
:::

## シェーダの事前コンパイル

フェード用のクローンは元マテリアルとは別のシェーダプログラムになるため、何もしないと **最初のフェードの
フレームでコンパイル** が起き、大きな切り替えでは数十 ms 止まることがあります。
`precompileFade` を呼ぶと、フェードしうる全マテリアルのクローンを事前にコンパイルします。

```ts
import { precompileFade } from 'three-auto-lod';

// ライト・霧・影の設定が終わった後に（これらでシェーダが変わるため）
const result = await precompileFade(renderer, scene, camera);
// { variants, materials, baseMaterials, shadowMaterials, baseShadowMaterials }
```

- 既定では `scene` 内の `AutoLod` / `Hlod`（`fadeObjects()` を持つオブジェクト）を探します。
  第 4 引数で対象を指定することもできます。
- 各レベル自身のマテリアルもコンパイルします（`baseMaterials`）。まだ描かれていないレベルも、最初のフェードで
  コンパイルが起きません。
- `renderer.compileAsync`（`KHR_parallel_shader_compile`）を使うので、メインスレッドはほとんど止まりません。
- ライトや影の設定、マテリアルを変えた後は、もう一度呼んでください。

## InstancedMesh

`InstancedLod` はインスタンスごとにフェードします。切り替え中のインスタンスは新旧 2 つのレベルの
`InstancedMesh` に入り、インスタンスごとの属性（`lodFade`）でディザの割合と向きを決めます。
不透明度は量子化せず、元マテリアルごとにクローンは 1 つです（`fadeMaterialCache.clone(material, 'instanced')`）。
フェード中のインスタンスがあるレベルだけ、そのクローンに差し替えます。`precompileFade` はこれもコンパイルします。

`BatchedLod`（`BatchedMesh`）はフェードせず、即時に切り替わります。

## WebGPU

`WebGPURenderer` では `onBeforeCompile` が使われないので、`three-auto-lod/webgpu` の `enableWebGPU()` を 1 回呼ぶと、ディザを TSL の `maskNode` として付けます（影も同じ maskNode でフェードします）。
呼ばない場合は `fadeDuration = 0` にしてください。詳しくは [WebGPU](./webgpu)。

## 影

影（シャドウマップ）もメッシュと一緒にフェードします。フェード中のメッシュには
`customDepthMaterial` / `customDistanceMaterial` としてディザ入りのマテリアルを付け、終わったら元に戻します。

| シャドウマップ    | 挙動                                             |
| ----------------- | ------------------------------------------------ |
| `BasicShadowMap`  | 影も画素単位で新旧が入れ替わる                   |
| `PCFShadowMap` 等 | 同上（フィルタでぼける分だけ境界がなじむ）       |
| `VSMShadowMap`    | ぼかしで平均されるため、影の濃さが連続的に変わる |

![フェード前・途中・後の影。途中では新旧の影の輪郭がディザで混ざる](/images/shadow-fade.png)

_メッシュ LoD の切り替えで、影だけを上から写したもの（左: レベル 0、中: フェードの途中、右: 簡略化したレベル）。途中では新旧の影の違う部分が画素単位で混ざる（`BasicShadowMap`。メッシュは画面から隠し、違いが分かるよう簡略化を強くしている）_

`renderer.shadowMap.enabled` で影を落とすライトがあれば、`precompileFade` は影用のマテリアルもコンパイルします。
フェードしていない影を three.js が描くときのマテリアルも含みます（`baseShadowMaterials`）。

::: tip VSM の注意
VSM では、影を落とすメッシュの背後（光から見て）にシャドウマップ上で何も描かれていないと、フェード中の影が
ほぼ消えます。影を受ける地面などが `receiveShadow` で描かれる普通のシーンでは起きません。
:::

## 時刻

`AutoLod` はレンダラから `update(camera)` が呼ばれるので、時刻は `fadeClock.now()`
（`performance.now() / 1000`）を使います。テストなどで時刻を制御したいときは差し替えます。

```ts
import { fadeClock } from 'three-auto-lod';
fadeClock.now = () => myTime;
```

`Hlod.update(camera, height, time)` は時刻を引数でも受け取れます。

仕組みは [クロスフェードと影](/ja/logic/cross-fade) を参照してください。
