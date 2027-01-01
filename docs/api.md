# API reference

Everything you can import from `three-auto-lod` (the public API). Each function and class is also
documented in its type definitions (TSDoc).

## Mesh LoD

| Name                                                     | Description                                                                                                                                               |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildLodAsync(root, options?)`                          | Simplifies in workers and replaces meshes with `AutoLod`. `Promise<BuildLodResult>`                                                                       |
| `buildLod(root, options?)`                               | Synchronous version (call after `await initSimplifier()`)                                                                                                 |
| `updateLodThresholds(root, camera, height, pixelError?)` | Sets the switch distances of every `AutoLod` / `InstancedLod` / `BatchedLod` under `root` (`pixelError` default 2)                                        |
| `class AutoLod extends THREE.LOD`                        | `levelErrors`, `fadeDuration`, `isFading`, `updateThresholds(params)`; of the original mesh: `skeleton`, `morphTargetInfluences`, `morphTargetDictionary` |
| `isAutoLod(object)`                                      | Type guard                                                                                                                                                |
| `class InstancedLod extends Object3D`                    | Per-instance LoD of an `InstancedMesh`: `source`, `levels`, `getLevelAt(i)`, `setMatrixAt`, `frustumCulling`, ...                                         |
| `isInstancedLod(object)`                                 | Type guard                                                                                                                                                |
| `class BatchedLod extends Object3D`                      | Per-instance LoD of a `BatchedMesh`: `mesh`, `geometries`, `getLevelAt(id)`                                                                               |
| `isBatchedLod(object)`                                   | Type guard                                                                                                                                                |
| `distanceFactor({ fov, viewportHeight, pixelError })`    | Factor from error (world units) to switch distance                                                                                                        |
| `exportLod(result, options?)`                            | Saves a build result (the generated levels), compressed. `Promise<ArrayBuffer>`                                                                           |
| `importLod(root, data, options?)`                        | Rebuilds the LoD from saved data without simplifying. `Promise<BuildLodResult>`                                                                           |

Types: `BuildLodOptions`, `BuildLodAsyncOptions`, `BuildLodResult` (`root`, `lods`, `instancedLods`, `batchedLods`, `stats`),
`BuildLodStats`, `SkipReason`, `ScreenSpaceErrorParams`, `ExportLodOptions` (`signal`), `ImportLodOptions` (`inPlace`, `hysteresis`, `signal`), `InstancedLodLevel`, `BatchedLodGeometry`

## HLOD

| Name                               | Description                                                                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildHlod(root, options?)`        | Builds an HLOD. `Promise<BuildHlodResult>` (`hlod`, `stats`)                                                                                                        |
| `class Hlod extends Object3D`      | `update(camera, viewportHeight, time?)`, `sourceOf(original)`, `dispose()`, `pixelError`, `fadeDuration`, `frustumCulling`, `enabled`, `selection`, `nodes`, `root` |
| `isHlod(object)`                   | Type guard                                                                                                                                                          |
| `exportHlod(hlod, options?)`       | Saves the hierarchy, errors and proxies, compressed. `Promise<ArrayBuffer>`                                                                                         |
| `importHlod(root, data, options?)` | Rebuilds the HLOD from saved data without merging or simplifying (proxies decompressed in workers). `Promise<BuildHlodResult>`                                      |

Types: `BuildHlodOptions`, `BuildHlodResult`, `BuildHlodStats`, `HlodDepthStats`, `HlodNode`, `HlodProxy`, `HlodProxyKind`, `HlodSelection`, `HlodSelectionDepth`, `ExportHlodOptions` (`signal`), `ImportHlodOptions` (`signal`, `workers`, `pool`)

## Simplification

| Name                                           | Description                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------------- |
| `initSimplifier()`                             | Initializes meshoptimizer (before using the synchronous API)                    |
| `simplifyGeometry(geometry, ratios, options?)` | Simplifies one geometry synchronously and returns `SimplifiedLevel[]`           |
| `isSimplifiable(geometry)`                     | Whether the geometry can be simplified                                          |
| `class SimplifyWorkerPool`                     | Worker pool (`size`, `createWorker`, `parallelLevelsMinTriangles`). `dispose()` |
| `createSimplifyWorker()`                       | The default worker factory                                                      |

Types: `SimplifyOptions`, `SimplifiedLevel`,
`SimplifyWorkerPoolOptions`, `WorkerLike`

## Cross-fade

| Name                                                | Description                                                                             |
| --------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `precompileFade(renderer, scene, camera, sources?)` | Precompiles the fade materials (including shadow ones). `Promise<PrecompileFadeResult>` |
| `fadeMaterialCache`                                 | The shared cache of fade clones. Call `dispose()` after changing a material             |
| `class FadeController`                              | Tracks per-object opacity (for fading your own objects)                                 |
| `fadeClock`                                         | `now()` returns the current time in seconds. Replaceable                                |
| `isFadeSource(object)`                              | Whether the object has `fadeObjects()`                                                  |

Types: `FadeSource`, `FadeShaderCompiler`, `PrecompileFadeResult`, `FadeMaterialCache` (the type of `fadeMaterialCache`)

## Utilities

| Name                               | Description                                  |
| ---------------------------------- | -------------------------------------------- |
| `countTriangles(root)`             | Total triangle count of the meshes in a tree |
| `countGeometryTriangles(geometry)` | Triangle count of a geometry                 |

## Subpaths

| Path                    | Contents                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `three-auto-lod/worker` | The worker entry (for a custom `createWorker`)                                                                                       |
| `three-auto-lod/webgpu` | `enableWebGPU(cache?)`: enables cross-fades and HLOD atlas proxies on `WebGPURenderer` (TSL). `fadeMaskNode(spec)` (type `FadeSpec`) |
