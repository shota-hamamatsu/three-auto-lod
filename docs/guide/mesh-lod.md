# Mesh LoD

Replaces the target meshes in a tree with `AutoLod`, which holds the original mesh (level 0) and simplified
meshes (levels 1 and up). `AutoLod` is a subclass of `THREE.LOD` and the renderer calls its `update` every
frame, so after replacing you just call `renderer.render` as usual.

![A glTF viewer colored by the displayed level, switching as the camera moves](/images/lod-levels.gif)

_Colored by displayed level (L0 green → L1 yellow → L2 orange → L3 red → L4 purple). As the camera moves, near
objects become detailed and far ones coarse, switching with cross-fades (pixelError is set low to make this
visible)_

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
- Raycasting an `AutoLod` tests level 0 (the original shape) whatever level is shown, and reports each hit once with `object` set to the level 0 mesh (the original mesh, or its clone). The simplified levels are never hit.

## Options (`BuildLodOptions`)

| Option              | Default                  | Description                                                                                              |
| ------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------- |
| `ratios`            | `[0.5, 0.25, 0.1, 0.03]` | Target triangle ratio of each level (relative to the original, fine → coarse)                            |
| `minTriangles`      | `256`                    | Meshes with fewer triangles are skipped                                                                  |
| `minReduction`      | `0.8`                    | Drop levels that are not reduced to 80% of the previous level or less                                    |
| `hysteresis`        | `0.1`                    | Hysteresis of `THREE.LOD` (prevents flicker at switch boundaries)                                        |
| `inPlace`           | `false`                  | Modify the input directly                                                                                |
| `convertInstances`  | `true`                   | Also turn `InstancedMesh` / `BatchedMesh` into per-instance LoD                                          |
| `convertDeformed`   | `true`                   | Also give skinned meshes and meshes with morph targets a LoD ([below](#skinned-and-morphed-meshes))      |
| `maxError`          | `Infinity`               | Upper limit of the simplification error (local units)                                                    |
| `lockBorder`        | `false`                  | Do not move vertices on open borders                                                                     |
| `prune`             | `true`                   | Remove small isolated parts below the error                                                              |
| `normalWeight`      | `0.5`                    | How much normal differences count toward the error                                                       |
| `colorWeight`       | `1`                      | How much vertex color differences count toward the error                                                 |
| `deformationWeight` | `0.5`                    | How much the movement by bones and morph targets counts toward the error (0: not at all)                 |
| `pool`              | temporary pool           | (async only) The `SimplifyWorkerPool` to use                                                             |
| `onProgress`        | -                        | (async only) Called after each geometry is simplified                                                    |
| `signal`            | -                        | (async only) An `AbortSignal` to cancel the build ([Saving and cancelling](./saving#cancelling-a-build)) |

## Skipped meshes

The following meshes are left as they are, and `stats.skipped` counts them by reason.

| Reason        | Description                                                                          |
| ------------- | ------------------------------------------------------------------------------------ |
| `skinned`     | `SkinnedMesh` (with `convertDeformed: false`)                                        |
| `instanced`   | `InstancedMesh` (with `convertInstances: false`)                                     |
| `batched`     | `BatchedMesh` (with `convertInstances: false`)                                       |
| `morph`       | Has morph targets (with `convertDeformed: false`, and always for an `InstancedMesh`) |
| `unsupported` | No position, etc.                                                                    |
| `small`       | Fewer triangles than `minTriangles`                                                  |
| `noReduction` | Simplification barely reduced it                                                     |

A `BatchedMesh` with deleted geometries or a material array is also `unsupported`.

## Skinned and morphed meshes

A `SkinnedMesh` or a mesh with morph targets gets an `AutoLod` like other meshes, and animations keep working:

```ts
const { root } = await buildLodAsync(gltf.scene, { pool });
scene.add(root);
const mixer = new AnimationMixer(root);
mixer.clipAction(gltf.animations[0]).play();
updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2);
```

- Every level is bound to the skeleton of the original and uses the same `morphTargetInfluences`. The `AutoLod` has
  the name of the original mesh and forwards `skeleton`, `morphTargetInfluences` and `morphTargetDictionary`, so
  animation tracks and code that look the mesh up by name find what they need. For other properties of the mesh use
  `lod.levels[0].object`.
- Copy a character with `SkeletonUtils.clone(root)`, as without LoD.
- The level is chosen by where the bones put the mesh and how large they make it, not by its own node. Call
  `updateLodThresholds` again after changing the scale of a character.
- Errors include poses: joints are bent by 45° and each morph target is applied, so a surface that is flat at rest but
  moves is not simplified too early. See [Deformed meshes](/logic/simplification#deformed-meshes).
- Levels of a mesh with morph targets have vertex buffers of their own (only the vertices they use).
- As in three.js, the bounds of a skinned mesh are computed once: for animations that move it far, call
  `computeBoundingSphere()` on any level (all share it) or set `frustumCulled = false` before building.

## InstancedMesh and BatchedMesh

`InstancedMesh` and `BatchedMesh` are replaced with LoD objects that **choose the level per
instance** (`convertInstances: false` skips them as before). Their geometries are simplified like those
of meshes, and the level is chosen the same way as in `AutoLod` (distance / zoom, hysteresis,
distances from `pixelError`), taking the instance's scale into account.

```ts
const { root, lods, instancedLods, batchedLods } = await buildLodAsync(gltf.scene, { pool });
updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2); // sets all three kinds
```

| Original        | Replaced with  | Drawing                                                                             | Fade                  |
| --------------- | -------------- | ----------------------------------------------------------------------------------- | --------------------- |
| `InstancedMesh` | `InstancedLod` | One `InstancedMesh` per level, holding the instances that currently show that level | Dithered per instance |
| `BatchedMesh`   | `BatchedLod`   | One new `BatchedMesh`; each instance's geometry id is switched to the level's       | None (instant)        |

![An InstancedMesh grid colored by the level of each instance](/images/instanced-lod.jpg)

_A 12x12 grid of `InstancedMesh` colored by level (L0 green → L1 yellow → L2 orange → L3 red). Instances of the same `InstancedMesh` are drawn at different levels by distance (the sample has very small simplification errors, so pixelError is 0.01)_

### `InstancedLod`

- The original `InstancedMesh` is kept as `lod.source` (not drawn). It holds the instance matrices
  and colors, which are copied to the level meshes when something changed.
- Move instances with `lod.setMatrixAt(i, matrix)` / `lod.setColorAt(i, color)`, or change
  `source` directly and set `needsUpdate = true`.
- `lod.getLevelAt(i)` (level of instance i), `lod.isFading` / `lod.fadingCount`, `lod.fadeDuration`.
- `lod.frustumCulling = true` draws only the instances in view (tested with the geometry's bounding
  sphere scaled by the instance), which helps a lot when most instances are off-screen
  ([Performance](../logic/performance#many-instances)). It is off by default because shadow passes
  do not call `update`: with it on, instances outside the camera's view cast no shadows. The drawn
  set includes instances within `lod.cullingMargin` (default 0.2, a fraction of the distance) of
  the view and is recomputed only when needed, so a moving camera does not rewrite the instance
  buffers every frame. Culled instances switch levels without a fade; `lod.culledCount`.
- To change a level's material, assign `lod.levels[i].material` (`levels[i].object.material` is
  swapped for fade clones while instances fade). `levels[i].object` itself is replaced when the
  level's buffers are resized to the instances that show it; read it again rather than keeping it.
- Raycasting tests the original instances (level 0 shape); `instanceId` is the original index.
- During a fade, a switching instance is in both levels, and a per-instance attribute (`lodFade`)
  sets its dither; the two levels cover complementary pixels ([Cross-fade](./cross-fade)).

### `BatchedLod`

- `lod.mesh` is the new `BatchedMesh`. It holds the original geometries (same ids) followed by
  the levels; instance ids, matrices, colors and visibility are the original ones. Use `lod.mesh`
  like the original `BatchedMesh` (add, move and delete instances; `setGeometryIdAt` accepts the
  original geometry ids).
- Levels are compacted to the vertices they use, so the batch's vertex buffer grows by the levels.
- `lod.getLevelAt(instanceId)`, `lod.geometries[geometryId]` (geometry ids and errors of the levels).
- Switches are instant (a `BatchedMesh` has no way to pass a per-instance fade value).
- `lod.clone()` copies the batched mesh (instances and their current levels) and the levels.
- Raycasting `lod.mesh` tests the original geometry of each instance whatever level it shows; `batchId`
  is the instance id.

## Statistics (`BuildLodStats`)

- `meshes` / `lodMeshes`: meshes found / meshes turned into LoD (`AutoLod` / `InstancedLod` / `BatchedLod`)
- `simplifiedGeometries`: geometries simplified (without duplicates)
- `originalTriangles` / `levels[i].triangles`: triangle count when everything is drawn at level i
  (all instances of `InstancedMesh` / `BatchedMesh`)
- `buildTimeMs`: time the build took

## Using `AutoLod` directly

```ts
lod.fadeDuration = 0.25; // cross-fade duration (seconds). 0 switches instantly
lod.isFading; // whether it is fading
lod.getCurrentLevel(); // the selected level
lod.levelErrors; // error of each level (local units)
lod.updateThresholds({ fov: 50, viewportHeight: 800, pixelError: 2 });

// Building one yourself: levels by geometric error (local units), hysteresis 0.1 by default
const own = new AutoLod().addErrorLevel(mesh, 0).addErrorLevel(coarseMesh, 0.05);
```

Until `updateThresholds` / `updateLodThresholds` is called, switch distances assume a 50° fov, a 1080 px high
viewport, a 2 px error and world scale 1. The same holds for `InstancedLod` and `BatchedLod`, whose constructors
also default the hysteresis to 0.1 like `buildLod`.

`addLevel(object, distance)` / `removeLevel(distance)` of `THREE.LOD` also work. A level added by distance gets
the error whose switch distance is `distance` under those defaults, so `updateThresholds` scales it like the
others; `removeLevel` also removes its error.

## Synchronous version (Node, tests)

```ts
import { buildLod, initSimplifier } from 'three-auto-lod';

await initSimplifier(); // initialize meshoptimizer's WASM
const { root } = buildLod(object);
```

The synchronous and worker versions share the same planning and applying code, so their results match.

## Choosing pixelError

meshoptimizer's error is a **geometric error**, so shading changes (faceted surfaces) tend to be underestimated.
Start tuning at 1–2 px. See [Screen-space error](/logic/screen-space-error) for how it works.

![Three views from the same camera with different pixelError](/images/pixel-error.jpg)

_The same view with different pixelError (0.01 / 0.04 / 0.25 from the left, colored by level: L0 green to L4 purple). The smaller it is, the farther finer levels are used. The sample has very small simplification errors, so the values are extremely small_
