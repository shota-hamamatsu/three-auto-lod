# Changelog

## Unreleased

- Skinned meshes and meshes with morph targets get mesh LoD (they were skipped). The levels share the skeleton and the
  morph influences, so animations keep working; the level is chosen by where and how large the bones draw the mesh; and
  errors include posed shapes (bent joints, each morph target), measured on the simplified surface. Such meshes become
  `AutoLod` objects: `convertDeformed: false` leaves them alone as before, and `deformationWeight` (default 0.5) sets how
  much deformation counts in the simplification. HLOD still leaves them out.
- `AutoLod` forwards `skeleton`, `morphTargetInfluences` and `morphTargetDictionary` of the original mesh.
- Fix: `importLod` rejected data built with `convertInstances: false` when the model has an `InstancedMesh` or
  `BatchedMesh` that would get LoD (the option was not saved).
- Fix: `AutoLod.copy` (and `clone`) changed the order of the children when the original mesh had children, which made
  `SkeletonUtils.clone` pair up the wrong objects.
- HLOD proxies are much smaller: merging welds vertices that are identical in every attribute (such as the tip of
  a cone or the cap centers of a cylinder), which also lets the proxies simplify further. How much it saves depends
  on the model (Sponza: 4.57 → 4.05 MB of proxy buffers). 200x200 city: proxy buffers 1.45 → 0.79 GB, proxy triangles 35.7 → 21.6 M,
  saved data 401 → 260 MB, frames 12–14 → 9–12 ms. The proxies now use more of their error budget, so with the same
  `pixelError` more pixels differ from the originals (100x100 city from above: 1.37 → 2.29%); lower `pixelError` to
  get closer to the earlier look.
- **Breaking:** the saved data format version is now 6: the HLOD nodes are stored as JSON chunks outside the header
  and are written and parsed in short tasks. Opening the data of the 200x200 city went from one 101–160 ms Long Task
  to 3–4 ms, and `exportHlod` no longer has Long Tasks (67 and 148 ms before). Data saved by 0.4 or earlier is
  rejected by `importLod` / `importHlod`: build and save it again.
- `InstancedLod` sizes each level's buffers to the instances that show it instead of the full instance count
  (1,000,000 instances with 4 levels: 304 → 76 MB of level buffers). A level whose buffers are resized gets a new
  `InstancedMesh` (`levels[i].object`, same geometry and material).
- Half-float attributes work with three.js r188, whose `Float16BufferAttribute` holds a `Float16Array` instead of
  encoded bits: the UVs of HLOD proxies (and LoD levels of half-float input) rendered as integers, and half-float
  input was decoded wrongly.
- Fix: cross-fades of an `InstancedLod` never finished (both levels stayed drawn) when the levels changed while the
  camera had not moved yet, e.g. by a new `pixelError`, until it moved (since 0.4).
- Fix: on `WebGPURenderer` of older three.js versions (seen with r170), fades crashed when some materials have a texture
  and others do not (their fade clones shared one shader), since 0.4.
- Fix: on `WebGPURenderer` of older three.js versions, HLOD proxies were drawn wrongly with `quantizeProxies` (since
  0.4): not at all with 16-bit positions (before r185), and with broken textures by their half-float UVs (before r188).
  After `enableWebGPU()`, proxies keep Float32 positions and UVs there.
- `precompileFade` no longer compiles materials that no geometry group uses (HLOD proxies share one material array).
- Fix: on `WebGPURenderer`, `precompileFade` skipped levels and proxies that were hidden or outside the view (possibly
  all of them), so the first fade still built their pipelines. It now compiles them all, which halves the first frame of
  a fade (40x40 city: 126–174 → 66–86 ms) but takes seconds with many materials, in short tasks: on WebGPU, start it
  without `await` ([WebGPU](docs/guide/webgpu.md)).
- `BatchedLod` keeps a half-float attribute of the `BatchedMesh` geometry as half floats (it was copied as integers).

## 0.4.0

