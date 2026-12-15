# HLOD

HLOD（Hierarchical LoD）は、小さなメッシュが大量にあるシーン向けです。メッシュ単位の LoD では draw call が
減らないので、空間を階層に分け、遠くの領域を「結合 + 簡略化した代理メッシュ（proxy）」1 つで描きます。

![HLOD ビューアで、選ばれたノードの深さで色分けした街](/images/hlod-depth.jpg)

_選ばれたノードの深さで色分け。カメラの近くは深い（小さい）ノード、遠くは浅い（大きい）proxy になる_

## 流れ

```ts
import { buildHlod, precompileFade, SimplifyWorkerPool } from 'three-auto-lod';

const pool = new SimplifyWorkerPool();
const { hlod, stats } = await buildHlod(cityRoot, { pool });
scene.add(hlod);

await precompileFade(renderer, scene, camera); // 任意

hlod.pixelError = 2;
renderer.setAnimationLoop((ms) => {
  hlod.update(camera, renderer.domElement.clientHeight, ms / 1000);
  renderer.render(scene, camera);
});

// 不要になったら（proxy のジオメトリを解放し、フェード中のマテリアルを戻す）
hlod.dispose();
```

- `Hlod` は `AutoLod` と違いレンダラから自動では更新されないので、**毎フレーム `hlod.update` を呼びます**。
  第 3 引数の時刻（秒）は省略すると `performance.now() / 1000` です。カメラ・ビューポート・設定が前回と同じで
  フェード中のものもなければ、選択はやり直さないので、止まっている間の `update` はほぼ無料です。
- 入力は変更しません。`Hlod` は元メッシュの clone（ジオメトリ・マテリアルは共有）と proxy を持ちます。
  入力の `cityRoot` はシーンに追加しないでください（二重に描かれます）。
