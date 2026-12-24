# three-auto-lod

[![npm](https://img.shields.io/npm/v/three-auto-lod)](https://www.npmjs.com/package/three-auto-lod)
[![CI](https://github.com/shota-hamamatsu/three-auto-lod/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/shota-hamamatsu/three-auto-lod/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/npm/l/three-auto-lod)](LICENSE)

Automatic Level of Detail for [three.js](https://threejs.org/): give it any loaded `Object3D`
(glTF, OBJ, FBX, STL, ...) and it generates simplified levels with
[meshoptimizer](https://github.com/zeux/meshoptimizer) in Web Workers, then switches between them
by on-screen error with dithered cross-fades.

![Meshes colored by the displayed level, switching as the camera moves](docs/public/images/lod-levels.gif)

_Each mesh colored by its displayed level (green = full detail, then yellow, orange, red, purple =
coarsest), switching with cross-fades as the camera moves. The pixel error is lowered from the default
so that the switches are visible on this sample._

- **Mesh LoD** (`buildLodAsync` → `AutoLod`): each mesh becomes a `THREE.LOD` subclass whose
  switch distances come from a screen-space error in pixels. `InstancedMesh` and `BatchedMesh`
  get per-instance levels (`InstancedLod`, `BatchedLod`).
- **WebGL and WebGPU**: works with `WebGLRenderer` and `WebGPURenderer` (cross-fades and HLOD
  texture atlases on WebGPU via `enableWebGPU()` from `three-auto-lod/webgpu`).
- **HLOD** (`buildHlod` → `Hlod`): for scenes with many small meshes (cities, plants). Distant
  regions are drawn as one merged and simplified proxy, cutting draw calls as well as triangles.
  Simple materials are baked into vertex colors and textures are packed into an atlas, so that a
  proxy is a single draw call. Vertices where nodes meet stay fixed, so continuous surfaces such
  as terrain do not crack.
- **Cross-fades**: level switches are blended with a screen-door dither (opaque, no sorting),
  shadows included. `precompileFade` compiles the fade shaders ahead of time.
- **Off the main thread**: simplification, attribute preparation and HLOD merging run in a worker
  pool.

> Status: early (0.x). The API may change between minor versions. Upgrading: see
> [Migration](docs/guide/migration.md).

## Documentation

Guides, an API reference, a walkthrough of the algorithms and live examples, in English and
Japanese: **<https://shota-hamamatsu.github.io/three-auto-lod/>** (source in [`docs/`](./docs)).

## Install

```sh
npm install three-auto-lod three
```

`three` (r170 or newer) is a peer dependency. The package is ESM-only and runs in browsers
(`WebGLRenderer` or `WebGPURenderer`). The worker is created with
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
`convertInstances` (default true: `InstancedMesh` / `BatchedMesh` get per-instance LoD),
`convertDeformed` (default true: skinned and morph-target meshes get LoD too), plus
`onProgress`, `pool` and `signal` for the async version. A synchronous `buildLod` exists for Node and
tests (call `await initSimplifier()` first).

The levels of skinned and morph-target meshes share the skeleton and the morph influences, so an
`AnimationMixer` on `root` animates them like the original, and their errors include posed shapes.

### InstancedMesh and BatchedMesh

An `InstancedMesh` becomes an `InstancedLod`: one `InstancedMesh` per level holds the instances
currently showing that level, and switches cross-fade per instance. A `BatchedMesh` becomes a
`BatchedLod` whose new `BatchedMesh` holds the original geometries plus their levels; each
instance's geometry id is switched to the chosen level (instantly, no fade). Both choose levels
like `AutoLod` (distance, instance scale, hysteresis) and are set up by `updateLodThresholds`.
Until it is called, switch distances assume a 50° fov, a 1080 px high viewport and a 2 px error.
With many instances, `instancedLod.frustumCulling = true` draws only the instances in view
(off by default: with it on, instances outside the camera's view cast no shadows).

```ts
const { root, lods, instancedLods, batchedLods } = await buildLodAsync(scene, { pool });
instancedLods[0].setMatrixAt(3, matrix); // move instance 3 (or edit lod.source and set needsUpdate)
instancedLods[0].frustumCulling = true; // skip off-screen instances
batchedLods[0].mesh.setMatrixAt(3, matrix); // use the BatchedMesh as before
```

### WebGPU

```ts
import { enableWebGPU } from 'three-auto-lod/webgpu';

enableWebGPU(); // once, before building: the dither and the HLOD atlas shader become TSL nodes
```

Without it, set `fadeDuration = 0` on WebGPU (HLOD atlas proxies then show average colors only).
Building and switching do not depend on the renderer.

## Saving and cancelling builds

Building takes time on every load. Save the result once and rebuild from it without simplifying:

```ts
import { exportLod, importLod, exportHlod, importHlod } from 'three-auto-lod';

const data = await exportLod(await buildLodAsync(gltf.scene, { pool })); // ArrayBuffer
// Next time (same model): no simplification
const { root } = await importLod(gltf.scene, data);

const hlodData = await exportHlod(hlod);
const { hlod: restored } = await importHlod(cityRoot, hlodData, { pool }); // decompresses in workers
```

The data holds only what the build generated (indices, errors, proxy meshes), not the model:
load the model as usual and pass both. Vertices and indices are compressed with meshoptimizer
(the generated 100x100 city: 64 MB, 37 MB gzipped). `importHlod` decompresses the proxies in workers
(falling back to the main thread without them) and runs the rest in short slices on the main thread
(no Long Task). Store it in IndexedDB or next to the model. The async builds and the import /
export functions take a `signal` (`AbortSignal`) to cancel them.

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
`textureDetailTolerance` (0.02), `textureAtlas` (true), `atlasTileSize` (256), `lockNodeBorders`
(true), `quantizeProxies` (true). `hlod.update` skips the selection while the view is unchanged.

## Cross-fades

`AutoLod`, `InstancedLod` and `Hlod` have a `fadeDuration` (seconds, default 0.25; 0 switches instantly).
Fading meshes temporarily use shared dithering clones of their materials; your materials are
never modified. The clones read every property from your material, so changing it later (a
highlight color, wireframe, clipping planes, ...) also shows while fading.

Call `precompileFade(renderer, scene, camera)` after lights, fog and shadows are set up, since
they affect the compiled programs. Shadow maps (`PCFShadowMap`, `BasicShadowMap`, `VSMShadowMap`)
fade along with the meshes.

Time comes from `fadeClock.now()` (`performance.now() / 1000`); `Hlod.update` also takes an
explicit time.

## Limitations

- Errors are geometric: shading changes (faceting) are underestimated, so start with a
  `pixelError` of 1–2 px.
- HLOD border locking only matches vertices at exactly the same position; surfaces that touch
  slightly apart can still show cracks between proxies.
- Transparent, transmissive, double-sided, alpha-tested, emissive, unlit and compressed-texture
  materials are not baked and keep one draw call per material in a proxy (Phong / Lambert materials
  are baked); textures with a transform, a second UV set or a non-sRGB color space are not put in
  the atlas. Baked proxies lose per-material roughness / metalness and texture detail (controlled by
  `textureDetailTolerance`).
- The HLOD error is geometric: the holes of alpha-tested materials move with the simplified surface,
  and many objects that are each smaller than the error (a far-away city) are removed although
  together they are visible. Proxies have their own buffers (0.79 GB for a 141,200-mesh city).
- On WebGPU, `precompileFade` does not handle shadow materials.
- Saved HLOD data stores proxy positions and UVs with less precision than when built (far below
  the proxy error). Importing a very large HLOD takes about 0.6 s (35,000 meshes, decompressed in
  workers); with 141,000 meshes it takes about 3 s.
- Each LoD object selects for one camera at a time: with several views per frame, select for the
  main camera (`autoUpdate = false` and `update(mainCamera)`, `hlod.update(mainCamera, ...)`).
- `Hlod.frustumCulling` (off by default) skips nodes outside the view, which then cast no shadows.
- `BatchedLod` switches without a cross-fade; `InstancedMesh` / `BatchedMesh` are not part of HLOD.
- `InstancedLod` draws off-screen instances unless `frustumCulling` is on, and with it on they
  cast no shadows (culling uses the rendering camera). It keeps a matrix buffer per level, and
  while the camera moves it selects every instance again from time to time (about 13 ms for
  1,000,000 instances, every few hundred frames at walking speed).
- Saved LoD / HLOD data must be imported with the same model, and the data format may change
  between 0.x versions (build again in that case).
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
