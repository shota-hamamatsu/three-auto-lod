---
paths:
  - 'src/lod/**'
  - 'test/lod/**'
  - 'test/helpers/shadowPassMaterial.ts'
---

# メッシュ LoD（AutoLod / InstancedLod / BatchedLod / buildLod）の実装メモ

仕組みは `docs/logic/screen-space-error.md`、簡略化と Worker は `src/simplify/` / `src/worker/`（`simplify-worker.md`）、
保存データ（lodData.ts）は `saved-data.md`。フェード（`update` の切り替え）を変えるときは `src/render/` を読む
（`cross-fade.md` が読み込まれる）。ここには守ること（と理由 1 行）だけを書く。
**経緯と計測値は `.claude/notes/lod-and-simplify.md`**（挙動を変える前に該当節を読む）。

## src/lod/

- `AutoLod`:
  - `addErrorLevel` の仮の距離は `defaultDistance(error)`（`DEFAULT_SCREEN_SPACE_ERROR`）。`addLevel` は距離順に挿入する
    ので `levelErrors` も同じ位置に splice（誤差は `distance / defaultDistance(1)`。`addErrorLevel` が正確な値で上書き）。
    `removeLevel` も同じ位置を splice（ずれると `updateThresholds` の距離が別レベルの誤差になる）。
    `InstancedLod` / `BatchedLod` も同じ既定距離。ヒステリシスの既定は `DEFAULT_HYSTERESIS`（`AutoLod.addLevel` は `THREE.LOD` の API なので 0 のまま）。
  - `THREE.LOD.copy` はレベル以外の子を落とすので `copy` を上書きしている。
  - `update(camera, time?)`: 選んだレベルが落ち着いたもの（`settledLevel`、フェードなし）と同じなら `fader.idle` だけで返す
    （毎フレーム全レベルを辿らない）。レベルを足す・消す・dispose したら `settledLevel = -1`。
    シャドウパスの判定（`inShadowPass`）は選択が変わるときだけ。
  - 正投影カメラは `orthographicDistance(camera, thresholdFov)`（ズームと表示範囲の高さから、しきい値の fov の透視カメラで
    同じ大きさに見える距離。位置によらない）。`thresholdFov` は `updateThresholds` で覚え、copy でも写す
    （Instanced / Batched / Hlod も同じ。InstancedLod は正投影なら slack を Infinity に）。
  - 選択は `THREE.LOD` と同じ。時刻は `fadeClock.now()`（テストで差し替える）。
    WebGPU のシャドウパスからの呼び出しは `inShadowPass` で無視する（Instanced / Batched も同じ）。
  - フェード中は複数レベルが見えるので、選択中レベルを自前で持つ（`getCurrentLevel()` も上書き）。
  - レイキャスト: `addLevel` でレベルの `raycast` を no-op（元の関数は WeakMap、`removeLevel` で戻す）にし、
    `AutoLod.raycast` がレベル 0 だけを当てる。`raycast` で `false` を返して再帰を止める方式は使わない
    （レベル以外の子に当たらなくなる）。
- スキニング / モーフ（`deformedLevels.ts`、`skinnedPose.ts`）:
  - レベルは元のスケルトンと **同じ `morphTargetInfluences` 配列** を持つ（ミキサーは配列に直接書く）。`Mesh.copy` は配列を複製するので
    `AutoLod.copy` で `shareDeformation` し直す。
  - `AutoLod` の `skeleton` / `morphTargetInfluences` / `geometry` の getter は `PropertyBinding` のため（名前で LoD が先に見つかる。
    添字付きのトラックは `geometry.morphAttributes` を要求する）。`geometry` は position なしの代役（あると `Box3` が二重に数える）。
  - `AutoLod.copy` は子の順序を元と揃える（`SkeletonUtils.clone` は両方の木を並べて辿る）。
  - 位置とスケールはボーンから（`skinnedWorldPosition` / `skinnedWorldScale`）。メッシュの行列は 0.01 倍のアーマチュアなどで当てにならない。
- clone（`cloneRoot` / HLOD の `cloneOriginal`）は `copyShadowMaterials` を呼ぶ（three の `Object3D.copy` は
  `customDepthMaterial` / `customDistanceMaterial` を写さない）。レベルのメッシュには `copyDrawState`。
