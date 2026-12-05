# Migrating to 0.3

0.3 makes the public API consistent before it settles. Most changes are renames that the TypeScript
compiler points out; a few change defaults or behavior without a type error (see
[Behavior changes](#behavior-changes)). The saved data format is the same as 0.2: data exported with
0.2 imports in 0.3 without rebuilding.

## Checklist

1. Rename the types and options in [Renamed types and options](#renamed-types-and-options).
2. Update code that reads build statistics or `Hlod.selection`
   ([Statistics](#statistics)).
3. Remove simplification options that a builder no longer accepts
   ([Builder options](#builder-options)).
4. Replace imports that are no longer exported ([Removed exports](#removed-exports)).
5. Check the [behavior changes](#behavior-changes): hysteresis defaults, the switch distances before
   `updateLodThresholds`, and the GLSL fade uniform.

## Renamed types and options

| 0.2                              | 0.3                                                         |
| -------------------------------- | ----------------------------------------------------------- |
| `HlodBuildResult`                | `BuildHlodResult`                                           |
| `HlodBuildStats`                 | `BuildHlodStats`                                            |
| `HlodDataOptions` (export)       | `ExportHlodOptions`                                         |
| `HlodDataOptions` (import)       | `ImportHlodOptions` (no longer extends `ExportHlodOptions`) |
| `BuildLodOptions.instances`      | `BuildLodOptions.convertInstances`                          |
| `InstancedLod.source` (writable) | `InstancedLod.source` is `readonly`                         |

```ts
// 0.2
const result = await buildLodAsync(root, { pool, instances: true });
// 0.3
const result = await buildLodAsync(root, { pool, convertInstances: true });
```

## Statistics

### `BuildLodStats`

```ts
// 0.2
stats.levelTriangles[i];
// 0.3
stats.levels[i].triangles;
```

### `BuildHlodStats`

| 0.2                            | 0.3                                                     |
| ------------------------------ | ------------------------------------------------------- |
| `meshes` (meshes placed)       | `hlodMeshes`; `meshes` now counts every mesh found      |
| `skippedMeshes`                | `skipped` (`Record<SkipReason, number>`, like mesh LoD) |
| `trianglesPerDepth[d]`         | `depths[d].triangles`                                   |
| `drawCallsPerDepth[d]`         | `depths[d].drawCalls.baked`                             |
| `atlasDrawCallsPerDepth[d]`    | `depths[d].drawCalls.atlas`                             |
| `texturedDrawCallsPerDepth[d]` | `depths[d].drawCalls.textured`                          |
| `bakedMaterials`               | `bake.materials`                                        |
| `bakedTexturedMaterials`       | `bake.texturedMaterials`                                |
| `textureLimitedNodes`          | `bake.textureLimitedNodes`                              |
| `atlasTextures`                | `atlas.textures`                                        |
| `atlasTileSize`                | `atlas.tileSize`                                        |

`skipped` has a new reason, `invisible`. The total of skipped meshes is
`Object.values(stats.skipped).reduce((a, b) => a + b, 0)`.

```ts
// 0.2
console.log(stats.meshes, stats.drawCallsPerDepth[0], stats.atlasTextures);
// 0.3
console.log(stats.hlodMeshes, stats.depths[0]?.drawCalls.baked, stats.atlas.textures);
```

### `HlodSelection` (`Hlod.selection`)

| 0.2                  | 0.3                 |
| -------------------- | ------------------- |
| `proxiesPerDepth[d]` | `depths[d].proxies` |
| `bakedProxies[d]`    | `depths[d].baked`   |
| `atlasProxies[d]`    | `depths[d].atlas`   |

The new types are `HlodDepthStats` and `HlodSelectionDepth`.

## Builder options

Builders accept only the simplification options that apply to them.

- `BuildHlodOptions` takes `normalWeight`, `colorWeight` and `prune`. Remove `maxError`,
  `lockBorder` and `lockPositions`: in 0.2 they were overridden for every proxy (`maxError`,
  `lockPositions`) or should not have applied to HLOD (`lockBorder`), so removing them does not change
  the result.
- `BuildLodOptions` no longer takes `lockPositions` (it was one array for the whole scene). To lock
  vertices of one mesh, simplify it yourself with `simplifyGeometry` and its `lockPositions`.

## Removed exports

| 0.2 export                                                | 0.3                                                                                        |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `CoreSimplifyOptions`, `PrepareOptions`                   | Use `SimplifyOptions`                                                                      |
| `FadeMaterialCache` (class)                               | Type only. Use the shared `fadeMaterialCache` instead of `new`                             |
| `FadeMode`, `FadeSpec`, `NodeFadeApplier`                 | Removed from the main entry; `three-auto-lod/webgpu` exports `FadeSpec` for `fadeMaskNode` |
| `FADE_PROPERTY`, `fadeSourceOf` (`three-auto-lod/webgpu`) | Removed (internal)                                                                         |

`SkipReason` is still exported from the main entry.

## Behavior changes

These do not cause type errors, so check them by hand.

- **Hysteresis default.** The `hysteresis` argument of the `InstancedLod` and `BatchedLod`
  constructors and of `AutoLod.addErrorLevel` defaults to `0.1`, like `buildLod` (it was `0`). Pass
  `0` to keep the old behavior.
- **Switch distances before `updateLodThresholds`.** Until `updateLodThresholds` is called,
  `AutoLod`, `InstancedLod` and `BatchedLod` switch at the distances for a 50° fov, a 1080 px high
  viewport and a 2 px error. In 0.2 they used the error itself as the distance, so the coarsest level
  showed from almost any distance. Calling `updateLodThresholds` (as before) is still recommended;
  its `pixelError` now defaults to `2`.
- **GLSL fade uniform.** The uniform injected into faded materials is `uLodFade` (was `hlodFade`).
  This matters only if your own `onBeforeCompile` reads it.

See the [CHANGELOG](https://github.com/shota-hamamatsu/three-auto-lod/blob/main/CHANGELOG.md) for
the new features and fixes in 0.3.