- ライト・カメラなどメッシュ以外のオブジェクトは持ち越しません。
- Skinned / Instanced / Batched / morph / 非表示のメッシュは対象外です（`stats.skipped` に [メッシュ LoD](./mesh-lod#対象外のメッシュ) と同じ理由ごと、加えて `invisible` で数えます）。

## オプション（`BuildHlodOptions`）

| オプション               | 既定値 | 説明                                                                                                           |
| ------------------------ | ------ | -------------------------------------------------------------------------------------------------------------- |
| `maxMeshesPerLeaf`       | `16`   | 葉ノードあたりの最大メッシュ数                                                                                 |
| `proxyErrorRatio`        | `0.01` | proxy の誤差予算（ノード半径に対する割合）。大きいほど軽い proxy になり、近くまで使われない                    |
| `minProxyRatio`          | `0`    | proxy をこの比率より少なくは簡略化しない                                                                       |
| `minProxyTriangles`      | `64`   | proxy をこの三角形数より少なくは簡略化しない                                                                   |
| `proxyVertexColors`      | `true` | 単純なマテリアルを頂点カラーに焼き込み、proxy 1 つを 1 draw call にする                                        |
| `bakeTextures`           | `true` | テクスチャ付きマテリアルも平均色で焼き込む                                                                     |
| `textureDetailTolerance` | `0.02` | 焼き込みで失われるテクスチャの細部を誤差に含める許容値。`Infinity` で無視                                      |
| `textureAtlas`           | `true` | テクスチャを 1 枚のアトラスにまとめ、テクスチャ付きの proxy も 1 draw call で描く                              |
| `atlasTileSize`          | `256`  | アトラスの 1 枚あたりの大きさ（texel, 2 のべき）。アトラスが 4096² を超えるときは半分にする                    |
| `lockNodeBorders`        | `true` | 別のノードのメッシュと接する境界の頂点を簡略化で動かさない（地形などの継ぎ目の隙間を防ぐ）                     |
| `quantizeProxies`        | `true` | proxy の法線・頂点カラーを 8 bit 整数、UV を半精度、位置を 16 bit 整数で持つ（メモリと保存データが小さくなる） |
| `pool` / `onProgress`    | -      | Worker プール / proxy 1 つごとの進捗                                                                           |
| `signal`                 | -      | `AbortSignal`。中断できる（[保存と中断](./saving#ビルドの中断)）                                               |

[メッシュ LoD](./mesh-lod#オプション-buildlodoptions) の簡略化のオプションのうち `normalWeight`、`colorWeight`、`prune` も使えます。
`maxError` と `lockBorder` は受け付けません（proxy の誤差は `proxyErrorRatio` で決まり、境界はノードの継ぎ目で
固定します（`lockNodeBorders`））。

## 実行時のプロパティ

```ts
hlod.pixelError = 2; // 許容する画面上の誤差（px）
hlod.fadeDuration = 0.25; // クロスフェード時間（秒）
hlod.frustumCulling = false; // true で視錐台外のノードをまるごと飛ばす（その影は落ちなくなる）
hlod.enabled = false; // false で常に元メッシュを表示（比較用）

hlod.selection; // 直近の選択の結果
// { depths: [{ proxies, baked, atlas }, ...]（深さ別）, originals, culledNodes, fading }
hlod.nodes; // 全ノード（HlodNode）
```

`Hlod` のレイキャストは、表示中のものにかかわらず元メッシュに対して行い、ヒットは 1 回だけ、`object` は元メッシュ（入力メッシュの clone。ジオメトリとマテリアルは共有）になります。proxy にはヒットしません。
`hlod.sourceOf(hit.object)` で clone 元の入力メッシュが得られます（proxy なら `null`）。clone は入力の `userData` を
コピーします（three.js と同じ）。JSON でコピーできない `userData`（循環参照など）はコピーせずに共有します。

## 統計（`BuildHlodStats`）

```ts
interface BuildHlodStats {
  meshes: number; // 見つかったメッシュ数
  hlodMeshes: number; // 階層に配置したメッシュ数
  skipped: Record<SkipReason, number>; // skinned, instanced, batched, morph, invisible, unsupported
  nodes: number;
  leaves: number;
  depth: number;
  originalTriangles: number;
  depths: { triangles: number; drawCalls: { baked: number; atlas: number; textured: number } }[]; // 深さ別、0 = ルート
  lockedBorderVertices: number; // ノードの継ぎ目で固定した頂点数
  bake: { materials: number; texturedMaterials: number; textureLimitedNodes: number };
  atlas: { textures: number; tileSize: number }; // アトラスなしは 0
  mergeTimeMs: number; // メインスレッドでの結合の準備時間（ms）
  buildTimeMs: number;
}
```

`depths[d].drawCalls` は、シーン全体を深さ `d` の proxy で描いたときの draw call 数です。`baked` は焼き込み版、
`atlas` はアトラス版、`textured` はマテリアルごとのテクスチャ版で数えます（その版がないノードはテクスチャ版）。

## 焼き込みできるマテリアル

頂点カラーに焼き込めるのは、**不透明・FrontSide の `MeshStandardMaterial` / `MeshPhysicalMaterial`（transmission なし）/
`MeshPhongMaterial` / `MeshLambertMaterial` で、発光・alphaMap・alphaTest・クリッピングがないもの** です。
Phong・Lambert（OBJ / FBX のローダーが作る）は standard の proxy マテリアルで描きます（金属ではなく、
roughness は Phong の shininess から求めます。Lambert は 1）。テクスチャ（`map`）付きなら平均色 × `color` で焼きます
（圧縮テクスチャ・未ロードの画像・CORS で読めない画像は焼けません）。
roughness / metalness はマップ（`roughnessMap` / `metalnessMap`）の平均も掛けて、全体で 1 つの値にします。
焼けないマテリアルは proxy の中で自分の group（draw call）を持ちます。

テクスチャアトラス（`textureAtlas`）に入るのは、焼けるマテリアルの `map` のうち、sRGB で、1 つ目の UV を使い、
テクスチャ変換（offset / repeat / rotation）がないものです。それ以外のテクスチャは、テクスチャ版の proxy で
自分の draw call を持ちます。

仕組みは [HLOD の構築と選択](/ja/logic/hlod) を参照してください。
