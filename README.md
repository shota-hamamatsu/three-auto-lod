# three-auto-lod

Automatic Level of Detail for [three.js](https://threejs.org/): give it any loaded `Object3D`
(glTF, OBJ, FBX, STL, ...) and it generates simplified levels with
[meshoptimizer](https://github.com/zeux/meshoptimizer) in Web Workers, then switches between them
by on-screen error with dithered cross-fades.

- **Mesh LoD** (`buildLodAsync` → `AutoLod`): each mesh becomes a `THREE.LOD` subclass whose
  switch distances come from a screen-space error in pixels.
- **HLOD** (`buildHlod` → `Hlod`): for scenes with many small meshes (cities, plants). Distant
  regions are drawn as one merged and simplified proxy, cutting draw calls as well as triangles.
  Simple materials are baked into vertex colors so that a proxy is a single draw call.
- **Cross-fades**: level switches are blended with a screen-door dither (opaque, no sorting),
  shadows included. `precompileFade` compiles the fade shaders ahead of time.
- **Off the main thread**: simplification and attribute preparation run in a worker pool.

> Status: early (0.x). The API may change between minor versions.

## Documentation

Guides, a walkthrough of the algorithms and live examples (in Japanese) are in [`docs/`](./docs),
published to GitHub Pages by `.github/workflows/docs.yml`.

## Install

```sh
npm install three-auto-lod three
```

`three` (r170 or newer) is a peer dependency. The package is ESM-only and runs in browsers
(WebGL renderer). The worker is created with
`new Worker(new URL('./simplify.worker.js', import.meta.url), { type: 'module' })`, which Vite
and webpack 5 bundle without configuration; with other bundlers, pass your own `createWorker` to
`SimplifyWorkerPool` (the worker entry is exported as `three-auto-lod/worker`).

## Mesh LoD

```ts
import {
  buildLodAsync,
  precompileFade,
  SimplifyWorkerPool,
  updateLodThresholds,
} from 'three-auto-lod';

const pool = new SimplifyWorkerPool(); // reuse for several builds
const gltf = await loader.loadAsync('model.glb');

// Returns a clone of the input where each eligible mesh is replaced by an AutoLod.
const { root, stats } = await buildLodAsync(gltf.scene, { pool });
scene.add(root);

// Switch distances for a given viewport and on-screen error (px). Call again on resize / fov change.
updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2);

// Optional: compile the cross-fade shaders now instead of on the first switch.
await precompileFade(renderer, scene, camera);

renderer.setAnimationLoop(() => renderer.render(scene, camera)); // AutoLod updates itself
```

Options (`BuildLodOptions`): `ratios` (target triangle ratios per level, default
`[0.5, 0.25, 0.1, 0.03]`), `minTriangles` (default 256), `minReduction`, `hysteresis`, `inPlace`,
plus `onProgress` and `pool` for the async version. A synchronous `buildLod` exists for Node and
tests (call `await initSimplifier()` first).

Skinned, instanced, batched and morph-target meshes are left as they are (`stats.skipped`).

## HLOD

```ts
import { buildHlod, precompileFade } from 'three-auto-lod';

const { hlod, stats } = await buildHlod(cityRoot, { pool });
scene.add(hlod);
await precompileFade(renderer, scene, camera);

hlod.pixelError = 2;
renderer.setAnimationLoop(() => {
  hlod.update(camera, renderer.domElement.clientHeight);
  renderer.render(scene, camera);
});

// Later
hlod.dispose();
```

The input is not modified: the HLOD holds clones of the original meshes (sharing geometry and
materials) plus proxy meshes. Main options (`BuildHlodOptions`): `maxMeshesPerLeaf` (16),
`proxyErrorRatio` (0.01 of the node radius), `proxyVertexColors` (true), `bakeTextures` (true),
`textureDetailTolerance` (0.02).

## Cross-fades

`AutoLod` and `Hlod` have a `fadeDuration` (seconds, default 0.25; 0 switches instantly).
Fading meshes temporarily use shared dithering clones of their materials; your materials are
never modified. Clones are created from a material the first time it fades, so if you change a
material afterwards (color, wireframe, ...), call `fadeMaterialCache.dispose()`.

Call `precompileFade(renderer, scene, camera)` after lights, fog and shadows are set up, since
they affect the compiled programs. Shadow maps (`PCFShadowMap`, `BasicShadowMap`, `VSMShadowMap`)
fade along with the meshes.

Time comes from `fadeClock.now()` (`performance.now() / 1000`); `Hlod.update` also takes an
explicit time.

## Limitations

- Errors are geometric: shading changes (faceting) are underestimated, so start with a
  `pixelError` of 1–2 px.
- HLOD proxies of neighbouring nodes are simplified independently; a continuous surface (terrain)
  split across nodes can show cracks at the borders.
- Transparent, double-sided, emissive and compressed-texture materials are not baked and keep one
  draw call per material in a proxy. Baked proxies lose per-material roughness / metalness and
  texture detail (controlled by `textureDetailTolerance`).
- WebGL only (`WebGLRenderer`); WebGPU / TSL materials are not supported yet.
- With `VSMShadowMap`, a fading shadow caster with nothing behind it in the shadow map loses most
  of its shadow during the fade.

## Development

Requires Node 22+.

```sh
npm install
npm run dev     # examples at http://localhost:5173/gltf/ and /hlod/
npm run check   # typecheck + lint + format + tests
npm run build
```

## License

[MIT](./LICENSE)
