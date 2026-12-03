# Mesh LoD

Replaces the target meshes in a tree with `AutoLod`, which holds the original mesh (level 0) and simplified
meshes (levels 1 and up). `AutoLod` is a subclass of `THREE.LOD` and the renderer calls its `update` every
frame, so after replacing you just call `renderer.render` as usual.

![A glTF viewer colored by the displayed level](/images/lod-levels.jpg)

_Colored by displayed level (L0 green → L1 yellow → L2 orange → L3 red → L4 purple). Near objects are detailed,
far ones coarse (pixelError is set low to make this visible)_

## Flow

```ts
import { buildLodAsync, SimplifyWorkerPool, updateLodThresholds } from 'three-auto-lod';

const pool = new SimplifyWorkerPool(); // reuse it if you build more than once

const { root, lods, stats } = await buildLodAsync(gltf.scene, {
  pool,
  onProgress: (done, total) => console.log(`${done} / ${total}`),
});
scene.add(root);

updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2);

window.addEventListener('resize', () => {
  // Recompute the distances when the viewport height or fov changes
  updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2);
});

// When done
pool.dispose();
```

- By default it replaces meshes in a **clone** of the input (the input is not modified). `inPlace: true` modifies the input directly.
- Meshes that share a geometry are simplified only once.
- Simplified geometries **share the original vertex attributes and only have a new index**, so the extra memory is just the index.

## Options (`BuildLodOptions`)

| Option         | Default                  | Description                                                                                              |
| -------------- | ------------------------ | -------------------------------------------------------------------------------------------------------- |
| `ratios`       | `[0.5, 0.25, 0.1, 0.03]` | Target triangle ratio of each level (relative to the original, fine → coarse)                            |
| `minTriangles` | `256`                    | Meshes with fewer triangles are skipped                                                                  |
| `minReduction` | `0.8`                    | Drop levels that are not reduced to 80% of the previous level or less                                    |
| `hysteresis`   | `0.1`                    | Hysteresis of `THREE.LOD` (prevents flicker at switch boundaries)                                        |
| `inPlace`      | `false`                  | Modify the input directly                                                                                |
| `maxError`     | `Infinity`               | Upper limit of the simplification error (local units)                                                    |
| `lockBorder`   | `false`                  | Do not move vertices on open borders                                                                     |
| `prune`        | `true`                   | Remove small isolated parts below the error                                                              |
| `normalWeight` | `0.5`                    | How much normal differences count toward the error                                                       |
| `colorWeight`  | `1`                      | How much vertex color differences count toward the error                                                 |
| `pool`         | temporary pool           | (async only) The `SimplifyWorkerPool` to use                                                             |
| `onProgress`   | -                        | (async only) Called after each geometry is simplified                                                    |
| `signal`       | -                        | (async only) An `AbortSignal` to cancel the build ([Saving and cancelling](./saving#cancelling-a-build)) |

## Skipped meshes

The following meshes are left as they are, and `stats.skipped` counts them by reason.

| Reason        | Description                                                   |
| ------------- | ------------------------------------------------------------- |
| `skinned`     | `SkinnedMesh` (bone deformation breaks simplification easily) |
| `instanced`   | `InstancedMesh`                                               |
| `batched`     | `BatchedMesh`                                                 |
| `morph`       | Has morph targets                                             |
| `unsupported` | No position, etc.                                             |
| `small`       | Fewer triangles than `minTriangles`                           |
| `noReduction` | Simplification barely reduced it                              |

## Statistics (`BuildLodStats`)

- `meshes` / `lodMeshes`: meshes found / meshes turned into `AutoLod`
- `simplifiedGeometries`: geometries simplified (without duplicates)
- `originalTriangles` / `levelTriangles[i]`: triangle count when everything is drawn at level i
- `buildTimeMs`: time the build took

## Using `AutoLod` directly

```ts
lod.fadeDuration = 0.25; // cross-fade duration (seconds). 0 switches instantly
lod.isFading; // whether it is fading
lod.getCurrentLevel(); // the selected level
lod.levelErrors; // error of each level (local units)
lod.updateThresholds({ fov: 50, viewportHeight: 800, pixelError: 2 });
```

## Synchronous version (Node, tests)

```ts
import { buildLod, initSimplifier } from 'three-auto-lod';

await initSimplifier(); // initialize meshoptimizer's WASM
const { root } = buildLod(object);
```

The synchronous and worker versions share the same planning and applying code, so their results match.

## Choosing pixelError

meshoptimizer's error is a **geometric error**, so shading changes (faceted surfaces) tend to be underestimated.
Start tuning at 1–2 px. See [Screen-space error](/en/logic/screen-space-error) for how it works.
