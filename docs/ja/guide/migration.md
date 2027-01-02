# 移行ガイド

マイナーバージョン間の破壊的変更を、変更前後のコードとともにまとめます。ほとんどは TypeScript のコンパイラが
指摘しますが、各節の挙動の変更は型エラーになりません。

## 0.4 から 0.5 へ {#from-0-4-to-0-5}

スキニングのメッシュとモーフターゲットを持つメッシュも LoD の対象になり、`AutoLod`（レベル 0 が元のメッシュ）に置き換わります。
そうしたメッシュを名前で探すコードには `AutoLod` が返ります（`skeleton` と `morphTargetInfluences` は使えます。マテリアルと
ジオメトリは `lod.levels[0].object` から）。`convertDeformed: false` で従来どおり対象外にできます。

型エラーにならない挙動の変更がほかに 3 つあります。

- HLOD の proxy がこれまでより簡略化されるため、同じ `pixelError` でも元のメッシュとの画素差が増えます
  （100x100 の街の俯瞰: 1.37 → 2.29%）。0.4 の見た目に近づけるには `hlod.pixelError` を下げてください。
- `WebGPURenderer` の `precompileFade` は、フェードしうるものをすべてコンパイルするようになり、数秒かかることがあります。
  `await` してからシーンを表示しないでください（[WebGPU](./webgpu)）。
- `InstancedLod` の各レベルの `InstancedMesh`（`levels[i].object`）は、バッファの大きさが変わるときに差し替わります。
  参照を持ち続けずに読み直し、マテリアルは `levels[i].material` で変えてください。