- `buildLod`: 同期版と Worker 版は `createPlan` / `applyPlan` を共有し、準備と簡略化の実行場所だけが違う。
  **`createPlan` の対象判定や走査順を変えたら保存データの `FORMAT_VERSION` を上げる**。同じジオメトリは 1 回だけ簡略化。置き換え（`applyPlan`）は全ジョブの完了後に行う（中断しても `inPlace` の入力が変わらないように）。大きいジオメトリから投入する。スキップ理由は `stats.skipped`。
- `InstancedLod`:
  - `isLOD = true` の duck typing でレンダラに `update(camera)` を呼ばせる（`THREE.LOD` は継承しない）。
  - 行列・色の正は `source`（シーンに入れない）。`instanceMatrix.version` / `instanceColor.version` / `count` の変化と
    カリングの変化のフレームだけ全インスタンスを書き直す（`rebuild`）。それ以外は `LevelSlots`
    （`instancedLevelSlots.ts`）で変わったインスタンスのスロットだけを書き、`addUpdateRange` で部分アップロードする。
    全体アップロードが描画前に部分アップロードで上書きされないよう、`onBeforeRender` まで `pending` を保つ。
  - 選択: 全選択のときに余裕距離（`keepRanges` の上下の閾値まで）を記録し、カメラが基準から `nearRange` 離れるまでは
    `near` のインスタンスだけを選択する（`planNear`）。フェード中のインスタンスは余裕 -1（範囲 0 でも入るように）で必ず `near` に入れる
    （入れないとフェードが進まない）。選択の規則を変えたら `keepRanges` も変える（ずれると切り替えを取りこぼす。
    テストは毎フレーム全選択との比較）。
  - レベルのバッファはそのレベルのインスタンス数に合わせて伸縮する（`LevelSlots.clear(needed)` で 1.5 倍、足りなければ 2 倍、
    1/4 未満で半分、最小 `MIN_LEVEL_CAPACITY`）。**サイズを変えるときは属性ではなくレベルの `InstancedMesh` ごと作り直す**
    （`resizeLevel`。WebGPU r170 / オブジェクト固有ビルドは属性の差し替えに追従しない）。共有ジオメトリはそのままで `lodFade` だけ差し替え、
    古いメッシュは `dispose`（instanceMatrix / instanceColor の GPU バッファを解放）。
  - `lodFade` は属性・index を共有する別 `BufferGeometry`（`shareGeometry`）に付ける。**この共有ジオメトリは dispose
    しない**（WebGL の geometry dispose は共有属性の GPU バッファも消す）。
  - `frustumCulling` は既定 off（シャドウパスは update を呼ばないので、on だと視野外の影が消える）。カリング中の
    インスタンスはフェードなしで切り替え、フェード中にカリングされたらフェードを終える。選択は全インスタンスで続ける。
  - 選択の省略は `sameSelection` / `selectionKey`（カメラ位置以外）と `moveCamera`。レイキャストは `source` に委譲して `object` を書き換える。
  - インスタンス数の getter は `instanceCount`（Object3D に r18x で `count` がある）。
- `BatchedLod`:
  - `getGeometryRangeAt`（index は vertexStart を足した値）。レベルは `compactGeometry` で使う頂点だけに詰める。
    元のジオメトリを同じ順で先に足して ID を揃え、インスタンスは `_instanceInfo` を辿って addInstance、削除済みは
    追加後に deleteInstance。`_instanceInfo` / `_geometryInfo` は private だが r170 / r187 にある。
  - レベルが変わったものだけ `setGeometryIdAt`。`owners` 表で元の ID で足したインスタンスにも対応。フェードしない。
  - レイキャストは `mesh.raycast`（own）で各インスタンスを元のジオメトリ ID に一時的に戻して `BatchedMesh.prototype.raycast`
    を呼び、戻す（AutoLod / InstancedLod と同じく元の形状に当てる）。`copy` で差し替えた `mesh` にも付け直す。
  - `copy` は `super.copy(source, false)` で `mesh` を clone して差し替える（再帰 copy だとコンストラクタの空の
    `BatchedMesh` と並んで子が 2 つになり、`mesh` が空のほうを指す）。`mesh` の複製は `BatchedMesh.clone()` を使わず
    `cloneBatchedMesh`（サイズ付きで構築して `copy`、テクスチャは `Source` ごと複製）。`clone()` はサイズなしで構築し、
    `copy` は r170 で空き ID・次の空き範囲・色を落とし、r187 でもテクスチャの image を元と共有する（行列・色が連動する）。