See [Migrating to 0.4](docs/guide/migration.md#from-0-3-to-0-4) for the breaking changes, with before / after code.

- `InstancedLod` no longer rewrites every instance while the camera moves: a switching instance moves between the
  level buffers in place and only the written slots are uploaded, and each frame selects only the instances near a
  switch (every instance is selected again after the camera has moved some distance). 1,000,000 instances while
  translating: `update` 35–47 ms → 0.1 ms, frame 129 → 25 ms.
- HLOD proxies take less memory with `quantizeProxies` (on by default): positions are stored as normalized 16-bit
  integers on the grid of the saved data (up to 8 times coarser for proxies that are large compared with their error;
  the proxy meshes get a `matrix` that maps them back), UVs within [-1, 1] as
  half floats, and UVs are left out where no material reads them. 200x200 city: proxy buffers 2.0 → 1.45 GB, saved
  data 435 → 401 MB, its JSON header 47 → 24 MB.
- **Breaking:** `enableWebGPUFade()` was removed from `three-auto-lod/webgpu`: call `enableWebGPU()`, which
  enables the cross-fades and the HLOD texture atlas.
- **Breaking:** `HlodNode` holds its proxy variants in one array, `proxies: HlodProxy[]`
  (`{ kind: 'baked' | 'atlas' | 'textured', mesh, error }`, fewest draw calls first; empty for a node without a
  proxy), instead of `proxy` / `bakedProxy` / `atlasProxy`, `bakedError` / `atlasError` and `textureError` /
  `atlasTextureError`. `HlodNode.error` is still the geometric error.
- **Breaking:** `SimplifyWorkerPool.simplify` (simplifying already prepared arrays) was removed; the builders use
  `prepareAndSimplify`, which also prepares the geometry in the worker. Its undocumented `compact` option was
  removed as well.
- **Breaking:** the saved data format version is now 5 (HLOD nodes no longer carry the `textureError` /
  `atlasTextureError` fields kept for older readers, and the list of arrays is a binary table instead of JSON). Data
  saved by 0.3 or earlier is rejected by `importLod` / `importHlod`: build and save it again.
- Opening saved data is faster: the JSON header of the 100x100 HLOD city went from 11.3 to 6.2 MB, and opening it
  from 43–54 ms to 30–42 ms (one task, no longer a Long Task).
- **Breaking:** `fadeMaterialCache` has one accessor per use instead of six: `clone(material, spec)` and
  `shadowClone(kind, material, spec)`, where `spec` is `{ opacity, mode }` or `'instanced'` (replacing `get`,
  `instanced`, `shadow` and `instancedShadow`), and `all(material, instanced?)` / `allShadow(...)` for every clone.
- `SimplifyWorkerPool.prepareAndSimplify` / `mergeAndSimplify` / `borderPositions` are marked internal: create a
  pool and pass it as `pool`; the job methods may change without notice.
- **Breaking:** `fadeMaterialCache.size` was removed (it was only used by tests).
- `exportLod` finds the build by its `root`, so a copied or spread result (`{ ...result }`) can be exported too.
- Fix: the atlas variant of an HLOD proxy did not cast or receive shadows (its shadow flags were never set), so
  shadows disappeared where it was shown.
- Fix: custom shadow materials (`customDepthMaterial` / `customDistanceMaterial`) were lost: `buildLod` (unless
  `inPlace`) and `buildHlod` work on clones, which three.js makes without them, and the simplified levels of an
  `AutoLod` never had them. Shadows of alpha-tested or displaced meshes now keep their shape.
- Fix: `precompileFade` compiled the dithered clones of a mesh's own `customDepthMaterial` /
  `customDistanceMaterial` without the side and alpha test that three.js copies into them from the mesh's
  material, so the first fade of such a mesh still compiled a shadow program.
- **Breaking:** `Hlod.frustumCulling` is off by default (like `InstancedLod`): with it on, nodes outside the view show
  nothing and so cast no shadows into it. Set it to `true` for the previous behavior. Nodes entering or leaving the
  view now switch at once instead of fading in at the edge of the screen.
- Fade clones read every property from their original material, so changing a material later (a highlight color,
  `wireframe`, a map, a new `clippingPlanes` array) also shows while fading; `fadeMaterialCache.dispose()` is no
  longer needed after such changes.
- With an orthographic camera, `AutoLod`, `InstancedLod`, `BatchedLod` and `Hlod` select by the on-screen error,
  which depends on the zoom and the height of the view, not on the camera's distance (it was the distance divided
  by the zoom, like `THREE.LOD`).
