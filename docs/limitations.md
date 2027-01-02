# Limitations

## General

- On `WebGPURenderer`, mesh LoD, HLOD (including the atlas proxies) and cross-fades are tested
  after `enableWebGPU()` ([WebGPU](/guide/webgpu)). On WebGPU, `precompileFade` does not handle
  shadow materials.
- One selection per object: `AutoLod`, `InstancedLod` and `BatchedLod` select for the camera of each
  `renderer.render` call (like `THREE.LOD`), and `Hlod` for the camera passed to `update`. When one frame renders
  several views (split screen, a minimap, a reflection), the selections alternate and cross-fades keep restarting.
  Select for one camera: set `autoUpdate = false` on the mesh LoD objects and call `update(mainCamera)` before
  rendering, and call `hlod.update` with the main camera only.
- A `BatchedMesh` LoD switches instantly (no fade). A `BatchedMesh` with deleted geometries or a
  material array is skipped.
- An `InstancedLod` keeps a matrix (and color) buffer per level sized to the instances that show it (about the
  instance count in all, up to twice it while many instances fade), so a level that gets many more instances
  replaces its `InstancedMesh` (`levels[i].object`). While the camera moves, each frame
  checks only the instances near a switch, but every instance is selected again from time to
  time (about 13 ms for 1,000,000 instances, every few hundred frames at walking speed) and
  whenever the instances, the thresholds or the camera zoom change.
- `InstancedLod` draws every instance unless `frustumCulling` is on. Culling uses the camera passed
  to `update` (the last one rendered), so with it on, instances outside the view cast no shadows.
- `SkinnedMesh` and meshes with morph targets get mesh LoD but are excluded from HLOD, and an `InstancedMesh` with morph
  targets is excluded from both. Their errors are estimated in a few poses (joints bent by 45°, each morph target
  at 1): extreme poses or influences can deviate more. Bones and animations cost the same at every level.
  `InstancedMesh` and `BatchedMesh` get mesh LoD, but are excluded from HLOD.
- The error is geometric, so shading degradation tends to be underestimated. Start tuning `pixelError` at 1–2 px.
- While in 0.x, the API may change in minor versions.

## Saved data

- `importLod` / `importHlod` need the same model as when the data was saved (matched by traversal order, vertex
  and triangle counts; a mismatch rejects).
- The format of saved data may change with library updates (old data rejects; build again).
- HLOD proxy positions are kept on a grid of at most 1/32 of the proxy error (1/4 for proxies that are large
  compared with their error, to fit 16 bits; with `quantizeProxies`, already
  when built, so the imported positions are the built ones). Without `quantizeProxies`, and for UVs outside
  [-1, 1] (a grid of 2⁻¹²), the saved values have less precision than the built ones (see
  [Saved data format](/logic/saved-data)): far below a pixel where the proxies are shown. Mesh LoD data is lossless.
- HLOD data is still large for very large scenes (generated 100x100 city: 64 MB, 37 MB gzipped; 200x200
  city: 260 MB). Importing decompresses the proxies in workers: 0.57–0.59 s in total for the 100x100 city
  (0.79–0.87 s on the main thread only), 2.7–3.2 s for the 200x200 city. Exporting takes 2.3 s for the
  100x100 city and about 9 s for the 200x200 city, in short tasks.

## HLOD

- On `WebGPURenderer`, proxies keep Float32 positions before three r185 and Float32 UVs before r188 (`quantizeProxies`
  does not pack them): the renderer cannot draw 16-bit ones. Use r188 or later for the smaller proxies.
- On `WebGPURenderer` (r171+), a `ClippingGroup` inside the HLOD input has no effect (originals and
  proxies are placed directly under the `Hlod`); put the whole `Hlod` into a `ClippingGroup`.
- Gaps at node borders are prevented by locking border vertices at **exactly the same position** as a vertex of a
  mesh in another node. Surfaces that touch slightly apart can still show gaps.
- Translucent, transmissive (glass), double-sided, alpha-tested, emissive (including an emissive map), unlit
  (`MeshBasicMaterial` and the like) and compressed-texture (KTX2) materials cannot be baked, and keep one draw
  call per material even inside a proxy. Clearcoat, sheen and the like of a bakeable `MeshPhysicalMaterial` are
  dropped by baking.
  `MeshPhongMaterial` / `MeshLambertMaterial` are baked, but drawn with the standard (PBR) proxy material. Textures with a transform or a second UV set, and non-sRGB textures, are not put
  in the atlas and keep their draw call in the atlas proxy too.
- Baked proxies lose per-material differences in roughness / metalness (including the detail of their maps), texture
  detail, and the detail of normal maps and the like.
- The proxy error is geometric. In alpha-tested (cut-out) materials, the pattern of the holes moves with the
  simplified surface and reveals what is behind it, which the error does not count (glTF TransmissionTest: the
  masked spheres differ in 43–47% of their pixels where the root proxy is used).
- Many objects that are each smaller than a node's error budget (for example the buildings of a city seen from
  far away) are removed by the simplification, although together they are visible. When nothing would remain,
  the node gets no proxy and its children are drawn instead (the root of the generated 200x200 city).
- Proxies have buffers of their own (the originals often share geometry): the generated 200x200 city (141,200
  meshes, 45.8 M triangles from 5 geometries) has 21.6 M proxy triangles, 0.79 GB of proxy buffers.
- With `frustumCulling` on, nodes outside the camera's view show nothing, so they cast no shadows into it (it is
  off by default).
- While the camera moves, selection walks every node (proportional to the node count). It is not redone while the
  view is still.

## Cross-fade

- Both the old and the new are drawn while fading, so draw calls increase temporarily.
- `precompileFade` approximates the vertex layout, so a missed variant is compiled on its first fade.
- With `VSMShadowMap`, if nothing is drawn in the shadow map behind a shadow caster, its shadow mostly disappears while fading.
