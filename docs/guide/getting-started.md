# Getting started

three-auto-lod automatically generates and displays LoD (Level of Detail) for any 3D object loaded with
three.js (glTF / OBJ / FBX / STL and so on).

- The input is **a three.js `Object3D` / `BufferGeometry`**, not a file format. Use the standard three.js loaders.
- Simplification uses [meshoptimizer](https://github.com/zeux/meshoptimizer) and runs in Web Workers in the browser.
- Renders with `WebGLRenderer` and `WebGPURenderer` (see [WebGPU](./webgpu) for notes).

::: warning 0.x
The API may change in minor versions. Upgrading from an earlier version: see [Migration](./migration).
:::

## Install

```sh
npm install three-auto-lod three
```

`three` (r170 or later) is a peer dependency. The package is ESM only.

## Which one to use

| Scene                                                                   | Use                                      |
| ----------------------------------------------------------------------- | ---------------------------------------- |
| A few heavy meshes (scan data, CAD parts, models other than characters) | [Mesh LoD](./mesh-lod) (`buildLodAsync`) |
| Many small meshes (cities, plants, interiors with lots of furniture)    | [HLOD](./hlod) (`buildHlod`)             |

Mesh LoD reduces triangles but not draw calls. HLOD merges distant regions into single meshes, so it
reduces draw calls too.

![Mesh LoD coarsens each mesh; HLOD merges distant regions](/images/lod-vs-hlod.en.svg)

_HLOD merges many distant meshes into one proxy_

## Minimal example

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

// Switch levels at the distance where the screen-space error is 2 px or less
updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2);

// (Optional) compile the fade shaders up front
await precompileFade(renderer, scene, camera);

renderer.setAnimationLoop(() => renderer.render(scene, camera));
```

## What to read next

- [Mesh LoD](./mesh-lod) / [HLOD](./hlod): usage and options in detail (including `InstancedMesh` / `BatchedMesh`)
- [Cross-fade](./cross-fade): how switches look, shadows, precompiling
- [Saving and cancelling](./saving): save a build once and import it next time without simplifying
- [WebGPU](./webgpu): using `WebGPURenderer` (`enableWebGPU()`)
- [Bundlers and workers](./bundlers): environments other than Vite / webpack
- [Examples](/examples): demos that run in the browser
- [API reference](/api) / [How it works](/logic/overview): the public API and what happens inside
