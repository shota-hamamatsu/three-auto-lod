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
- HLOD texture atlas (`textureAtlas`, `atlasTileSize`): bakeable color maps are packed into one
  atlas, and a third proxy variant (`HlodNode.atlasProxy`, selected between the baked and the
  textured one by `atlasError`) draws textured materials in the same call as untextured ones.
- HLOD border locking (`lockNodeBorders`): vertices where meshes of different nodes meet stay
  fixed in proxies, so continuous surfaces (terrain tiles) do not crack between proxies.
- HLOD merging runs in the workers together with the simplification; the main thread only
  prepares the inputs (generated city: 400–440 ms → 18 ms on the main thread).
- `Hlod.update` skips the selection while the view and settings are unchanged and nothing is
  fading, and the fade bookkeeping only visits meshes whose visibility can change.
- Smaller proxies and saved HLOD data (`quantizeProxies`): 8-bit normals and vertex colors
  (generated city: 99 → 66 MB).
- Baked proxies take `roughnessMap` / `metalnessMap` into account, and texture averages are
  computed in linear space.
- `three-auto-lod/worker` subpath for custom `createWorker` setups.
- Documentation site (VitePress 2 alpha, `docs/`) with guides, algorithm notes and the examples.
- Tested with three r170 and r187, Vite 8 and webpack 5, and on Sponza (glTF Sample Assets).
