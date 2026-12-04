# WebGPU

`WebGPURenderer`（`three/webgpu`）でも使えます。ビルド（`buildLodAsync` など）はレンダラに依存しないので同じです。

| 機能                          | WebGPU での状態                                                                  |
| ----------------------------- | -------------------------------------------------------------------------------- |
| `AutoLod` の切り替え          | そのまま動く（レンダラが `update(camera)` を呼ぶ）                               |
| `InstancedLod` / `BatchedLod` | そのまま動く                                                                     |
| クロスフェード（影を含む）    | `enableWebGPUFade()` を呼ぶと動く。呼ばないなら `fadeDuration = 0`               |
| `precompileFade`              | フェード用マテリアルはコンパイルする。影用（シャドウパス）のマテリアルは扱わない |
| `Hlod`                        | 確認していない                                                                   |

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

フェード用のクローンは WebGL 用に `onBeforeCompile` でディザを注入しているので、`enableWebGPUFade()` を
呼ばずにフェードさせると、WebGPU では新旧のレベルが両方とも全面に描かれます。

## クロスフェードを有効にする

```ts
import { enableWebGPUFade } from 'three-auto-lod/webgpu';

enableWebGPUFade(); // 描画を始める前に 1 回
```

- フェード用クローンに、WebGL と同じディザ（interleaved gradient noise）を TSL の `maskNode` として付けます。
  WebGPU のシャドウパスも `maskNode` を使うので、影も一緒にフェードします。
- 組み込みマテリアル（レンダラがノードマテリアルに変換する）でもノードマテリアルでも動きます。
  元のマテリアルに `maskNode` があれば、両方を満たす画素だけを描きます。元のマテリアルは変更しません。
- 1 つの元マテリアルのクローンは 1 つのシェーダを共有し、不透明度はマテリアルごとの uniform
  （`materialReference`）で渡します。`InstancedLod` はインスタンスごとの属性を読みます。
- `three-auto-lod/webgpu` は `three/tsl` を import します。WebGL だけで使う場合はこのサブパスを import しないので、
  ノードシステムはバンドルに入りません。
- `maskNode` を持つ版の three.js が必要です（r187 で確認）。

`precompileFade(renderer, scene, camera)` も `WebGPURenderer` を受け取れます（`compileAsync` を使います）。

## 確認したこと

glTF ビューア（`?renderer=webgpu`）で、`AutoLod`・`InstancedLod` のフェードの半分の時点で、変化した画素の
「前と一致 50% / 後と一致 50% / どちらでもない 0%」（WebGL と同じ）、`BatchedLod` の切り替えと描画を確認しました。
