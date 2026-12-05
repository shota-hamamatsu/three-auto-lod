---
# A doc page (not `layout: home`) so that the sidebar is shown on the home page too; the
# hero and features are rendered with the default theme's home components below.
layout: doc
aside: false
prev: false
next: false
lastUpdated: false
title: ホーム

hero:
  name: three-auto-lod
  text: three.js の LoD を自動で
  tagline: 読み込んだ任意の Object3D から、簡略化レベルと HLOD を Web Worker で生成し、画面上の誤差で切り替えてディザでクロスフェードします。
  actions:
    - theme: brand
      text: はじめに
      link: /ja/guide/getting-started
    - theme: alt
      text: ロジック解説
      link: /ja/logic/overview
    - theme: alt
      text: Examples
      link: /ja/examples

features:
  - title: メッシュ単位の LoD
    details: buildLodAsync でメッシュを AutoLod（THREE.LOD のサブクラス）に置き換えます。切り替え距離は「画面上で何 px ずれるか」から計算します。InstancedMesh / BatchedMesh はインスタンスごとにレベルを選びます。
    link: /ja/guide/mesh-lod
  - title: HLOD
    details: 小さなメッシュが大量にある街並みなどでは、遠くの領域を結合・簡略化した proxy 1 つで描き、draw call も減らします。単純なマテリアルは頂点カラーに焼き込み、テクスチャはアトラスにまとめます。
    link: /ja/guide/hlod
  - title: ディザによるクロスフェード
    details: レベルの切り替えをスクリーンドア（ディザ）で相補的に混ぜます。不透明のままでソート不要、影も一緒にフェードします。シェーダは事前コンパイルできます。
    link: /ja/guide/cross-fade
  - title: メインスレッドを止めない
    details: meshoptimizer による簡略化、属性の準備、HLOD の結合は Worker プールで行います。大きなジオメトリはレベルごとに複数の Worker に分けます。
    link: /ja/logic/simplification
  - title: ビルド結果の保存と再利用
    details: exportLod / exportHlod で生成したレベルと proxy を meshoptimizer で圧縮して保存し、次回は importLod / importHlod で簡略化せずに復元します。ビルドは AbortSignal で中断できます。
    link: /ja/guide/saving
  - title: WebGL と WebGPU
    details: WebGLRenderer と WebGPURenderer に対応します。enableWebGPU() でクロスフェードと HLOD のテクスチャアトラスを TSL ノードにします。three r170 以降。
    link: /ja/guide/webgpu
---

<script setup>
import { VPHomeFeatures, VPHomeHero } from 'vitepress/theme';
</script>

<div class="vp-raw home-top">
  <VPHomeHero />
  <VPHomeFeatures />
</div>

## インストール

```sh
npm install three-auto-lod three
```

```ts
import { buildLodAsync, updateLodThresholds } from 'three-auto-lod';

const { root } = await buildLodAsync(gltf.scene);
scene.add(root);
updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2);
```

詳しくは [はじめに](/ja/guide/getting-started) を、仕組みは [ロジック解説](/ja/logic/overview) を参照してください。
