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

The public API review planned for 0.9 (names, option defaults, the shape of `stats`, a migration
guide) was done in 0.3.0, and both ends of the supported three.js range are tested in CI since
0.2.0.

## Next

### 0.4: Remaining scale problems and feedback

Found while testing a 200x200 city (141,200 meshes) and 1,000,000 instances in 0.3:

- The JSON header of saved data (47 MB for the 200x200 city, Long Tasks of 170–270 ms) needs a
  format change.
- Proxy memory (2.0 GB for the 200x200 city).
- `InstancedLod` selection while the camera moves is proportional to the instance count (35 ms for
  1,000,000).

And as before:

- Keep testing on real models, fix what they find and add the results to the measurements.
- Act on feedback from the releases.

### 0.9: Preparing to freeze the API

- A last API review with the feedback since 0.3: what to deprecate, with a migration guide for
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

After 0.3.0, the most impactful items are the scale problems above and acting on feedback. How far
to go with WebGPU (HLOD, stage C) depends on how far three.js itself moves to WebGPU, so it stays
flexible.
