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
- Push to GitHub, enable Pages and CI, then `npm publish`, and start collecting feedback.

### 0.2: Wider coverage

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
- Smaller saved data with meshopt compression; selection that is not proportional to the node
  count while the camera moves.

## Priorities

After 0.1.0, the most impactful item is testing on more real models (materials that cannot be
baked or put in the atlas, very large scenes). The timing of WebGPU support depends on how far
three.js itself moves to WebGPU, so it stays flexible.
