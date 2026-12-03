# Changelog

## 0.1.0

First release.

- Mesh LoD: `buildLodAsync` / `buildLod` generate simplified levels with meshoptimizer (in a
  worker pool) and replace meshes with `AutoLod`; `updateLodThresholds` sets switch distances
  from a screen-space error.
- HLOD: `buildHlod` builds a hierarchy of merged, simplified proxies with vertex-color and
  average-texture baking; `Hlod.update` selects proxies by screen-space error.
- Dithered cross-fades for `AutoLod` and `Hlod`, including shadow maps (PCF, Basic, VSM), and
  `precompileFade` to compile the fade shaders ahead of time.
- `three-auto-lod/worker` subpath for custom `createWorker` setups.
- Documentation site (VitePress, `docs/`) with guides, algorithm notes and the examples.
- Tested with three r170 and r187, Vite 8 and webpack 5.
