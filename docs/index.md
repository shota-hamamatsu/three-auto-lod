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
      link: /guide/getting-started
    - theme: alt
      text: ロジック解説
      link: /logic/overview
    - theme: alt
      text: Examples
      link: /examples

features:
  - title: メッシュ単位の LoD
    details: buildLodAsync でメッシュを AutoLod（THREE.LOD のサブクラス）に置き換えます。切り替え距離は「画面上で何 px ずれるか」から計算します。
    link: /guide/mesh-lod
  - title: HLOD
    details: 小さなメッシュが大量にある街並みなどでは、遠くの領域を結合・簡略化した proxy 1 つで描き、draw call も減らします。単純なマテリアルは頂点カラーに焼き込みます。
    link: /guide/hlod
  - title: ディザによるクロスフェード
    details: レベルの切り替えをスクリーンドア（ディザ）で相補的に混ぜます。不透明のままでソート不要、影も一緒にフェードします。シェーダは事前コンパイルできます。
    link: /guide/cross-fade
  - title: メインスレッドを止めない
    details: meshoptimizer による簡略化と属性の準備は Worker プールで行います。大きなジオメトリはレベルごとに複数の Worker に分けます。
    link: /logic/simplification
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

詳しくは [はじめに](/guide/getting-started) を、仕組みは [ロジック解説](/logic/overview) を参照してください。

<style>
/* The home components are laid out for a full-width page; fit them into the doc column. */
.home-top .VPHero {
  padding: 8px 0 32px !important;
  margin-top: 0 !important;
}
.home-top .VPHero .container,
.home-top .VPFeatures .container {
  max-width: none;
}
.home-top .VPFeatures {
  padding: 0 0 16px !important;
}
.home-top .VPHero .main {
  max-width: none;
}
</style>
