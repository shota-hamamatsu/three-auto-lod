# Migration

Breaking changes between minor versions, with before / after code. Most are caught by the TypeScript compiler;
the behavior changes listed in each section are not.

## From 0.4 to 0.5 {#from-0-4-to-0-5}

Skinned meshes and meshes with morph targets get LoD too: they become `AutoLod` objects, whose level 0 is the original
mesh. Code that looks such a mesh up by name now finds the `AutoLod` (it has the `skeleton` and `morphTargetInfluences`;
use `lod.levels[0].object` for the material and geometry). `convertDeformed: false` leaves them as they were.

Three more behaviors change without a type error:

- HLOD proxies simplify further than before, so with the same `pixelError` more pixels differ from the originals
  (100x100 city from above: 1.37 → 2.29%). Lower `hlod.pixelError` to get closer to the look of 0.4.
- On `WebGPURenderer`, `precompileFade` now compiles everything that may fade, which can take seconds. Do not `await` it
  before showing the scene ([WebGPU](./webgpu)).
- The `InstancedMesh` of an `InstancedLod` level (`levels[i].object`) is replaced when its buffers are resized. Read it
  again rather than keeping a reference, and set the material with `levels[i].material`.

Nothing else in the API changes. **Saved data from 0.4 cannot be imported** (format version 6 stores the HLOD nodes outside
the header, so that opening large data has no Long Task): `importLod` / `importHlod` reject it. Build and save it
again, for example with the fallback in [Saving and cancelling](./saving#compatibility).

## From 0.3 to 0.4 {#from-0-3-to-0-4}

0.4 makes large scenes cheaper (`InstancedLod` while the camera moves, HLOD proxy memory and saved data size) and
trims APIs that only existed for older code. **Saved data from 0.3 cannot be imported**: build and save it again.

### Checklist (0.4) {#checklist-0-4}

1. Replace `enableWebGPUFade()` with `enableWebGPU()` ([WebGPU](#webgpu-0-4)).
2. Read HLOD proxies from `HlodNode.proxies` ([HLOD nodes](#hlod-nodes-0-4)).
3. If you read proxy geometries, apply the proxy mesh's `matrix` to their positions
   ([Proxy geometry](#proxy-geometry-0-4)).
4. Rebuild and save again any data saved with 0.3 ([Saved data](#saved-data-0-4)).
5. If you used `SimplifyWorkerPool.simplify` or `fadeMaterialCache` directly, see
   [Lower-level APIs](#lower-level-apis-0-4).
6. Check the [changed behavior](#behavior-0-4) of `Hlod.frustumCulling` and of orthographic cameras.

### WebGPU {#webgpu-0-4}

`enableWebGPUFade()` was removed from `three-auto-lod/webgpu`. `enableWebGPU()` enables the cross-fades as before and
also the texture atlas of HLOD atlas proxies. Call it before building or importing an HLOD, and before rendering.

```ts
// 0.3
import { enableWebGPUFade } from 'three-auto-lod/webgpu';
enableWebGPUFade();
// 0.4
import { enableWebGPU } from 'three-auto-lod/webgpu';
enableWebGPU();
```

### HLOD nodes {#hlod-nodes-0-4}

An `HlodNode` holds its proxy variants in one array, `proxies: HlodProxy[]`, with the fewest draw calls first. Each
entry is `{ kind, mesh, error }`, where `kind` is `'baked'`, `'atlas'` or `'textured'`. A node without a proxy has an
empty array (0.3: `proxy === null`). A variant that would equal another one is left out, as `bakedProxy` /
`atlasProxy` were `null` in 0.3. `HlodNode.error` is still the geometric error.

| 0.3                                 | 0.4                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------ |
| `proxy`                             | the entry with `kind === 'textured'`                                                 |
| `bakedProxy`, `bakedError`          | the entry with `kind === 'baked'`: its `mesh`, `error`                               |
| `atlasProxy`, `atlasError`          | the entry with `kind === 'atlas'`: its `mesh`, `error`                               |
| `textureError`, `atlasTextureError` | removed: a variant's `error` is `max(node.error, textureError)`, as `bakedError` was |
| `proxy === null` (no proxy)         | `proxies.length === 0`                                                               |

```ts
// 0.3
const mesh = node.proxy;
const baked = node.bakedProxy ?? node.proxy;
// 0.4
const variant = (kind: HlodProxyKind) => node.proxies.find((p) => p.kind === kind);
const mesh = variant('textured')?.mesh ?? null;
const baked = (variant('baked') ?? variant('textured'))?.mesh ?? null;
```

### Proxy geometry {#proxy-geometry-0-4}

This changes no types. With `quantizeProxies` (on by default), proxy positions are normalized 16-bit integers
(`Int16Array`), and each proxy mesh's `matrix` maps them back to the `Hlod`'s local space. Drawing and raycasting need
no change. Code that reads the positions of a proxy geometry must apply the mesh's matrix:

```ts
const { mesh } = node.proxies[0]!;
const p = new Vector3().fromBufferAttribute(mesh.geometry.getAttribute('position'), i);
p.applyMatrix4(mesh.matrix); // 0.3: the attribute held these values directly
```

Proxies also have no `uv` attribute when no material of the node reads one (no texture and no shader of its own).
Pass `quantizeProxies: false` to keep Float32 positions and all UVs (it uses more memory).

### Saved data {#saved-data-0-4}

The format version is now 5. `importLod` / `importHlod` reject data saved by 0.3 or earlier. Build again and save
again with `exportLod` / `exportHlod`. If you cache saved data (for example in IndexedDB), include the library version
in the cache key, or clear the cache when importing rejects.

### Changed behavior {#behavior-0-4}

- `Hlod.frustumCulling` is off by default, so that nodes outside the view still cast shadows. Set it to `true` for
  the 0.3 behavior (cheaper selection, but shadows of objects outside the view disappear).
- With an orthographic camera, `AutoLod`, `InstancedLod`, `BatchedLod` and `Hlod` select by the zoom and the height
  of the view, no longer by the camera's distance divided by the zoom. Check `pixelError` if you tuned it for an
  orthographic view.

### Lower-level APIs {#lower-level-apis-0-4}

- `SimplifyWorkerPool.simplify` (simplifying already prepared arrays) was removed, with its undocumented `compact`
  option. Create a pool and pass it as `pool` to `buildLodAsync` / `buildHlod` / `importHlod`. To simplify one
  geometry, use `simplifyGeometry`. `prepareAndSimplify`, `mergeAndSimplify` and `borderPositions` are now marked
  internal and may change without notice.
- `fadeMaterialCache` has one accessor per use. `spec` is `{ opacity, mode }`, or `'instanced'` for `InstancedLod`
  clones whose opacity is per instance:

| 0.3                                     | 0.4                                              |
| --------------------------------------- | ------------------------------------------------ |
| `get(material, opacity, mode)`          | `clone(material, { opacity, mode })`             |
| `instanced(material)`                   | `clone(material, 'instanced')`                   |
| `shadow(kind, material, opacity, mode)` | `shadowClone(kind, material, { opacity, mode })` |
| `instancedShadow(kind, material)`       | `shadowClone(kind, material, 'instanced')`       |
| `all(material)`                         | `all(material, instanced?)`                      |
| `size`                                  | removed                                          |

## From 0.2 to 0.3 {#from-0-2-to-0-3}

0.3 makes the public API consistent before it settles. Most changes are renames that the TypeScript
compiler points out; a few change defaults or behavior without a type error (see
[Behavior changes](#behavior-changes)). The saved data format is the same as 0.2: data exported with
0.2 imports in 0.3 without rebuilding.

### Checklist

1. Rename the types and options in [Renamed types and options](#renamed-types-and-options).
2. Update code that reads build statistics or `Hlod.selection`
   ([Statistics](#statistics)).
3. Remove simplification options that a builder no longer accepts
   ([Builder options](#builder-options)).
4. Replace imports that are no longer exported ([Removed exports](#removed-exports)).
5. Check the [behavior changes](#behavior-changes): hysteresis defaults, the switch distances before
   `updateLodThresholds`, and the GLSL fade uniform.

### Renamed types and options

| 0.2                              | 0.3                                                         |
| -------------------------------- | ----------------------------------------------------------- |
| `HlodBuildResult`                | `BuildHlodResult`                                           |
| `HlodBuildStats`                 | `BuildHlodStats`                                            |
| `HlodDataOptions` (export)       | `ExportHlodOptions`                                         |
| `HlodDataOptions` (import)       | `ImportHlodOptions` (no longer extends `ExportHlodOptions`) |
| `BuildLodOptions.instances`      | `BuildLodOptions.convertInstances`                          |
| `InstancedLod.source` (writable) | `InstancedLod.source` is `readonly`                         |

```ts
// 0.2
const result = await buildLodAsync(root, { pool, instances: true });
// 0.3
const result = await buildLodAsync(root, { pool, convertInstances: true });
```

### Statistics

#### `BuildLodStats`

```ts
// 0.2
stats.levelTriangles[i];
// 0.3
stats.levels[i].triangles;
```

#### `BuildHlodStats`

| 0.2                            | 0.3                                                     |
| ------------------------------ | ------------------------------------------------------- |
| `meshes` (meshes placed)       | `hlodMeshes`; `meshes` now counts every mesh found      |
| `skippedMeshes`                | `skipped` (`Record<SkipReason, number>`, like mesh LoD) |
| `trianglesPerDepth[d]`         | `depths[d].triangles`                                   |
| `drawCallsPerDepth[d]`         | `depths[d].drawCalls.baked`                             |
| `atlasDrawCallsPerDepth[d]`    | `depths[d].drawCalls.atlas`                             |
| `texturedDrawCallsPerDepth[d]` | `depths[d].drawCalls.textured`                          |
| `bakedMaterials`               | `bake.materials`                                        |
| `bakedTexturedMaterials`       | `bake.texturedMaterials`                                |
| `textureLimitedNodes`          | `bake.textureLimitedNodes`                              |
| `atlasTextures`                | `atlas.textures`                                        |
| `atlasTileSize`                | `atlas.tileSize`                                        |

`skipped` has a new reason, `invisible`. The total of skipped meshes is
`Object.values(stats.skipped).reduce((a, b) => a + b, 0)`.

```ts
// 0.2
console.log(stats.meshes, stats.drawCallsPerDepth[0], stats.atlasTextures);
// 0.3
console.log(stats.hlodMeshes, stats.depths[0]?.drawCalls.baked, stats.atlas.textures);
```

#### `HlodSelection` (`Hlod.selection`)

| 0.2                  | 0.3                 |
| -------------------- | ------------------- |
| `proxiesPerDepth[d]` | `depths[d].proxies` |
| `bakedProxies[d]`    | `depths[d].baked`   |
| `atlasProxies[d]`    | `depths[d].atlas`   |

The new types are `HlodDepthStats` and `HlodSelectionDepth`.

### Builder options

Builders accept only the simplification options that apply to them.

- `BuildHlodOptions` takes `normalWeight`, `colorWeight` and `prune`. Remove `maxError`,
  `lockBorder` and `lockPositions`: in 0.2 they were overridden for every proxy (`maxError`,
  `lockPositions`) or should not have applied to HLOD (`lockBorder`), so removing them does not change
  the result.
- `BuildLodOptions` no longer takes `lockPositions` (it was one array for the whole scene). To lock
  vertices of one mesh, simplify it yourself with `simplifyGeometry` and its `lockPositions`.

### Removed exports

| 0.2 export                                                | 0.3                                                                                        |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `CoreSimplifyOptions`, `PrepareOptions`                   | Use `SimplifyOptions`                                                                      |
| `FadeMaterialCache` (class)                               | Type only. Use the shared `fadeMaterialCache` instead of `new`                             |
| `FadeMode`, `FadeSpec`, `NodeFadeApplier`                 | Removed from the main entry; `three-auto-lod/webgpu` exports `FadeSpec` for `fadeMaskNode` |
| `FADE_PROPERTY`, `fadeSourceOf` (`three-auto-lod/webgpu`) | Removed (internal)                                                                         |

`SkipReason` is still exported from the main entry.

### Behavior changes

These do not cause type errors, so check them by hand.

- **Hysteresis default.** The `hysteresis` argument of the `InstancedLod` and `BatchedLod`
  constructors and of `AutoLod.addErrorLevel` defaults to `0.1`, like `buildLod` (it was `0`). Pass
  `0` to keep the old behavior.
- **Switch distances before `updateLodThresholds`.** Until `updateLodThresholds` is called,
  `AutoLod`, `InstancedLod` and `BatchedLod` switch at the distances for a 50° fov, a 1080 px high
  viewport and a 2 px error. In 0.2 they used the error itself as the distance, so the coarsest level
  showed from almost any distance. Calling `updateLodThresholds` (as before) is still recommended;
  its `pixelError` now defaults to `2`.
- **GLSL fade uniform.** The uniform injected into faded materials is `uLodFade` (was `hlodFade`).
  This matters only if your own `onBeforeCompile` reads it.

See the [CHANGELOG](https://github.com/shota-hamamatsu/three-auto-lod/blob/main/CHANGELOG.md) for
the new features and fixes in 0.3.
