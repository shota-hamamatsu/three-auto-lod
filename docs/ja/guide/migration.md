# 0.3 への移行

0.3 では、API が固まる前に公開 API の名前と形を揃えました。ほとんどは名前の変更で、TypeScript のコンパイラが
該当箇所を指摘します。いくつかは型エラーにならずに既定値や挙動が変わります（[挙動の変更](#挙動の変更)）。
保存データの形式は 0.2 と同じで、0.2 で書き出したデータは作り直さずに 0.3 で読み込めます。

## チェックリスト

1. [名前が変わった型・オプション](#名前が変わった型・オプション) を置き換える。
2. ビルドの統計や `Hlod.selection` を読むコードを直す（[統計](#統計)）。
3. ビルダーが受け付けなくなった簡略化オプションを外す（[ビルダーのオプション](#ビルダーのオプション)）。
4. export されなくなったものの import を置き換える（[削除された export](#削除された-export)）。
5. [挙動の変更](#挙動の変更) を確認する: ヒステリシスの既定値、`updateLodThresholds` 前の切り替え距離、
   GLSL のフェード uniform。

## 名前が変わった型・オプション

| 0.2                                 | 0.3                                                           |
| ----------------------------------- | ------------------------------------------------------------- |
| `HlodBuildResult`                   | `BuildHlodResult`                                             |
| `HlodBuildStats`                    | `BuildHlodStats`                                              |
| `HlodDataOptions`（書き出し）       | `ExportHlodOptions`                                           |
| `HlodDataOptions`（読み込み）       | `ImportHlodOptions`（`ExportHlodOptions` を継承しなくなった） |
| `BuildLodOptions.instances`         | `BuildLodOptions.convertInstances`                            |
| `InstancedLod.source`（書き込み可） | `InstancedLod.source` は `readonly`                           |

```ts
// 0.2
const result = await buildLodAsync(root, { pool, instances: true });
// 0.3
const result = await buildLodAsync(root, { pool, convertInstances: true });
```

## 統計

### `BuildLodStats`

```ts
// 0.2
stats.levelTriangles[i];
// 0.3
stats.levels[i].triangles;
```

### `BuildHlodStats`

| 0.2                            | 0.3                                                            |
| ------------------------------ | -------------------------------------------------------------- |
| `meshes`（配置したメッシュ数） | `hlodMeshes`。`meshes` は見つかったすべてのメッシュの数に      |
| `skippedMeshes`                | `skipped`（`Record<SkipReason, number>`、メッシュ LoD と同じ） |
| `trianglesPerDepth[d]`         | `depths[d].triangles`                                          |
| `drawCallsPerDepth[d]`         | `depths[d].drawCalls.baked`                                    |
| `atlasDrawCallsPerDepth[d]`    | `depths[d].drawCalls.atlas`                                    |
| `texturedDrawCallsPerDepth[d]` | `depths[d].drawCalls.textured`                                 |
| `bakedMaterials`               | `bake.materials`                                               |
| `bakedTexturedMaterials`       | `bake.texturedMaterials`                                       |
| `textureLimitedNodes`          | `bake.textureLimitedNodes`                                     |
| `atlasTextures`                | `atlas.textures`                                               |
| `atlasTileSize`                | `atlas.tileSize`                                               |

`skipped` には新しい理由 `invisible` があります。スキップした合計は
`Object.values(stats.skipped).reduce((a, b) => a + b, 0)` です。

```ts
// 0.2
console.log(stats.meshes, stats.drawCallsPerDepth[0], stats.atlasTextures);
// 0.3
console.log(stats.hlodMeshes, stats.depths[0]?.drawCalls.baked, stats.atlas.textures);
```

### `HlodSelection`（`Hlod.selection`）

| 0.2                  | 0.3                 |
| -------------------- | ------------------- |
| `proxiesPerDepth[d]` | `depths[d].proxies` |
| `bakedProxies[d]`    | `depths[d].baked`   |
| `atlasProxies[d]`    | `depths[d].atlas`   |

新しい型は `HlodDepthStats` と `HlodSelectionDepth` です。

## ビルダーのオプション

ビルダーは、そのビルダーで効く簡略化オプションだけを受け付けます。

- `BuildHlodOptions` が受け付けるのは `normalWeight`、`colorWeight`、`prune`。`maxError`、`lockBorder`、
  `lockPositions` は外してください。0.2 でもプロキシごとに上書きされていた（`maxError`、`lockPositions`）か、
  HLOD に効くべきでなかった（`lockBorder`）ので、外しても結果は変わりません。
- `BuildLodOptions` は `lockPositions` を受け付けません（シーン全体で 1 つの配列だったため）。
  メッシュの頂点を固定したいときは、`simplifyGeometry` とその `lockPositions` で個別に簡略化してください。

## 削除された export

| 0.2 の export                                              | 0.3                                                                                             |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `CoreSimplifyOptions`、`PrepareOptions`                    | `SimplifyOptions` を使う                                                                        |
| `FadeMaterialCache`（クラス）                              | 型のみ。`new` せず共有の `fadeMaterialCache` を使う                                             |
| `FadeMode`、`FadeSpec`、`NodeFadeApplier`                  | メインのエントリから削除。`FadeSpec` は `fadeMaskNode` 用に `three-auto-lod/webgpu` から export |
| `FADE_PROPERTY`、`fadeSourceOf`（`three-auto-lod/webgpu`） | 削除（内部）                                                                                    |

`SkipReason` は引き続きメインのエントリから export しています。

## 挙動の変更

以下は型エラーにならないので、手で確認してください。

- **ヒステリシスの既定値。** `InstancedLod` / `BatchedLod` のコンストラクタと `AutoLod.addErrorLevel` の
  `hysteresis` の既定値は、`buildLod` と同じ `0.1` になりました（以前は `0`）。以前の挙動にするには `0` を渡します。
- **`updateLodThresholds` を呼ぶ前の切り替え距離。** `updateLodThresholds` を呼ぶまで、`AutoLod`・`InstancedLod`・
  `BatchedLod` は fov 50°、ビューポートの高さ 1080 px、誤差 2 px での距離で切り替えます。0.2 では誤差そのものを
  距離にしていたため、ほぼどの距離からでも最も粗いレベルが表示されていました。これまで通り
  `updateLodThresholds` を呼ぶことを勧めます。その `pixelError` の既定値は `2` になりました。
- **GLSL のフェード uniform。** フェード中のマテリアルに注入される uniform は `uLodFade`（以前は `hlodFade`）です。
  独自の `onBeforeCompile` からこれを読んでいる場合だけ関係します。

0.3 の新機能と修正は
[CHANGELOG](https://github.com/shota-hamamatsu/three-auto-lod/blob/main/CHANGELOG.md) を参照してください。
