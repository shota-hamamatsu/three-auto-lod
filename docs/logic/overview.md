# Overview

## Design

| Stage | Approach                                                                      | Status           |
| ----- | ----------------------------------------------------------------------------- | ---------------- |
| A     | Discrete per-mesh LoD (simplify with meshoptimizer → switch like `THREE.LOD`) | Implemented      |
| B     | HLOD (spatial partitioning + merged and simplified distant regions)           | Implemented      |
| C     | Cluster LoD (Nanite-like, meshoptimizer `clusterlod`, WebGPU)                 | Future candidate |

- The input is normalized to three.js `Object3D` / `BufferGeometry` rather than a file format. There are no per-format loaders.
- Simplification is heavy, so in the browser it runs in Web Workers.
- Switching is decided by **screen-space error (px)**, the same idea as geometric error in 3D Tiles.

## Pipeline

![Pipeline of mesh LoD and HLOD](/images/pipeline.en.svg)

_The heavy work (preparing, simplifying) runs in workers; per frame there is only selection and cross-fading_

- **Mesh LoD**: finds the target meshes and duplicate geometries, turns the attributes into plain arrays and
  sends them to workers, which prepare them (decode, weld, split groups) and simplify each level. The results
  go into `AutoLod` as geometries of "original attributes + new index", and `updateLodThresholds` derives the
  switch distances from the errors.
- **HLOD**: splits the meshes into a binary tree by median splits, and builds proxies from the bottom up by
  "merge the children → simplify to the error budget in a worker → compact". Every frame, `hlod.update` walks
  from the root and picks the coarsest proxy that is good enough.

## Source layout

| Directory       | Contents                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------- |
| `src/simplify/` | Simplification. `simplifyCore` / `prepareCore` do not import three.js (they run in workers) |
| `src/worker/`   | Worker pool and protocol                                                                    |
| `src/lod/`      | `AutoLod`, `buildLod`                                                                       |
| `src/hlod/`     | `buildHlod`, `Hlod`, merging (`mergeMeshes`), baking (`bakeMaterial`)                       |
| `src/render/`   | Cross-fade (`FadeController`, `FadeMaterials`, `precompileFade`)                            |

Details of each part:

- [Simplification and workers](./simplification)
- [Screen-space error](./screen-space-error)
- [Building and selecting HLOD](./hlod)
- [Cross-fade and shadows](./cross-fade)
- [Performance](./performance)