- `Hlod.sourceOf(original)` gives the input mesh an original mesh (e.g. a raycast hit) was cloned from.
- `buildLod` (unless `inPlace`), `buildHlod` and `importHlod` no longer throw on `userData` that JSON cannot copy
  (circular references): the clone shares it.
- `fadeMaterialCache` holds the original materials weakly: materials dropped without `dispose()` no longer stay in
  memory with their clones.
- When one job of `buildLodAsync` / `buildHlod` fails, the other jobs of the build are cancelled. A worker request
  or response that cannot be deserialized (`messageerror`) now fails its job instead of leaving it pending, and so
  does a job that cannot be split over workers. `WorkerLike` has an optional `onmessageerror`.
- `AutoLod.update` does nothing while the shown level stays the same and nothing fades: it no longer visits the hidden
  levels (and their meshes) or allocates in every frame.

## 0.3.0

See [Migrating to 0.3](docs/guide/migration.md#from-0-2-to-0-3) for the breaking changes, with before / after code.

- **Breaking:** public API names made consistent:
  - `HlodBuildResult` → `BuildHlodResult`, `HlodBuildStats` → `BuildHlodStats` (like `BuildLodResult` /
    `BuildLodStats`), `HlodDataOptions` → `ExportHlodOptions` (`ImportHlodOptions` no longer extends it).
  - `BuildLodOptions.instances` → `convertInstances`.
  - `InstancedLod.source` is `readonly`.
  - `CoreSimplifyOptions` and `PrepareOptions` are no longer exported (use `SimplifyOptions`).
  - `three-auto-lod/webgpu` no longer exports the internal `FADE_PROPERTY` and `fadeSourceOf`.
- **Breaking:** builders only accept the simplification options that apply. `BuildHlodOptions` takes
  `normalWeight`, `colorWeight` and `prune`; `maxError`, `lockBorder` and `lockPositions` were accepted but
  overridden for every proxy (`maxError`, `lockPositions`) or not meant for HLOD (`lockBorder`, which also
  reached the workers). `BuildLodOptions` no longer takes `lockPositions` (one array for the whole scene).
- **Breaking:** build statistics reshaped:
  - `BuildLodStats.levelTriangles[i]` → `levels[i].triangles`.
  - `BuildHlodStats`: `meshes` now counts every mesh found and `hlodMeshes` the meshes placed;
    `skippedMeshes` → `skipped` (per `SkipReason`, like mesh LoD; new reason `invisible`);
    `trianglesPerDepth`, `drawCallsPerDepth`, `atlasDrawCallsPerDepth`, `texturedDrawCallsPerDepth` →
    `depths[d]` (`HlodDepthStats`: `triangles`, `drawCalls.baked` / `.atlas` / `.textured`);
    `bakedMaterials`, `bakedTexturedMaterials`, `textureLimitedNodes` → `bake.materials`,
    `bake.texturedMaterials`, `bake.textureLimitedNodes`; `atlasTextures`, `atlasTileSize` →
    `atlas.textures`, `atlas.tileSize`. The saved data format is unchanged.
  - `HlodSelection`: `proxiesPerDepth`, `bakedProxies`, `atlasProxies` → `depths[d]`
    (`HlodSelectionDepth`: `proxies`, `baked`, `atlas`).
- **Breaking:** fewer cross-fade exports: `FadeMaterialCache` is exported as a type only (use the shared
  `fadeMaterialCache`), and `FadeMode`, `FadeSpec` and `NodeFadeApplier` are no longer exported from the main entry
  (`three-auto-lod/webgpu` exports `FadeSpec` for `fadeMaskNode`). The fade uniform in the injected GLSL is
  `uLodFade` (was `hlodFade`).
- **Breaking:** the hysteresis of `InstancedLod` / `BatchedLod` constructors and of `AutoLod.addErrorLevel`
  defaults to 0.1 like `buildLod` (was 0).
- Before `updateLodThresholds` is called, `AutoLod`, `InstancedLod` and `BatchedLod` switch at distances for a 50°
  fov, a 1080 px high viewport and a 2 px error (they used the error itself as the distance, so a forgotten call
  showed the coarsest level from almost any distance). `updateLodThresholds`'s `pixelError` defaults to 2.

- `precompileFade` also compiles each level's own material and the plain shadow materials three.js
  draws non-fading shadows with, so levels and HLOD proxies that were not drawn yet no longer
  compile a program on their first fade (test scene, r170 and r187: LoD 12 → 13 and HLOD 16 → 17
  programs before, none added now). `PrecompileFadeResult` gains `baseMaterials` and
  `baseShadowMaterials`. Dithered shadow materials use the same depth packing as three.js
  (`RGBADepthPacking` before r182).
- `buildHlod` and `importHlod` clone the original meshes about 25% faster: the clones are
  constructed with the original's geometry and material instead of a throwaway default pair
  (35,299 meshes: 134–159 → 98–116 ms; 141,200 meshes: 522–605 → 385–562 ms). Importing the
  generated 200x200 city with a shared pool: 2.32–2.35 → 1.94–2.11 s.
- `importHlod` decompresses the proxies in Web Workers (`ImportHlodOptions`: `pool` to reuse a
  `SimplifyWorkerPool`, `workers: false` to stay on the main thread). Without `Worker`, or when a
  worker fails, it decompresses on the main thread as before. Without `pool`, a temporary pool is
  created only for data with more than 2 MB of proxies. The 100x100 city (35,299 meshes) imports
  in 0.5–0.65 s instead of 0.9–1.0 s, with about 0.45 s on the main thread instead of 0.9 s.
  At most two chunks per worker are in flight. While other jobs (e.g. a build) wait in the pool's
  queue or hold all of its workers, no chunk is sent, and chunks still queued when needed are
  decoded on the main thread instead of waited for (100x100 city while the same pool builds it:
  1.13–1.29 s, against 1.34–1.52 s on the main thread only).

- HLOD proxies keep `uv`, `uv1` and `normal` when any merged mesh has them. They were dropped
  for the whole proxy when one mesh lacked them (e.g. an untextured backdrop), so every textured
  material left in the proxy sampled a single texel; `uv1` was always dropped. Missing UVs are
  zero (what three.js reads for a missing attribute) and missing normals are computed.
- HLOD: a node whose simplification removes everything (every object smaller than the node's
  error budget) gets no proxy (`proxy: null`), and neither do its ancestors; selection goes down
  to its children. The generated 200x200 city had an empty root proxy, so the city vanished from
  far away. Saved data round-trips such nodes.
- `Hlod` no longer recomputes the world matrices of its originals and proxies in every frame;
  they are updated only when the `Hlod`'s own world matrix changes. 200x200 city (234,042
  meshes): 49 → 2.3 ms per frame (frames 65–69 → 11.6–14.6 ms); 100x100 city: 16.5 ms saved.
  A child moved with `updateMatrix()` (which flags `matrixWorldNeedsUpdate`) is still updated.
