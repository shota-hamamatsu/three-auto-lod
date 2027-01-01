# Roadmap

This is a plan, not a promise. Priorities may change with feedback.

What each release contains is in the [CHANGELOG](CHANGELOG.md); this page only lists what is
planned. Measurements are in the [performance page](docs/logic/performance.md) and current
limitations in [limitations](docs/limitations.md).

## Goal of 1.0

1.0 means **a frozen API that can be used with confidence on real models**. New approaches (stage C,
cluster LoD) are not required for 1.0.

## Released

| Version | Date       | Theme                                                                                   |
| ------- | ---------- | --------------------------------------------------------------------------------------- |
| 0.1.0   | 2026-12-04 | First release: mesh LoD, HLOD, cross-fades, saved build results, WebGPU                 |
| 0.2.0   | 2026-12-05 | Real models: async and compressed saved data, three r170 in CI, HLOD on WebGPU          |
| 0.3.0   | 2026-12-06 | Public API review (breaking, [migration guide](docs/guide/migration.md)), larger scenes |
| 0.4.0   | 2026-12-16 | Scale: smaller saved data and proxies, `InstancedLod` while the camera moves            |

The public API review planned for 0.9 (names, option defaults, the shape of `stats`, a migration
guide) was done in 0.3.0, and both ends of the supported three.js range are tested in CI since
0.2.0.

## Next

### 0.5: Animated models, feedback and what is left of the scale problems

Done: mesh LoD for skinned meshes and morph targets, with errors measured in poses.

0.4.0 fixed the scale problems found in 0.3 (the saved data header, proxy memory, `InstancedLod`
while the camera moves), and since then the `InstancedLod` level buffers fit their instances (see
the [CHANGELOG](CHANGELOG.md)), and opening or exporting the saved data no longer has a Long Task (the HLOD
nodes moved out of the JSON header). What is still open for very large scenes (see
[limitations](docs/limitations.md)):

- HLOD data is still large for very large scenes, although welding the merged vertices made it much
  smaller (200x200 city: 401 → 260 MB saved, 1.45 → 0.79 GB of proxy buffers).

And as before:

- Keep testing on real models, fix what they find and add the results to the measurements.
- Act on feedback from the releases.

### 0.9: Preparing to freeze the API

- A last API review with the feedback since 0.4: what to deprecate, with a migration guide for
  any breaking change.
- Confirm the supported range of three.js.

### 1.0

- Freeze the 0.9 API and manage breaking changes with semver.
- Bring the documentation (Japanese and English), measurements and limitations up to date.

## After 1.0

- Stage C: cluster LoD (Nanite-like, WebGPU).
- Export to 3D Tiles (for very large scenes).
- Selection that is not proportional to the node count while the camera moves.

## Priorities

After 0.4.0, the most impactful item is acting on feedback from real models; the remaining scale
problems above come next. How far to go with WebGPU (HLOD, stage C) depends on how far three.js
itself moves to WebGPU, so it stays flexible.