そのほかの API は変わりません。**0.4 の保存データは読み込めません**（形式 6 は大きなデータを開くときの Long Task をなくすため、HLOD の
ノードをヘッダの外に置きます）。`importLod` / `importHlod` は reject するので、ビルドして保存し直してください
（[保存と中断](./saving#形式の互換性) のフォールバックの例）。

## 0.3 から 0.4 へ {#from-0-3-to-0-4}

0.4 では大きなシーンのコストを下げ（カメラ移動中の `InstancedLod`、HLOD の proxy のメモリと保存データの大きさ）、
古いコードのためだけに残していた API を整理しました。**0.3 の保存データは読み込めません**。ビルドして保存し直してください。

### チェックリスト（0.4） {#checklist-0-4}

1. `enableWebGPUFade()` を `enableWebGPU()` に置き換える（[WebGPU](#webgpu-0-4)）。
2. HLOD の proxy を `HlodNode.proxies` から読む（[HLOD のノード](#hlod-nodes-0-4)）。
3. proxy のジオメトリを読むコードでは、位置に proxy のメッシュの `matrix` を掛ける（[proxy のジオメトリ](#proxy-geometry-0-4)）。
4. 0.3 で保存したデータをビルドし直して保存し直す（[保存データ](#saved-data-0-4)）。
5. `SimplifyWorkerPool.simplify` や `fadeMaterialCache` を直接使っていたら [低水準の API](#lower-level-apis-0-4) を見る。
6. `Hlod.frustumCulling` と正投影カメラの [変わった挙動](#behavior-0-4) を確かめる。

### WebGPU {#webgpu-0-4}

`three-auto-lod/webgpu` から `enableWebGPUFade()` を削除しました。`enableWebGPU()` はこれまでどおりクロスフェードを
有効にし、HLOD のアトラス proxy のテクスチャアトラスも有効にします。HLOD のビルド・読み込みと描画の前に呼びます。

```ts
// 0.3
import { enableWebGPUFade } from 'three-auto-lod/webgpu';
enableWebGPUFade();
// 0.4
import { enableWebGPU } from 'three-auto-lod/webgpu';
enableWebGPU();
```

### HLOD のノード {#hlod-nodes-0-4}

`HlodNode` は proxy の種類を 1 つの配列 `proxies: HlodProxy[]` に持ちます（draw call の少ない順）。各要素は
`{ kind, mesh, error }` で、`kind` は `'baked'`・`'atlas'`・`'textured'` のどれかです。proxy のないノードは空の配列です
（0.3 では `proxy === null`）。ほかと同じになる種類は入りません（0.3 で `bakedProxy` / `atlasProxy` が `null` だった場合）。
`HlodNode.error` はこれまでどおり幾何誤差です。

| 0.3                                 | 0.4                                                                           |
| ----------------------------------- | ----------------------------------------------------------------------------- |
| `proxy`                             | `kind === 'textured'` の要素                                                  |
| `bakedProxy`, `bakedError`          | `kind === 'baked'` の要素の `mesh`・`error`                                   |
| `atlasProxy`, `atlasError`          | `kind === 'atlas'` の要素の `mesh`・`error`                                   |
| `textureError`, `atlasTextureError` | 削除。要素の `error` は `bakedError` と同じく `max(node.error, textureError)` |
| `proxy === null`（proxy なし）      | `proxies.length === 0`                                                        |

```ts
// 0.3
const mesh = node.proxy;
const baked = node.bakedProxy ?? node.proxy;
// 0.4
const variant = (kind: HlodProxyKind) => node.proxies.find((p) => p.kind === kind);
const mesh = variant('textured')?.mesh ?? null;
const baked = (variant('baked') ?? variant('textured'))?.mesh ?? null;
```

### proxy のジオメトリ {#proxy-geometry-0-4}

型は変わりません。`quantizeProxies`（既定で on）では proxy の位置が 16 bit の正規化整数（`Int16Array`）になり、
proxy の各メッシュの `matrix` が `Hlod` のローカル空間に戻します。描画とレイキャストはそのままで動きます。
proxy のジオメトリの位置を読むコードでは、メッシュの行列を掛けてください。

```ts
const { mesh } = node.proxies[0]!;
const p = new Vector3().fromBufferAttribute(mesh.geometry.getAttribute('position'), i);
p.applyMatrix4(mesh.matrix); // 0.3 では属性がこの値をそのまま持っていた
```

ノードのどのマテリアルも UV を読まない（テクスチャも独自のシェーダもない）とき、proxy は `uv` 属性も持ちません。
Float32 の位置とすべての UV を残すには `quantizeProxies: false` を渡します（メモリは増えます）。

### 保存データ {#saved-data-0-4}

形式のバージョンが 5 になりました。`importLod` / `importHlod` は 0.3 以前に保存したデータを reject します。
ビルドし直して `exportLod` / `exportHlod` で保存し直してください。保存データをキャッシュしている（IndexedDB など）なら、
キャッシュのキーにライブラリのバージョンを入れるか、読み込みが reject したらキャッシュを消してください。

### 変わった挙動 {#behavior-0-4}

- `Hlod.frustumCulling` は既定で off になりました（視野外のノードも影を落とすように）。0.3 の挙動にするには `true` に
  します（選択は軽くなりますが、視野外の物体の影が消えます）。
- 正投影カメラでは、`AutoLod`・`InstancedLod`・`BatchedLod`・`Hlod` がカメラの距離 / zoom ではなく、ズームと表示範囲の
  高さでレベルを選びます。正投影の表示に合わせて `pixelError` を調整していたら確かめてください。

### 低水準の API {#lower-level-apis-0-4}

- `SimplifyWorkerPool.simplify`（準備済みの配列の簡略化）を、ドキュメントになかった `compact` オプションとともに
  削除しました。プールを作って `buildLodAsync` / `buildHlod` / `importHlod` に `pool` として渡してください。
  1 つのジオメトリの簡略化には `simplifyGeometry` を使います。`prepareAndSimplify`・`mergeAndSimplify`・
  `borderPositions` は内部扱いになり、予告なく変わることがあります。
- `fadeMaterialCache` は用途ごとに 1 つのアクセサになりました。`spec` は `{ opacity, mode }`、またはインスタンスごとに
  不透明度を持つ `InstancedLod` のクローンなら `'instanced'` です。

| 0.3                                     | 0.4                                              |
| --------------------------------------- | ------------------------------------------------ |
| `get(material, opacity, mode)`          | `clone(material, { opacity, mode })`             |
| `instanced(material)`                   | `clone(material, 'instanced')`                   |
| `shadow(kind, material, opacity, mode)` | `shadowClone(kind, material, { opacity, mode })` |
| `instancedShadow(kind, material)`       | `shadowClone(kind, material, 'instanced')`       |
| `all(material)`                         | `all(material, instanced?)`                      |
| `size`                                  | 削除                                             |

## 0.2 から 0.3 へ {#from-0-2-to-0-3}

0.3 では、API が固まる前に公開 API の名前と形を揃えました。ほとんどは名前の変更で、TypeScript のコンパイラが
該当箇所を指摘します。いくつかは型エラーにならずに既定値や挙動が変わります（[挙動の変更](#挙動の変更)）。
保存データの形式は 0.2 と同じで、0.2 で書き出したデータは作り直さずに 0.3 で読み込めます。

### チェックリスト

1. [名前が変わった型・オプション](#名前が変わった型・オプション) を置き換える。
2. ビルドの統計や `Hlod.selection` を読むコードを直す（[統計](#統計)）。
3. ビルダーが受け付けなくなった簡略化オプションを外す（[ビルダーのオプション](#ビルダーのオプション)）。
4. export されなくなったものの import を置き換える（[削除された export](#削除された-export)）。
5. [挙動の変更](#挙動の変更) を確認する: ヒステリシスの既定値、`updateLodThresholds` 前の切り替え距離、
   GLSL のフェード uniform。

### 名前が変わった型・オプション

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

### 統計

#### `BuildLodStats`

```ts
// 0.2
stats.levelTriangles[i];
// 0.3
stats.levels[i].triangles;
```

#### `BuildHlodStats`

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

#### `HlodSelection`（`Hlod.selection`）

| 0.2                  | 0.3                 |
| -------------------- | ------------------- |
| `proxiesPerDepth[d]` | `depths[d].proxies` |
| `bakedProxies[d]`    | `depths[d].baked`   |
| `atlasProxies[d]`    | `depths[d].atlas`   |

新しい型は `HlodDepthStats` と `HlodSelectionDepth` です。

### ビルダーのオプション

ビルダーは、そのビルダーで効く簡略化オプションだけを受け付けます。

- `BuildHlodOptions` が受け付けるのは `normalWeight`、`colorWeight`、`prune`。`maxError`、`lockBorder`、
  `lockPositions` は外してください。0.2 でもプロキシごとに上書きされていた（`maxError`、`lockPositions`）か、
  HLOD に効くべきでなかった（`lockBorder`）ので、外しても結果は変わりません。
- `BuildLodOptions` は `lockPositions` を受け付けません（シーン全体で 1 つの配列だったため）。
  メッシュの頂点を固定したいときは、`simplifyGeometry` とその `lockPositions` で個別に簡略化してください。

### 削除された export

| 0.2 の export                                              | 0.3                                                                                             |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `CoreSimplifyOptions`、`PrepareOptions`                    | `SimplifyOptions` を使う                                                                        |
| `FadeMaterialCache`（クラス）                              | 型のみ。`new` せず共有の `fadeMaterialCache` を使う                                             |
| `FadeMode`、`FadeSpec`、`NodeFadeApplier`                  | メインのエントリから削除。`FadeSpec` は `fadeMaskNode` 用に `three-auto-lod/webgpu` から export |
| `FADE_PROPERTY`、`fadeSourceOf`（`three-auto-lod/webgpu`） | 削除（内部）                                                                                    |

`SkipReason` は引き続きメインのエントリから export しています。

### 挙動の変更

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
