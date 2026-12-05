---
paths:
  - 'examples/**'
---

# examples（PoC ビューア）と計測の方法

利用者向けの説明は `docs/examples.md`（GUI・表示項目を変えたらそちらも更新する）。
examples は Vite の root で、ライブラリは `../../src/index.js` から直接 import する。開発サーバは `npm run dev`
（`.claude/launch.json` の `examples`）。

## glTF PoC ビューア（examples/gltf）

- 起動時に高ポリゴンのサンプルシーンを生成し、GLTFExporter → GLTFLoader を通して読み込む（外部アセット不要）。
  `.glb` はファイル選択またはドラッグ＆ドロップで差し替え可能。`?url=<glbのURL>` でも読める。Draco / meshopt / KTX2 対応（`examples/shared/gltfLoader.ts` の `createGltfLoader(renderer)`。
  KTX2 のトランスコーダは jsdelivr の、インストールした three と同じリビジョンのもの）。
  外部ファイル参照のある `.gltf` はファイル選択では読めない（`.glb` を使う）。
- GUI: LoD の on/off、pixel error、クロスフェード時間、フェード用マテリアルの事前コンパイル、レベル別の色分け、
  ワイヤーフレーム、影、Worker 使用の切替、簡略化率、グリッド複製数、再ビルド。
  - 影: off の間は太陽と影用の地面を隠す（既定の見た目は環境光のみ）。on で平行光 + `ShadowMaterial` の地面を
    グリッド全体に合わせて置く。読み込んだメッシュは castShadow / receiveShadow を付け、buildLod がレベルへ写す。
- 左下: ビルド時間と実行場所、Long Task の最長 / 合計、事前コンパイル結果、レベル別の三角形数、
  実際に描画された三角形数 / draw call、使用中のレベル分布。
- GUI の「grid as」: copies（従来の階層コピー）/ InstancedMesh / BatchedMesh。後の 2 つは
  `instancedGrid.ts` で元モデルをメッシュごとの InstancedMesh、またはマテリアル + 頂点レイアウトごとの BatchedMesh
  （マテリアル配列のメッシュは InstancedMesh）にした N x N グリッドを作り、それをビルドする（キャッシュキーに含める）。
  BatchedMesh の色分けは、白のデバッグマテリアル + インスタンス色をアニメーションループで毎フレーム設定する。
- `?renderer=webgpu` で WebGPURenderer（GUI の renderer で再読み込み）。PMREMGenerator は three/webgpu のものを使い、
  `enableWebGPUFade()` を呼ぶ。HUD の draw call は WebGPU では `info.render.drawCalls`。
- コンソールから `window.lodDebug`（scene / camera / LoD の一覧、`getInstancedLods()` / `getBatchedLods()`）。
- ビルド結果を IndexedDB（`examples/shared/dataCache.ts`）に保存し、同じモデル・設定なら `importLod` で読む
  （キーはファイル名 + バイト数 + ビルドオプション）。生成サンプルは決定的なので再読み込みで保存データが使われる。
  計測でビルドし直したいときは GUI の「save / reuse LoD data」を off にするか保存データを消す。
- 新しいビルドを始めると前のビルドを `AbortController` で中断する。
- `?url=` は `.gltf` も読める（外部ファイルは URL からの相対パス）。実モデルの確認には glTF Sample Assets の
  Sponza（`https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/Sponza/glTF/Sponza.gltf`）を使った。
- 大規模なテストモデル: `node scripts/make-museum-glb.js <out.glb>` で架空の美術館（既定 132 室・5,278 メッシュ・
  約 390 万三角形・17 MB。ジオメトリ共有・部屋ごとに固有の彫刻・繰り返し / 非繰り返しテクスチャ・半透明・両面・発光を含む）
  を生成する。決定的。GLB はリポジトリに入れない（`examples/` に置けば `?url=/<名前>.glb` で読める）。
  `--rooms-x` / `--rooms-z` / `--floors` / `--seed` で規模を変えられる。HLOD ビューアで構築 約 2.5 秒・深さ 9。

## HLOD PoC ビューア（examples/hlod）

- 起動時に街（建物・屋根・木）を生成して HLOD を構築する。`.glb` の読み込みも可。
- GUI: HLOD の on/off、pixel error、クロスフェード時間、事前コンパイル、深さ別の色分け（元メッシュは白）、
  ワイヤーフレーム、影（生成した街・glb のメッシュは castShadow / receiveShadow を付けて読む）、頂点カラー焼き込み、
  テクスチャの平均色焼き込み、テクスチャアトラス、テクスチャ細部の誤差と許容 contrast、窓テクスチャ付きの街、街のサイズ、
  葉あたりのメッシュ数、proxy の誤差予算（半径比）、再ビルド。
