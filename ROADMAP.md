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
  analysis of HLOD.
- Push to GitHub, enable Pages and CI, then `npm publish`, and start collecting feedback.

### 0.2: Fewer HLOD limitations

- Texture atlases, so textured materials also become one draw call (fewer unbakeable materials).
- Gaps at node borders on continuous surfaces such as terrain (lock border vertices or stitch seams).
- Selection that is not proportional to the node count (for example, updating only what changed).
- Merging in workers, so huge leaves do not cause Long Tasks.
- Smaller saved HLOD data and proxies (quantized normals / colors, or meshopt compression).

### 0.3: Wider coverage

- LoD for `InstancedMesh` / `BatchedMesh` (selecting a level per instance).
- Running on `WebGPURenderer`: at least LoD switching and a mode without fading. Decide on fading after
  checking how much work a TSL version is.

### 0.9: Preparing to freeze the API

- Review the public API: names, option defaults, the shape of `stats`.
- Decide what to deprecate and write a migration guide.
- Decide the supported range of three.js and test both ends (the minimum and the latest) in CI.

### 1.0

- Freeze the 0.9 API and manage breaking changes with semver.
- Bring the documentation (Japanese and English), measurements and limitations up to date.

## After 1.0

- Stage C: cluster LoD (Nanite-like, WebGPU).
- Export to 3D Tiles (for very large scenes).

## Priorities

After 0.1.0, the most impactful items are **texture atlases** (draw calls of textured scenes such
as Sponza only halve today) and testing on more real models. The timing of WebGPU support depends
on how far three.js itself moves to WebGPU, so it stays flexible.
