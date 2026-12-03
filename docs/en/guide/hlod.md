# HLOD

HLOD (Hierarchical LoD) is for scenes with many small meshes. Per-mesh LoD does not reduce draw calls, so
HLOD partitions space into a hierarchy and draws each distant region with a single merged and simplified
mesh (a proxy).

![The generated city in the HLOD viewer, colored by the depth of the selected nodes](/images/hlod-depth.jpg)

_Colored by the depth of the selected nodes. Near the camera are deep (small) nodes, far away shallow (large) proxies_

## Flow

```ts
import { buildHlod, precompileFade, SimplifyWorkerPool } from 'three-auto-lod';

const pool = new SimplifyWorkerPool();
const { hlod, stats } = await buildHlod(cityRoot, { pool });
scene.add(hlod);

await precompileFade(renderer, scene, camera); // optional

hlod.pixelError = 2;
renderer.setAnimationLoop((ms) => {
  hlod.update(camera, renderer.domElement.clientHeight, ms / 1000);
  renderer.render(scene, camera);
});

// When no longer needed (frees the proxy geometries and restores materials that are fading)
hlod.dispose();
```

- Unlike `AutoLod`, `Hlod` is not updated by the renderer, so **call `hlod.update` every frame**.
  The third argument, the time in seconds, defaults to `performance.now() / 1000`.
- The input is not modified. `Hlod` holds clones of the original meshes (sharing geometries and materials) and
  the proxies. Do not add the input `cityRoot` to the scene (it would be drawn twice).
- Objects other than meshes, such as lights and cameras, are not carried over.
- Skinned / instanced / batched / morph / invisible meshes are excluded (`stats.skippedMeshes`).

## Options (`BuildHlodOptions`)

| Option                   | Default | Description                                                                                                    |
| ------------------------ | ------- | -------------------------------------------------------------------------------------------------------------- |
| `maxMeshesPerLeaf`       | `16`    | Maximum meshes per leaf node                                                                                   |
| `proxyErrorRatio`        | `0.01`  | Error budget of a proxy (relative to the node radius). Larger means lighter proxies that are not used up close |
| `minProxyRatio`          | `0`     | Do not simplify a proxy below this ratio                                                                       |
| `minProxyTriangles`      | `64`    | Do not simplify a proxy below this triangle count                                                              |
| `proxyVertexColors`      | `true`  | Bake simple materials into vertex colors so that one proxy is one draw call                                    |
| `bakeTextures`           | `true`  | Also bake textured materials as their average color                                                            |
| `textureDetailTolerance` | `0.02`  | Tolerance for counting texture detail lost by baking as error. `Infinity` ignores it                           |
| `pool` / `onProgress`    | -       | Worker pool / progress after each proxy                                                                        |
| `signal`                 | -       | An `AbortSignal` to cancel the build ([Saving and cancelling](./saving#cancelling-a-build))                    |

Simplification options such as `maxError` / `normalWeight` work too ([Mesh LoD](./mesh-lod#options-buildlodoptions)).

## Runtime properties

```ts
hlod.pixelError = 2; // allowed screen-space error (px)
hlod.fadeDuration = 0.25; // cross-fade duration (seconds)
hlod.frustumCulling = true; // skip whole nodes outside the frustum
hlod.enabled = false; // false always shows the original meshes (for comparison)

hlod.selection; // result of the last update
// { proxiesPerDepth, bakedProxies, originals, culledNodes, fading }
hlod.nodes; // all nodes (HlodNode)
```

## Statistics (`HlodBuildStats`)

`meshes`, `nodes`, `leaves`, `depth`, `originalTriangles`, per-depth `trianglesPerDepth` /
`drawCallsPerDepth`, baked material counts `bakedMaterials` / `bakedTexturedMaterials`,
main-thread merge time `mergeTimeMs`, `buildTimeMs`, and so on.

## Bakeable materials

Materials that can be baked into vertex colors are **opaque, FrontSide `MeshStandardMaterial` /
`MeshPhysicalMaterial` without emissive, alphaMap, alphaTest or clipping**. With a texture (`map`), they are baked
as the average color × `color` (compressed textures, images not yet loaded and images unreadable due to CORS cannot be baked).
Materials that cannot be baked keep their own group (draw call) inside the proxy.

See [Building and selecting HLOD](/en/logic/hlod) for how it works.
