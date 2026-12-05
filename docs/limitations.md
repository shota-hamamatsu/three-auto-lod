# Limitations

## General

- On `WebGPURenderer`, mesh LoD, HLOD (including the atlas proxies) and cross-fades are tested
  after `enableWebGPU()` ([WebGPU](/guide/webgpu)). On WebGPU, `precompileFade` does not handle
  shadow materials.
- A `BatchedMesh` LoD switches instantly (no fade). A `BatchedMesh` with deleted geometries or a
  material array is skipped.
- An `InstancedLod` keeps a matrix (and color) buffer of the full instance count per level
  (1,000,000 instances with 4 levels: about 345 MB more). While the camera position changes,
  its selection visits every instance (proportional to the instance count; 100,000 instances:
  2–4 ms, 1,000,000: about 35 ms per frame including rewriting the instance buffers). It is
  skipped while the camera position, the instances and the thresholds stay the same (also while
  the camera only rotates).
- `InstancedLod` draws every instance unless `frustumCulling` is on. Culling uses the camera passed
  to `update` (the last one rendered), so with it on, instances outside the view cast no shadows.
- `SkinnedMesh` and meshes with morph targets are excluded from LoD / HLOD (left as they are).
  `InstancedMesh` and `BatchedMesh` get mesh LoD, but are excluded from HLOD.
- The error is geometric, so shading degradation tends to be underestimated. Start tuning `pixelError` at 1–2 px.
- While in 0.x, the API may change in minor versions.

## Saved data

- `importLod` / `importHlod` need the same model as when the data was saved (matched by traversal order, vertex
  and triangle counts; a mismatch rejects).
- The format of saved data may change with library updates (old data rejects; build again).
- HLOD proxy positions and UVs are saved with less precision than when built (a grid of at most 1/32 of the proxy
  error, and 2⁻¹² for UVs; see [Saved data format](/logic/saved-data)). The difference is far below a pixel where
  the proxies are shown, but the imported proxies are not bit-identical to the built ones. Mesh LoD data is lossless.
- HLOD data is still large for very large scenes (generated 100x100 city: 108 MB, 44 MB gzipped; 200x200
  city: 435 MB). Importing decompresses the proxies in workers: 0.5–0.65 s in total for the 100x100 city
  (0.9–1.0 s on the main thread only), 2.9–3.6 s for the 200x200 city. Exporting takes 4.7 s for the
  100x100 city and 19 s for the 200x200 city, in short tasks.
- The header of the data (nodes, array list) is JSON, written and parsed in one task: 47 MB for the 200x200
  city (32,767 nodes), so its export and import each have a Long Task of about 170–270 ms (the 100x100 city
  stays at about 50 ms).

## HLOD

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
  meshes, 45.8 M triangles from 5 geometries) has 35.7 M proxy triangles, 2.0 GB of proxy buffers.
- While the camera moves, selection walks every node (proportional to the node count). It is not redone while the
  view is still.

## Cross-fade

- Both the old and the new are drawn while fading, so draw calls increase temporarily.
- After changing an original material, call `fadeMaterialCache.dispose()` (moving its clipping planes does not
  need it).
- `precompileFade` approximates the vertex layout, so a missed variant is compiled on its first fade.
- With `VSMShadowMap`, if nothing is drawn in the shadow map behind a shadow caster, its shadow mostly disappears while fading.