- `buildHlod` and `importHlod` collect the input meshes in slices (200x200 city: a 178 ms Long
  Task → 53–67 ms).
- `InstancedLod` skips the selection while the camera position (in its local space), the
  instances and the thresholds do not change, and nothing fades. 1,000,000 instances: 10 ms →
  0 per `update` while the camera is still or rotates.
- Examples: load KTX2 (Basis Universal) textures.
- Docs: measurements of materials that cannot be baked, a 200x200 city and 1,000,000
  instances; limitations updated.

## 0.2.0

- **Breaking:** `exportLod`, `importLod`, `exportHlod` and `importHlod` are asynchronous and
  return a `Promise` (`await` them). They accept `{ signal }` (an `AbortSignal`) to cancel them
  (`ExportLodOptions`, `HlodDataOptions`; `ImportLodOptions.signal`). Importing no longer blocks
  the main thread: the 100x100 city (35,299 meshes) took one 0.3–0.5 s task, it now takes
  1.15 s in short tasks (longest Long Task 494 → ≤ 51 ms).
- **Breaking:** the saved data format version is 3; data saved by 0.1.0 (version 2) is rejected
  (build again). Vertices and indices are compressed with the meshoptimizer codecs, and HLOD
  proxy positions and UVs are quantized to a grid far finer than the proxy error. Saved data of
  the generated 100x100 city: 511 → 108 MB (gzipped 101 → 44 MB); 40x40 city: 75 → 15.5 MB;
  Sponza: 11.3 → 4.3 MB; mesh LoD sample: 8.7 → 3.0 MB. Mesh LoD data stays lossless.
