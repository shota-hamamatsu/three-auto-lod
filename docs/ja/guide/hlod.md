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
- Skinned / Instanced / Batched / morph / 非表示のメッシュは対象外です（`stats.skippedMeshes`）。

## オプション（`BuildHlodOptions`）

| オプション               | 既定値 | 説明                                                                                        |
| ------------------------ | ------ | ------------------------------------------------------------------------------------------- |
| `maxMeshesPerLeaf`       | `16`   | 葉ノードあたりの最大メッシュ数                                                              |
| `proxyErrorRatio`        | `0.01` | proxy の誤差予算（ノード半径に対する割合）。大きいほど軽い proxy になり、近くまで使われない |
| `minProxyRatio`          | `0`    | proxy をこの比率より少なくは簡略化しない                                                    |
| `minProxyTriangles`      | `64`   | proxy をこの三角形数より少なくは簡略化しない                                                |
| `proxyVertexColors`      | `true` | 単純なマテリアルを頂点カラーに焼き込み、proxy 1 つを 1 draw call にする                     |
| `bakeTextures`           | `true` | テクスチャ付きマテリアルも平均色で焼き込む                                                  |
| `textureDetailTolerance` | `0.02` | 焼き込みで失われるテクスチャの細部を誤差に含める許容値。`Infinity` で無視                   |
| `textureAtlas`           | `true` | テクスチャを 1 枚のアトラスにまとめ、テクスチャ付きの proxy も 1 draw call で描く           |
| `atlasTileSize`          | `256`  | アトラスの 1 枚あたりの大きさ（texel, 2 のべき）。アトラスが 4096² を超えるときは半分にする |
| `lockNodeBorders`        | `true` | 別のノードのメッシュと接する境界の頂点を簡略化で動かさない（地形などの継ぎ目の隙間を防ぐ）  |
| `quantizeProxies`        | `true` | proxy の法線・頂点カラーを 8 bit 整数で持つ（メモリと保存データが小さくなる）               |
| `pool` / `onProgress`    | -      | Worker プール / proxy 1 つごとの進捗                                                        |
| `signal`                 | -      | `AbortSignal`。中断できる（[保存と中断](./saving#ビルドの中断)）                            |

`maxError` / `normalWeight` など簡略化のオプションも使えます（[メッシュ LoD](./mesh-lod#オプション-buildlodoptions)）。

## 実行時のプロパティ

```ts
hlod.pixelError = 2; // 許容する画面上の誤差（px）
hlod.fadeDuration = 0.25; // クロスフェード時間（秒）
hlod.frustumCulling = true; // 視錐台外のノードをまるごと飛ばす
hlod.enabled = false; // false で常に元メッシュを表示（比較用）

hlod.selection; // 直近の選択の結果
// { proxiesPerDepth, bakedProxies, atlasProxies, originals, culledNodes, fading }
hlod.nodes; // 全ノード（HlodNode）
```

`Hlod` のレイキャストは、表示中のものにかかわらず元メッシュに対して行い、ヒットは 1 回だけ、`object` は元メッシュ（入力メッシュの clone。ジオメトリとマテリアルは共有）になります。proxy にはヒットしません。

## 統計（`HlodBuildStats`）

`meshes`, `nodes`, `leaves`, `depth`, `originalTriangles`, 深さ別の `trianglesPerDepth` /
`drawCallsPerDepth`、アトラス版の `atlasDrawCallsPerDepth`、焼き込んだマテリアル数
`bakedMaterials` / `bakedTexturedMaterials`、アトラスに入れたテクスチャ数 `atlasTextures` と 1 枚の大きさ
`atlasTileSize`、境界で固定した頂点数 `lockedBorderVertices`、メインスレッドでの結合の準備時間 `mergeTimeMs`、
`buildTimeMs` など。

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
