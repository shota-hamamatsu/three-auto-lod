# Limitations

## General

- On `WebGPURenderer`, mesh LoD, HLOD (including the atlas proxies) and cross-fades are tested
  after `enableWebGPU()` ([WebGPU](/guide/webgpu)). On WebGPU, `precompileFade` does not handle
  shadow materials.
- A `BatchedMesh` LoD switches instantly (no fade). A `BatchedMesh` with deleted geometries or a
  material array is skipped.
- An `InstancedLod` keeps a matrix (and color) buffer of the full instance count per level, and
  its selection visits every instance each frame (proportional to the instance count; about
  1.6 ms for 100,000 instances).
- `InstancedLod` draws every instance unless `frustumCulling` is on. Culling uses the camera passed
  to `update` (the last one rendered), so with it on, instances outside the view cast no shadows.
- `SkinnedMesh` and meshes with morph targets are excluded from LoD / HLOD (left as they are).
  `InstancedMesh` and `BatchedMesh` get mesh LoD, but are excluded from HLOD.
- The error is geometric, so shading degradation tends to be underestimated. Start tuning `pixelError` at 1–2 px.
- While in 0.x, the API may change in minor versions.

## Saved data

- `importLod` / `importHlod` need the same model as when the data was saved (matched by traversal order, vertex
  and triangle counts; a mismatch throws).
- The format of saved data may change with library updates (old data throws; build again).
- HLOD data keeps the proxies' positions and UVs as Float32, so it is large (66 MB for the generated 40x40 city,
  511 MB for the 100x100 one). It compresses well (gzip, for example).
- `importHlod` runs synchronously: the 100x100 city (35,299 meshes) blocks the main thread for about 0.4 s.

## HLOD

- On `WebGPURenderer` (r171+), a `ClippingGroup` inside the HLOD input has no effect (originals and
  proxies are placed directly under the `Hlod`); put the whole `Hlod` into a `ClippingGroup`.
- Gaps at node borders are prevented by locking border vertices at **exactly the same position** as a vertex of a
  mesh in another node. Surfaces that touch slightly apart can still show gaps.
- Translucent, transmissive (glass), double-sided, emissive, unlit (`MeshBasicMaterial` and the like) and
  compressed-texture materials cannot be baked, and keep one draw call per material even inside a proxy.
  `MeshPhongMaterial` / `MeshLambertMaterial` are baked, but drawn with the standard (PBR) proxy material. Textures with a transform or a second UV set, and non-sRGB textures, are not put
  in the atlas and keep their draw call in the atlas proxy too.
- Baked proxies lose per-material differences in roughness / metalness (including the detail of their maps), texture
  detail, and the detail of normal maps and the like.
- While the camera moves, selection walks every node (proportional to the node count). It is not redone while the
  view is still.

## Cross-fade

- Both the old and the new are drawn while fading, so draw calls increase temporarily.
- After changing an original material, call `fadeMaterialCache.dispose()` (moving its clipping planes does not
  need it).
- `precompileFade` approximates the vertex layout, so a missed variant is compiled on its first fade.
- With `VSMShadowMap`, if nothing is drawn in the shadow map behind a shadow caster, its shadow mostly disappears while fading.
