---
# A doc page (not `layout: home`) so that the sidebar is shown on the home page too; the
# hero and features are rendered with the default theme's home components below.
layout: doc
aside: false
prev: false
next: false
lastUpdated: false
title: Home

hero:
  name: three-auto-lod
  text: Automatic LoD for three.js
  tagline: Generates simplified levels and HLOD from any loaded Object3D in Web Workers, switches them by screen-space error and cross-fades them with dithering.
  actions:
    - theme: brand
      text: Getting started
      link: /guide/getting-started
    - theme: alt
      text: How it works
      link: /logic/overview
    - theme: alt
      text: Examples
      link: /examples

features:
  - title: Per-mesh LoD
    details: buildLodAsync replaces meshes with AutoLod (a THREE.LOD subclass). Switch distances are computed from how many pixels the simplification would be off on screen. InstancedMesh and BatchedMesh get per-instance levels.
    link: /guide/mesh-lod
  - title: HLOD
    details: For scenes with many small meshes, such as cities, distant regions are drawn as a single merged and simplified proxy, which also cuts draw calls. Simple materials are baked into vertex colors and textures are packed into an atlas.
    link: /guide/hlod
  - title: Dithered cross-fade
    details: Level switches are blended with complementary screen-door dithering. Materials stay opaque with no sorting, shadows fade along, and the shaders can be precompiled.
    link: /guide/cross-fade
  - title: Keeps the main thread free
    details: Simplification with meshoptimizer, attribute preparation and HLOD merging run in a worker pool. Large geometries split their levels across several workers.
    link: /logic/simplification
  - title: Save and reuse builds
    details: exportLod / exportHlod save the generated levels and proxies compressed with meshoptimizer; importLod / importHlod rebuild them next time without simplifying. Builds can be cancelled with an AbortSignal.
    link: /guide/saving
  - title: WebGL and WebGPU
    details: Works with WebGLRenderer and WebGPURenderer. enableWebGPU() turns the cross-fades and the HLOD texture atlas into TSL nodes. three r170 or later.
    link: /guide/webgpu
---

<script setup>
import { VPHomeFeatures, VPHomeHero } from 'vitepress/theme';
</script>

<div class="vp-raw home-top">
  <VPHomeHero />
  <VPHomeFeatures />
</div>

## Install

```sh
npm install three-auto-lod three
```

```ts
import { buildLodAsync, updateLodThresholds } from 'three-auto-lod';

const { root } = await buildLodAsync(gltf.scene);
scene.add(root);
updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2);
```

See [Getting started](/guide/getting-started) for details and [How it works](/logic/overview) for the internals.
