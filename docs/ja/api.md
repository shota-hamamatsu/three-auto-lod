# API リファレンス

`three-auto-lod` から import できるもの（公開 API）の一覧です。各関数・クラスの詳しい説明は
型定義（TSDoc）にもあります。

## メッシュ LoD

| 名前                                                     | 説明                                                                                                                                               |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildLodAsync(root, options?)`                          | Worker で簡略化し、メッシュを `AutoLod` に置き換える。`Promise<BuildLodResult>`                                                                    |
| `buildLod(root, options?)`                               | 同期版（`await initSimplifier()` の後に呼ぶ）                                                                                                      |
| `updateLodThresholds(root, camera, height, pixelError?)` | `root` 以下の全 `AutoLod` / `InstancedLod` / `BatchedLod` の切り替え距離を設定（`pixelError` の既定値は 2）                                        |
| `class AutoLod extends THREE.LOD`                        | `levelErrors`, `fadeDuration`, `isFading`, `updateThresholds(params)`。元のメッシュの `skeleton`, `morphTargetInfluences`, `morphTargetDictionary` |
| `isAutoLod(object)`                                      | 型ガード                                                                                                                                           |
| `class InstancedLod extends Object3D`                    | `InstancedMesh` のインスタンスごとの LoD。`source`, `levels`, `getLevelAt(i)`, `setMatrixAt`, `frustumCulling` 等                                  |
| `isInstancedLod(object)`                                 | 型ガード                                                                                                                                           |
| `class BatchedLod extends Object3D`                      | `BatchedMesh` のインスタンスごとの LoD。`mesh`, `geometries`, `getLevelAt(id)`                                                                     |
| `isBatchedLod(object)`                                   | 型ガード                                                                                                                                           |
| `distanceFactor({ fov, viewportHeight, pixelError })`    | 誤差（ワールド単位）→ 切り替え距離の係数                                                                                                           |
| `exportLod(result, options?)`                            | ビルド結果（生成したレベル）を圧縮して保存。`Promise<ArrayBuffer>`                                                                                 |
| `importLod(root, data, options?)`                        | 保存したデータから簡略化せずに LoD を作り直す。`Promise<BuildLodResult>`                                                                           |

型: `BuildLodOptions`, `BuildLodAsyncOptions`, `BuildLodResult`（`root`, `lods`, `instancedLods`, `batchedLods`, `stats`）,
`BuildLodStats`, `SkipReason`, `ScreenSpaceErrorParams`, `ExportLodOptions`（`signal`）, `ImportLodOptions`（`inPlace`, `hysteresis`, `signal`）,
`InstancedLodLevel`, `BatchedLodGeometry`

## HLOD

| 名前                               | 説明                                                                                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildHlod(root, options?)`        | HLOD を構築。`Promise<BuildHlodResult>`（`hlod`, `stats`）                                                                                                          |
| `class Hlod extends Object3D`      | `update(camera, viewportHeight, time?)`, `sourceOf(original)`, `dispose()`, `pixelError`, `fadeDuration`, `frustumCulling`, `enabled`, `selection`, `nodes`, `root` |
| `isHlod(object)`                   | 型ガード                                                                                                                                                            |
| `exportHlod(hlod, options?)`       | 階層・誤差・proxy を圧縮して保存。`Promise<ArrayBuffer>`                                                                                                            |
| `importHlod(root, data, options?)` | 保存したデータから結合・簡略化せずに HLOD を作り直す（proxy は Worker で展開）。`Promise<BuildHlodResult>`                                                          |

型: `BuildHlodOptions`, `BuildHlodResult`, `BuildHlodStats`, `HlodDepthStats`, `HlodNode`, `HlodProxy`, `HlodProxyKind`, `HlodSelection`, `HlodSelectionDepth`, `ExportHlodOptions`（`signal`）、`ImportHlodOptions`（`signal`, `workers`, `pool`）

## 簡略化

| 名前                                           | 説明                                                                               |
| ---------------------------------------------- | ---------------------------------------------------------------------------------- |
| `initSimplifier()`                             | meshoptimizer の初期化（同期 API を使う前に）                                      |
| `simplifyGeometry(geometry, ratios, options?)` | 1 つのジオメトリを同期で簡略化し、`SimplifiedLevel[]` を返す                       |
| `isSimplifiable(geometry)`                     | 簡略化できるジオメトリか                                                           |
| `class SimplifyWorkerPool`                     | Worker プール（`size`, `createWorker`, `parallelLevelsMinTriangles`）。`dispose()` |
| `createSimplifyWorker()`                       | 既定の Worker 生成関数                                                             |

型: `SimplifyOptions`, `SimplifiedLevel`,
`SimplifyWorkerPoolOptions`, `WorkerLike`

## クロスフェード

| 名前                                                | 説明                                                                                |
| --------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `precompileFade(renderer, scene, camera, sources?)` | フェード用マテリアル（影用を含む）を事前コンパイル。`Promise<PrecompileFadeResult>` |
| `fadeMaterialCache`                                 | 共有のフェード用クローンのキャッシュ。マテリアルを変えたら `dispose()`              |
| `class FadeController`                              | オブジェクトごとの不透明度を管理（独自のオブジェクトをフェードさせる場合）          |
| `fadeClock`                                         | `now()` が現在時刻（秒）を返す。差し替え可能                                        |
| `isFadeSource(object)`                              | `fadeObjects()` を持つか                                                            |

型: `FadeSource`, `FadeShaderCompiler`, `PrecompileFadeResult`, `FadeMaterialCache`（`fadeMaterialCache` の型）

## ユーティリティ

| 名前                               | 説明                           |
| ---------------------------------- | ------------------------------ |
| `countTriangles(root)`             | 階層内のメッシュの三角形数合計 |
| `countGeometryTriangles(geometry)` | ジオメトリの三角形数           |

## サブパス

| パス                    | 内容                                                                                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `three-auto-lod/worker` | Worker のエントリ（`createWorker` を差し替える場合）                                                                                           |
| `three-auto-lod/webgpu` | `enableWebGPU(cache?)`: `WebGPURenderer` でクロスフェードと HLOD のアトラス版 proxy を有効にする（TSL）。`fadeMaskNode(spec)`（型 `FadeSpec`） |
