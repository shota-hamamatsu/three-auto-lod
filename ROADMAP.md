# Roadmap

This is a plan, not a promise. Priorities may change with feedback.

## Goal of 1.0

1.0 means **a frozen API that can be used with confidence on real models**. New approaches (stage C,
cluster LoD) are not required for 1.0.

## Milestones

### 0.1.0: First release

- Mesh LoD, HLOD and cross-fades (see the CHANGELOG).
- **Saving and reusing build results** (`exportLod` / `importLod`, `exportHlod` / `importHlod`),
  so that a model does not have to be simplified again on every load.
- **Cancelling builds** with an `AbortSignal`.
- **Tested on a real model** (Sponza): this found and fixed a main-thread stall in the texture
  analysis of HLOD, and metallic-looking (black) baked proxies.
- **Fewer HLOD limitations** (planned for 0.2, done in 0.1.0): texture atlases, locked node
  borders, selection skipped while the view is unchanged, merging in workers, quantized proxies.
- **Wider coverage** (planned for 0.2, done in 0.1.0): LoD for `InstancedMesh` / `BatchedMesh`
  (a level per instance), and `WebGPURenderer` support including the cross-fade (TSL, via
  `three-auto-lod/webgpu`).
- Push to GitHub, enable Pages and CI, then `npm publish`, and start collecting feedback.

### 0.2.0: Real models (released 2026-12-05)

- **Tested on more real models and scenes**: ABeautifulGame and FlightHelmet (found glass baked
  as opaque, and Phong / Lambert materials of OBJ / FBX never baked), a 100x100 generated city
  (found main-thread stalls while building), 100,000 instances.
- **Per-instance culling** for `InstancedLod` (`frustumCulling`).
- **Saved data**: asynchronous import and export (no Long Task) and meshopt compression (100x100
  city: 511 → 108 MB). Breaking: the functions return Promises, and data saved by 0.1.0 must be
  built again.
- **HLOD on `WebGPURenderer`**: atlas proxies needed a TSL shader (`enableWebGPU()`).
- **three.js range**: the minimum (r170) and the latest are tested in CI, which found and fixed
  what r170 broke.

### 0.3: More real models and feedback

- Keep testing on real models (materials that cannot be baked or put in the atlas, very large
  scenes, many instances), fix what they find and add the results to the measurements.
- Done: decompress saved HLOD data in workers (100x100 city: 0.9–1.0 s → 0.5–0.65 s, main
  thread about 0.9 → 0.45 s). What remains on the main thread is mostly cloning the original
  meshes, now 25% shorter (35,299 meshes: about 137 → 105 ms; the `Object3D` constructor
  itself is most of the rest).
- Done: tried models with materials that cannot be baked (texture transforms, second UV,
  unlit, emissive, transmission, alpha test and blend, KTX2), a 200x200 city (141,200 meshes)
  and 1,000,000 instances. Fixed: proxies losing `uv` / `uv1` / `normal`, an empty root proxy,
  per-frame world-matrix updates of still meshes (49 ms in the 200x200 city), a 178 ms Long
  Task when collecting meshes, and `InstancedLod` selecting every instance while the camera is
  still. Results in the performance page.
- Open: the JSON header of saved data (47 MB for the 200x200 city, Long Tasks of 170–270 ms)
  needs a format change; proxy memory (2.0 GB for the 200x200 city); `InstancedLod` selection
  while the camera moves is proportional to the instance count (35 ms for 1,000,000).
- Act on feedback from the first releases.

### 0.9: Preparing to freeze the API

- Review the public API: names, option defaults, the shape of `stats`.
- Decide what to deprecate and write a migration guide.
- Confirm the supported range of three.js (both ends are tested in CI since 0.2.0).

### 1.0

- Freeze the 0.9 API and manage breaking changes with semver.
- Bring the documentation (Japanese and English), measurements and limitations up to date.

## After 1.0

- Stage C: cluster LoD (Nanite-like, WebGPU).
- Export to 3D Tiles (for very large scenes).
- Selection that is not proportional to the node count while the camera moves.

## Priorities

After 0.2.0, the most impactful items are testing on more real models and acting on feedback
(0.3). How far to go with WebGPU (HLOD, stage C) depends on how far three.js itself moves to
WebGPU, so it stays flexible.