- HUD: 構築時間 / メインスレッドでの結合の準備時間と境界で固定した頂点数 / Long Task、アトラスの枚数とタイルの大きさ、
  事前コンパイル数と時間、深さ別の proxy 三角形数と draw call（焼き込み / アトラス / テクスチャ版）、実際の描画量、
  選択状況（元メッシュ数、深さ別 proxy 数と焼き込み版・アトラス版の数、カリングされたノード数、フェード中のメッシュ数）。
  HUD は全部出すとドキュメントの埋め込み（iframe）で描画部分が見えなくなるので、ボタンで畳める
  （畳むと status と rendered の行だけ）。`innerHeight < 700 || innerWidth < 900` なら畳んだ状態で始まる。
- コンソールから `window.hlodDebug`（scene / camera / `getHlod()` / `getSource()` / `lib` / `loadCity()` など）。
  保存データの計測は `await lib.exportHlod(getHlod())` → `await lib.importHlod(getSource(), data)`。
  読めない保存データ（古い形式など）は警告を出してビルドし直す。
  街のサイズを変えて計測するときは `params.citySize = 100; loadCity(); await rebuild()`（`rebuild` だけでは
  今の source のまま）。
- `?renderer=webgpu` で WebGPURenderer（GUI の renderer で再読み込み）。`enableWebGPU()` を呼ぶ。
- 実モデルの確認には glTF Sample Assets の ABeautifulGame（ガラス）・FlightHelmet（両面）も使った。
  ページ内で three を import するときは `/@fs/<リポジトリ>/node_modules/.vite/deps/three.js?v=<hash>`
  （ネットワークの一覧で確認。同じインスタンスでないと instanceof が通らない）。
- glTF ビューアと同じく、ビルド結果の保存と再利用（`importHlod`）、前のビルドの中断、`?url=` に対応。
  HUD の build 行に保存データから読んだかどうか（とその大きさ）が出る。
- マテリアルを変える操作（色分け・ワイヤーフレーム等）の後は `fadeMaterialCache.dispose()` と事前コンパイルをやり直す。

## 計測の方法（結果は docs/logic/performance.md に追記する）

- GPU のクロック等で 1 フレームの時間は実行ごとに揺れるので、比較は **両方を同時に保持して交互に計測** する。
  1 フレーム = `update` + render + GPU 同期（readPixels 等）。中央値を取る。
- メインスレッドのブロックはフレーム間隔ではなく **Long Tasks API** で測る（隠れたタブでは rAF が間引かれるため）。
  ブラウザペインが隠れていると rAF が止まるので、フェードの検証では時刻を引数で与えて手動で update / render する
  （`AutoLod` は `autoUpdate = false` にしてから）。
- クロスフェードの検証: カメラを固定して pixelError を変え（例 2→16）、フェード前・半分・後の画像を readPixels で取り、
  変化した画素を「前と一致 / 後と一致 / どちらでもない」に分類する（期待値 50 / 50 / 0%）。
- シェーダの漏れ: `renderer.info.programs.length` をフェード前後で比べる（事前コンパイルが効いていれば増えない）。
- 影だけを見る: 対象をメインカメラから layers で隠し（`shadow.camera.layers` で影には描く）、影の画素だけを比べる。
  `ShadowMaterial` の地面は暗い背景では差が小さいので、計測時は背景を白・不透明度 1 にする。
  受け手（地面）をシャドウパスから外すのは非現実的な設定なので VSM の評価では避ける。
- 画質: HLOD / LoD なしとの画素差（RGB 差 > 30 の画素の割合）。テクスチャの平均色は 8x8 / 16x16 のブロック平均でも比べる。
- proxy の種類ごとの見た目: `hlod.update` を空の関数に差し替えて止め、`originalsGroup` / `proxiesGroup` の子の
  `visible` を手で切り替えて（元メッシュ / `proxy` / `atlasProxy` / `bakedProxy`）readPixels で比べる。
  明るさの比（RGB 合計の比）も見ると、マテリアルの取り違え（例: metalness）がすぐ分かる。
- 構築時間を測るときは、ページを再読み込みしてから（テクスチャの解析はテクスチャごとにキャッシュされるので、
  2 回目以降のビルドは速い）`params.cacheData = false` で `hlodDebug.rebuild()` する。

## 大きなシーンの計測（0.3）

- `src/` を編集すると Vite がページを再読み込みし、コンソールで作った変数（保存データ・計測用の関数）は消える。
  大きなシーンは計測のたびに作り直す前提で、手順をスクリプトにしておく。
- 200x200 の街（`params.citySize = 200`）はビルド 30 秒・ヒープ約 2.8 GB。描画ループを止めて
  （`renderer.setAnimationLoop(null)`）Long Task を数える。フレーム時間は update + render + `readPixels`（GPU 同期）。
- `hlod.enabled` を毎フレーム切り替えると 14 万メッシュの visible が毎回変わり、その分が上乗せされる。
  比較は連続したフレームで、条件を交互に入れ替えて計測する。
- `Hlod` のコンストラクタを計測するときは、親のないメッシュを渡す（親付きだと `remove` が線形で 2 乗になる）。
