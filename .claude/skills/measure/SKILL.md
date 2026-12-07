---
name: measure
description: examples のビューア（glTF / HLOD）をブラウザで動かして計測・検証する方法。フレーム時間・Long Task・構築時間・クロスフェードの画素（50/50/0%）・シェーダの漏れ（プログラム数）・影・画質（画素差）・proxy の見た目を測るとき、src の描画に関わる変更をブラウザで確認するときに使う。
---

# 計測と検証の方法

結果は `docs/logic/performance.md`（利用者向け）に追記し、経緯は `.claude/notes/` に書く。
開発サーバは `npm run dev`（`.claude/launch.json` の `examples`）。`http://localhost:5173/gltf/` と `/hlod/`。

## ビューアの計測用ハンドル

- glTF ビューア: コンソールの `window.lodDebug`（scene / camera / LoD の一覧、`getInstancedLods()` / `getBatchedLods()`）。
- HLOD ビューア: `window.hlodDebug`（scene / camera / `getHlod()` / `getSource()` / `lib` / `loadCity()` / `rebuild()` / `params`）。
  - 保存データ: `await lib.exportHlod(getHlod())` → `await lib.importHlod(getSource(), data)`。
  - 街のサイズを変える: `params.citySize = 100; loadCity(); await rebuild()`（`rebuild` だけでは今の source のまま）。
- ビルド結果は IndexedDB に保存され、同じモデル・設定なら再利用される。ビルドし直して測るときは GUI の
  「save / reuse LoD data」を off（`params.cacheData = false`）にするか保存データを消す。
- `?renderer=webgpu` で WebGPURenderer。HUD の draw call は WebGPU では `info.render.drawCalls`。
- ページ内で three を import するときは `/@fs/<リポジトリ>/node_modules/.vite/deps/three.js?v=<hash>`
  （ネットワークの一覧で確認。同じインスタンスでないと instanceof が通らない）。
- `src/` を編集すると Vite がページを再読み込みし、コンソールで作った変数は消える。手順はスクリプトにしておく。

## テスト用のモデル

- glTF Sample Assets の Sponza（`https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/Sponza/glTF/Sponza.gltf`）を
  `?url=` で。ABeautifulGame（ガラス）・FlightHelmet（両面）も使った。
- 大規模: `node scripts/make-museum-glb.js <out.glb>` で架空の美術館（既定 132 室・5,278 メッシュ・約 390 万三角形・17 MB、決定的。
  `--rooms-x` / `--rooms-z` / `--floors` / `--seed`）。GLB はリポジトリに入れない（`examples/` に置けば `?url=/<名前>.glb`）。
  HLOD ビューアで構築 約 2.5 秒・深さ 9。
- 200x200 の街（`params.citySize = 200`）はビルド 30 秒・ヒープ約 2.8 GB。

## 時間

- GPU のクロック等で 1 フレームの時間は揺れるので、比較は **両方を同時に保持して交互に計測** する。
  1 フレーム = `update` + render + GPU 同期（`readPixels` 等）。中央値を取る。
- メインスレッドのブロックはフレーム間隔ではなく **Long Tasks API** で測る（隠れたタブでは rAF が間引かれる）。
  大きなシーンや保存データの計測では描画ループを止める（`renderer.setAnimationLoop(null)`）。止めないと区切りの間に
  描画（初回のシェーダコンパイルなど）が入り、Long Task として数えられる。
- 構築時間はページを再読み込みしてから測る（テクスチャの解析はキャッシュされ、2 回目以降のビルドは速い）。
- `hlod.enabled` を毎フレーム切り替えると 14 万メッシュの visible が毎回変わり上乗せされる。条件を交互に入れ替え、連続したフレームで測る。
- `Hlod` のコンストラクタを測るときは親のないメッシュを渡す（親付きだと `remove` が線形で 2 乗になる）。
- `StaticGroup` 以前の挙動（毎フレーム全子の行列計算）は、子ごとに `updateMatrixWorld(true)` を呼んで再現する。

## クロスフェード

- ブラウザペインが隠れていると rAF が止まるので、時刻を引数で与えて手動で update / render する
  （`AutoLod` は `autoUpdate = false` にしてから）。切り替える `update` は前回より少し進めた時刻で呼ぶ（同時刻だと dt = 0）。
- 画素: カメラを固定して pixelError を変え（例 2→16）、フェード前・半分・後の画像を `readPixels` で取り、変化した画素を
  「前と一致 / 後と一致 / どちらでもない」に分類する（期待値 50 / 50 / 0%）。
- シェーダの漏れ: `renderer.info.programs.length` をフェード前後で比べる（事前コンパイルが効いていれば増えない）。
  examples ではレベルがすでに描かれているので漏れが再現しないことがある。最初に一部のレベルだけを描いたシーンでも確認する。
- WebGPU: 読み戻しは render 直後に同じタスク内で canvas を 2D canvas に `drawImage` して `getImageData`。
  手動 `render` では各フレームの前に `renderer._nodes.nodeFrame.update()` を呼ぶ（呼ばないとシャドウマップが更新されない）。

## 影

- 対象をメインカメラから layers で隠し（`shadow.camera.layers` で影には描く）、影の画素だけを比べる。
  `ShadowMaterial` の地面は暗い背景では差が小さいので、背景を白・不透明度 1 にする。
- 受け手（地面）をシャドウパスから外すのは非現実的な設定なので VSM の評価では避ける。
- WebGPU では影だけの比較で差が出なかった。片方のレベルを見えない大きさにして影の中の地面の明るさを測ると、フェードに対して線形になる。

## 画質

- HLOD / LoD なしとの画素差（RGB 差 > 30 の画素の割合）。テクスチャの平均色は 8x8 / 16x16 のブロック平均でも比べる。
- proxy の種類ごとの見た目: `hlod.update` を空の関数に差し替えて止め、`originalsGroup` / `proxiesGroup` の子の `visible` を
  手で切り替えて（元メッシュ / `node.proxies` の `textured` / `atlas` / `baked`）`readPixels` で比べる。明るさの比（RGB 合計の比）も
  見ると、マテリアルの取り違え（例: metalness）がすぐ分かる。
