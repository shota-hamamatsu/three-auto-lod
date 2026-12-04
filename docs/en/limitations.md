# Limitations

## General

- Only `WebGLRenderer` is supported. WebGPU / TSL materials are not.
- `SkinnedMesh`, meshes with morph targets, `InstancedMesh` and `BatchedMesh` are excluded from LoD / HLOD
  (they are left as they are).
- The error is geometric, so shading degradation tends to be underestimated. Start tuning `pixelError` at 1–2 px.
- While in 0.x, the API may change in minor versions.

## Saved data

- `importLod` / `importHlod` need the same model as when the data was saved (matched by traversal order, vertex
  and triangle counts; a mismatch throws).
- The format of saved data may change with library updates (old data throws; build again).
- HLOD data keeps the proxies' positions and UVs as Float32, so it is large (66 MB for the generated city). It
  compresses well (gzip, for example).

## HLOD

- Gaps at node borders are prevented by locking border vertices at **exactly the same position** as a vertex of a
  mesh in another node. Surfaces that touch slightly apart can still show gaps.
- Translucent, double-sided, emissive and compressed-texture materials cannot be baked, and keep one draw call
  per material even inside a proxy. Textures with a transform or a second UV set, and non-sRGB textures, are not put
  in the atlas and keep their draw call in the atlas proxy too.
- Baked proxies lose per-material differences in roughness / metalness (including the detail of their maps), texture
  detail, and the detail of normal maps and the like.
- While the camera moves, selection walks every node (proportional to the node count). It is not redone while the
  view is still.

## Cross-fade

- Both the old and the new are drawn while fading, so draw calls increase temporarily.
- After changing an original material, call `fadeMaterialCache.dispose()`.
- `precompileFade` approximates the vertex layout, so a missed variant is compiled on its first fade.
- With `VSMShadowMap`, if nothing is drawn in the shadow map behind a shadow caster, its shadow mostly disappears while fading.
