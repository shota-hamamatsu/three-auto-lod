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
- HLOD data keeps the proxies' vertex attributes as Float32, so it is large (about 1/5 with gzip).

## HLOD

- Proxies of neighboring nodes are simplified independently, so splitting a **continuous surface** such as
  terrain can leave gaps at the borders (not a problem for collections of separate objects such as a city).
- Translucent, double-sided, emissive and compressed-texture materials cannot be baked, and keep one draw call
  per material even inside a proxy.
- Baked proxies lose per-material differences in roughness / metalness, and texture detail.
- Merging runs on the main thread (split per node). A huge leaf can still make a long task.
- Selection walks every node each frame (proportional to the node count).

## Cross-fade

- Both the old and the new are drawn while fading, so draw calls increase temporarily.
- After changing an original material, call `fadeMaterialCache.dispose()`.
- `precompileFade` approximates the vertex layout, so a missed variant is compiled on its first fade.
- With `VSMShadowMap`, if nothing is drawn in the shadow map behind a shadow caster, its shadow mostly disappears while fading.