- Fixes for three r170 (the oldest supported release), now tested in CI together with the latest
  three: `AutoLod.dispose()` and `Hlod.dispose()` threw (`Object3D.dispose` does not exist in
  r170), `buildLod` lost the instance colors of a `BatchedMesh` (r170's `BatchedMesh.copy`
  drops them when cloning), and HLOD atlas proxies on `WebGPURenderer` failed to compile
  (`setInterpolation` does not exist in r170).
- Raycasting `AutoLod` and `Hlod` reports each hit once against the original shape. `AutoLod`
  used to hit every level (and the level chosen by distance twice), and `Hlod` hit hidden
  proxies and originals at every depth. Hits now have `object` set to the level 0 mesh /
  original mesh.
- Cross-fade: moving clipping planes now also applies to fading meshes. The fade clones copied
  the planes of `material.clippingPlanes` when created, so a mesh was clipped at the old position
  while it faded.
- `InstancedLod.frustumCulling` (default off): draws only the instances in view, recomputing the
  drawn set lazily with a margin (`cullingMargin`) so a moving camera does not rewrite the
  instance buffers every frame; `culledCount`. With 100 K instances viewed from inside the field,
  the triangles drawn went from 39.5 M to 9.5 M and the frame time from 14 ms to 4.7 ms.
- `enableWebGPU()` (`three-auto-lod/webgpu`): enables the cross-fades and the HLOD texture atlas
  on `WebGPURenderer`. Atlas proxies used to show only the textures' average colors on WebGPU;
  they now sample the atlas through a TSL `colorNode`. HLOD is now tested on WebGPU.
- WebGPU: `AutoLod`, `InstancedLod` and `BatchedLod` ignore the `update(camera)` calls that
  `WebGPURenderer` makes in the shadow pass with the light's camera (levels were chosen for the
  light, and fades started from it).
- WebGPU: fading with shadows on no longer throws in `NodeUniformsGroup` (the shadow pass read the
  fade from the renderer's shadow material; it now reads it from the mesh's fade clone).
- `NodeFadeApplier` receives the source material as a third argument.
- HLOD: transmissive (glass) `MeshPhysicalMaterial`s are no longer baked as opaque colors.
- HLOD: `MeshPhongMaterial` / `MeshLambertMaterial` (made by the OBJ and FBX loaders) are baked
  (and put in the atlas) instead of keeping one draw call each.
- HLOD: building a very large scene no longer blocks the main thread for long (100x100 city,
  35,299 meshes: longest Long Task 435 → 50 ms).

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
- `InstancedMesh` and `BatchedMesh` LoD (`instances` option, default on): `InstancedLod` chooses
  the level per instance and draws one `InstancedMesh` per level, cross-fading per instance (a
  per-instance fade attribute, one shared clone per material); `BatchedLod` adds the levels to a
  new `BatchedMesh` and switches each instance's geometry id (no fade). Both keep instance ids and
  are included in `updateLodThresholds`, `exportLod` / `importLod` and `precompileFade`.
- `WebGPURenderer` support: LoD switching works as is; `enableWebGPUFade()` from the new
  `three-auto-lod/webgpu` subpath adds the cross-fade dither as a TSL `maskNode` (shadows
  included). `precompileFade` accepts a `WebGPURenderer`.
- The saved data format version is 2.
- Documentation site (VitePress 2 alpha, `docs/`) with guides, algorithm notes and the examples.
- Tested with three r170 and r187, Vite 8 and webpack 5, and on Sponza (glTF Sample Assets).
