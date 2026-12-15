# はじめに

three-auto-lod は、three.js で読み込んだ任意の 3D オブジェクト（glTF / OBJ / FBX / STL など）に
LoD（Level of Detail）を自動生成して表示するライブラリです。

- 入力は形式ではなく **three.js の `Object3D` / `BufferGeometry`**。ローダーは three.js 標準のものを使います。
- 簡略化には [meshoptimizer](https://github.com/zeux/meshoptimizer) を使い、ブラウザでは Web Worker で実行します。
- 描画は `WebGLRenderer` と `WebGPURenderer` に対応します（WebGPU の注意は [WebGPU](./webgpu)）。

::: warning 0.x
API はマイナーバージョンで変わることがあります。以前のバージョンからの更新は [移行ガイド](./migration) を参照してください。
:::

## インストール

```sh
npm install three-auto-lod three
```

`three`（r170 以降）は peerDependency です。パッケージは ESM のみです。

## どちらを使うか

| シーン                                                               | 使うもの                                      |
| -------------------------------------------------------------------- | --------------------------------------------- |
| 少数の重いメッシュ（スキャンデータ、CAD の部品、キャラ以外のモデル） | [メッシュ LoD](./mesh-lod)（`buildLodAsync`） |
| 小さなメッシュが大量（街並み、プラント、家具の多い室内）             | [HLOD](./hlod)（`buildHlod`）                 |

メッシュ LoD は三角形数を減らしますが draw call は減りません。HLOD は遠くの領域をまとめて 1 つの
メッシュにするので、draw call も減ります。

![メッシュ LoD はメッシュごとに粗くし、HLOD は遠くの領域をまとめる](/images/lod-vs-hlod.svg)

_HLOD は遠くの多数のメッシュを 1 つの proxy にまとめる_

## 最小の例

```ts
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { buildLodAsync, precompileFade, updateLodThresholds } from 'three-auto-lod';

const renderer = new THREE.WebGLRenderer({ antialias: true });
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 1000);

const gltf = await new GLTFLoader().loadAsync('model.glb');
const { root, stats } = await buildLodAsync(gltf.scene);
scene.add(root);

// 画面上の誤差 2px 以下になる距離でレベルを切り替える
updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2);

// （任意）フェード用シェーダを事前にコンパイル
await precompileFade(renderer, scene, camera);

renderer.setAnimationLoop(() => renderer.render(scene, camera));
```

## 次に読むもの

- [メッシュ LoD](./mesh-lod) / [HLOD](./hlod) の詳しい使い方とオプション（`InstancedMesh` / `BatchedMesh` も）
- [クロスフェード](./cross-fade): 切り替えの見た目、影、事前コンパイル
- [保存と中断](./saving): ビルド結果を保存し、次回は簡略化せずに読み込む
- [WebGPU](./webgpu): `WebGPURenderer` で使う（`enableWebGPU()`）
- [バンドラと Worker](./bundlers): Vite / webpack 以外の環境
- [Examples](/ja/examples): ブラウザで動くデモ
- [API リファレンス](/ja/api) / [ロジック解説](/ja/logic/overview): 公開 API と内部で何をしているか
