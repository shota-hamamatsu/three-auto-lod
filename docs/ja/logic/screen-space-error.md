# 画面上の誤差と切り替え距離

LoD をいつ切り替えるかは「そのレベルで描いたとき、元の形から **画面上で何 px ずれるか**」で決めます。

## 距離係数

![幾何誤差 e が距離 d で画面上の px に投影される様子](/images/screen-space-error.svg)

_同じ誤差 e でも、遠いほど画面上では小さく見える_

透視投影で、距離 d にある長さ e の線分は、画面上でおよそ次の長さになります
（H はビューポートの高さ [px]、fov は縦の視野角）。

```
px = (e / d) × H / (2 · tan(fov / 2))
```

これが `pixelError` 以下になるのは次の距離からです。

```
d ≥ e × k,    k = H / (2 · tan(fov / 2) · pixelError)
```

`distanceFactor({ fov, viewportHeight, pixelError })` がこの k を返します。

## メッシュ LoD の切り替え距離

各レベルの誤差 `levelErrors[i]`（ローカル単位。meshoptimizer が返す誤差で、スキニング・モーフのメッシュでは
[ポーズでも測った値](./simplification#deformed-meshes)）から、

```
levels[i].distance = levelErrors[i] × ワールドスケール × k
```

を `AutoLod.updateThresholds` / `updateLodThresholds` が設定します。ワールドスケールは
`matrixWorld.getMaxScaleOnAxis()` です。レベル選択そのものは `THREE.LOD` と同じ（カメラとの距離 / zoom、
表示中のレベルにだけヒステリシス）です。

スキニングのメッシュでは、スケールはボーン（`bone.matrixWorld × boneInverse`）のうち最大のもの、距離は主なボーンについて
動く点（ウェイトの合計が最も大きいボーンが動かす頂点の中心）までの距離です。メッシュ自身の行列は、どちらも表さないことが
よくあります（0.01 倍のアーマチュア、ルートボーンで移動するキャラクターなど）。

正投影カメラでは画面上の大きさが距離によらず、誤差 e は `e × viewportHeight × zoom / (top − bottom)` px に見えます。
そこで、切り替え距離と比べる距離には、しきい値の `fov`（`updateLodThresholds` では正投影カメラに 50°）の透視カメラが
同じ大きさに見せる距離 `(top − bottom) / zoom / (2 tan(fov / 2))` を使います。レベルはカメラの位置ではなくズームで
決まります。`InstancedLod`・`BatchedLod`・`Hlod` も同じです。

`fov`・ビューポートの高さ・`pixelError`・オブジェクトのスケールが変わったら、`updateLodThresholds` を
呼び直す必要があります。最初に呼ぶまでは、`fov` 50°・ビューポートの高さ 1080 px・`pixelError` 2・ワールドスケール 1
を仮定した距離が入っているので、呼び忘れても一般的な画面ではそれらしい距離で切り替わります。

![カメラからの距離に応じてレベル 0 から 4 へ切り替わる様子](/images/lod-distances.svg)

_遠くなるほど粗いレベルに切り替わる。境界 d1〜d4 は各レベルの誤差に比例する_

## HLOD の場合

HLOD では毎フレーム、ノードの境界球の **カメラに最も近い点** までの距離 d を使い、

```
誤差 × ワールドスケール × k ≤ d
```

を満たす proxy を使います（詳しくは [HLOD の構築と選択](./hlod)）。

## 幾何誤差の限界

meshoptimizer の誤差は幾何的な誤差（頂点の移動量）なので、シェーディングの劣化（面の角張り・法線の変化）は
過小評価されがちです。見た目の基準として `pixelError` は 1〜2 px 程度から調整してください。

参考（RTX 4060, 生成サンプル 約 740 万三角形）: LoD なし 約 1.6 ms/frame → あり 約 0.55 ms/frame（22 万三角形）。
