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
- Saving build results: `exportLod` / `importLod` and `exportHlod` / `importHlod` serialize
  what a build generated into an `ArrayBuffer` and rebuild from it without simplifying (the
  model itself is loaded as usual).
- `signal` (`AbortSignal`) option to cancel `buildLodAsync` / `buildHlod`; cancelled jobs are
  removed from the worker queue or have their workers terminated.
- `three-auto-lod/worker` subpath for custom `createWorker` setups.
- Documentation site (VitePress, `docs/`) with guides, algorithm notes and the examples.
- Tested with three r170 and r187, Vite 8 and webpack 5, and on Sponza (glTF Sample Assets).
