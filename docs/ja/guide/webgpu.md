# WebGPU

`WebGPURenderer`（`three/webgpu`）でも使えます。ビルド（`buildLodAsync` など）はレンダラに依存しないので同じです。

| 機能                          | WebGPU での状態                                                                  |
| ----------------------------- | -------------------------------------------------------------------------------- |
| `AutoLod` の切り替え          | そのまま動く（レンダラが `update(camera)` を呼ぶ）                               |
| クリッピング面                | `ClippingGroup` を使う（下記）                                                   |
| `InstancedLod` / `BatchedLod` | そのまま動く                                                                     |
| クロスフェード（影を含む）    | `enableWebGPU()` を呼ぶと動く。呼ばないなら `fadeDuration = 0`                   |
| `precompileFade`              | フェード用マテリアルはコンパイルする。影用（シャドウパス）のマテリアルは扱わない |
| `Hlod`                        | 動く。アトラス版の proxy には `enableWebGPU()` が必要（下記）                    |

## フェードなしで使う

```ts
import { WebGPURenderer } from 'three/webgpu';
import { buildLodAsync, updateLodThresholds } from 'three-auto-lod';

const renderer = new WebGPURenderer({ antialias: true });
await renderer.init();

const { root, lods, instancedLods } = await buildLodAsync(gltf.scene, { pool });
for (const lod of [...lods, ...instancedLods]) lod.fadeDuration = 0; // 即時に切り替え
scene.add(root);
updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2);
```

フェード用のクローンは WebGL 用に `onBeforeCompile` でディザを注入しているので、`enableWebGPU()` を
呼ばずにフェードさせると、WebGPU では新旧のレベルが両方とも全面に描かれます。

## クロスフェードとアトラス版 proxy を有効にする

```ts
import { enableWebGPU } from 'three-auto-lod/webgpu';

enableWebGPU(); // ビルド（または読み込み）と描画を始める前に 1 回
```

`enableWebGPU()` はクロスフェード（下記）と、HLOD のアトラス版 proxy のテクスチャアトラス（[HLOD](/ja/guide/hlod)）を
有効にします。アトラスのマテリアルは WebGL では `onBeforeCompile` でタイルを読みますが、WebGPU では同じ読み方を
TSL の `colorNode` として付けます（フェード用クローンにも付けます）。呼んだ後に作られるアトラスのマテリアルが対象なので、
`buildHlod` / `importHlod` より前に呼んでください。呼ばないと、WebGPU のアトラス版 proxy はテクスチャの平均色だけで
描かれます（焼き込み版と同じ見た目）。

- フェード用クローンに、WebGL と同じディザ（interleaved gradient noise）を TSL の `maskNode` として付けます。
  WebGPU のシャドウパスも `maskNode` を使うので、影も一緒にフェードします。シャドウパスはレンダラ自身の影用
  マテリアルで描くので、そこではマスクはメッシュのマテリアル（フェード用クローン）から不透明度を読みます。
- 組み込みマテリアル（レンダラがノードマテリアルに変換する）でもノードマテリアルでも動きます。
  元のマテリアルに `maskNode` があれば、両方を満たす画素だけを描きます。元のマテリアルは変更しません。
- 1 つの元マテリアルのクローンは 1 つのシェーダを共有し、不透明度はマテリアルごとの uniform
  （`materialReference`）で渡します。`InstancedLod` はインスタンスごとの属性を読みます。
- `three-auto-lod/webgpu` は `three/tsl` を import します。WebGL だけで使う場合はこのサブパスを import しないので、
  ノードシステムはバンドルに入りません。
- `maskNode` を持つ版の three.js が必要です（r177 以降。r187 と r188 で確認）。

`precompileFade(renderer, scene, camera)` も `WebGPURenderer` を受け取れます（`compileAsync` を使います）。フェード用クローンを
1 つずつ準備するため WebGL より時間がかかりますが（生成した 40x40 の街の 840 個で約 8 秒）、短いタスクに分かれて進みます。
`await` せずに始めて、その間もシーンを表示してください。終わる前にフェードが始まっても動作し、最初のフレームが遅くなるだけです。

```ts
void precompileFade(renderer, scene, camera); // 裏で進める
```

## シャドウパスとレベルの選択

`WebGPURenderer` はライトごとに影用のカメラでシーンをもう一度たどり、メインのパスと同じく LoD の
`update(camera)` を呼びます。`AutoLod`・`InstancedLod`・`BatchedLod` はこの呼び出しを無視する
（シャドウパスは `scene.overrideMaterial` で判定）ので、レベルは視点に対して選ばれ、影もメッシュと同じレベルで
描かれます。`THREE.LOD` 自体はこの対応をしていません。

## クリッピング面

r171 以降の `WebGPURenderer` は、シーングラフ上の `ClippingGroup`（`three/webgpu`）でだけクリップします。
`material.clippingPlanes` と `renderer.clippingPlanes` は使われません（r170 は WebGL と同じくこれらを使います）。

- LoD のオブジェクト（または `buildLod` の入力。`buildLod` はメッシュをその場で置き換えます）を `ClippingGroup` に
  入れてください。フェード中のレベルも同じようにクリップされ、面を動かすとすぐに反映されます。
- `Hlod` は元メッシュと proxy を自分の直下に並べ直すので、HLOD の入力の **内側** にある `ClippingGroup` は
  効きません。`Hlod` 全体を `ClippingGroup` に入れてください。

## 確認したこと

glTF ビューア（`?renderer=webgpu`）で、`AutoLod`・`InstancedLod` のフェードの半分の時点で、変化した画素の
「前と一致 50% / 後と一致 50% / どちらでもない 0%」（WebGL と同じ）、`BatchedLod` の切り替えと描画を確認しました。

HLOD ビューア（`?renderer=webgpu`、生成した 40x40 の街）で:

- 元メッシュとの画素差（RGB 差 > 30）、WebGPU / WebGL: ルートノードのテクスチャ版 2.23% / 2.31%、
  アトラス版 2.91% / 3.00%、焼き込み版 8.25% / 8.35%。アトラスに TSL のシェーダを付ける前は、WebGPU の
  アトラス版は焼き込み版と同じ（7.86%）でした。
- `pixelError` を 2 → 16（264 メッシュがフェード、うち 173 がアトラス版）: 半分の時点で 50 / 50 / 0%（WebGL と同じ）。
  影を on にしてもエラーなし。

`ClippingGroup` に入れた `AutoLod`（2 レベル）で影を on にして: フェードの半分の時点で、残す側は両レベルの
ディザ（142 / 138 画素）、切り落とす側は何も描かれず、フェード中に面を反転するとすぐに切り口が移りました。
2 つ目のレベルを見えない大きさにすると、影の中の地面の明るさはフェードの 0 / 25 / 50 / 75 / 100% で
78 → 91 → 105 → 118 → 129（線形）でした。シャドウパスの修正前は、影あり・`autoUpdate` のままフェードすると
`NodeUniformsGroup` で例外が出ていました。
