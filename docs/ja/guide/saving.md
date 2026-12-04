# 保存と中断

## ビルド結果の保存

簡略化や HLOD の構築は、読み込むたびに数百 ms〜数秒かかります。一度ビルドした結果を保存しておけば、
次からは **簡略化せずに** 作り直せます（Worker も meshoptimizer の初期化も不要）。

```ts
import { buildLodAsync, exportLod, importLod } from 'three-auto-lod';

const gltf = await loader.loadAsync(url);
const saved = await loadFromCache(url); // 自前のキャッシュ（下の例）

const result = saved ? importLod(gltf.scene, saved) : await buildLodAsync(gltf.scene, { pool });
if (!saved) await saveToCache(url, exportLod(result));

scene.add(result.root);
updateLodThresholds(result.root, camera, renderer.domElement.clientHeight, 2);
```

HLOD も同じです。

```ts
import { buildHlod, exportHlod, importHlod } from 'three-auto-lod';

const { hlod } = saved ? importHlod(cityRoot, saved) : await buildHlod(cityRoot, { pool });
if (!saved) await saveToCache(key, exportHlod(hlod));
```

- 保存データ（`ArrayBuffer`）には **ビルドで生成したものだけ** が入ります。
  - メッシュ LoD: 各レベルの index と誤差（非インデックスのジオメトリは溶接後の頂点も）
  - HLOD: 階層・誤差・proxy のメッシュ
  - 元のモデルやマテリアル、テクスチャは入らないので、モデルは普段どおり読み込み、保存データと一緒に渡してください。
- 読み込み時はメッシュを走査順に対応付け、頂点数・三角形数で照合します。モデルが違うと例外を投げるので、
  キャッシュのキーにはモデルの URL や更新日時・バージョンを含め、例外のときはビルドし直してください。
- オプション（`ratios` など）はビルド時の値が保存データに入ります。違う設定で使いたいときはビルドし直します。
  `importLod` で変えられるのは `inPlace` と `hysteresis` だけです。
- 結果は `buildLodAsync` / `buildHlod` と同じです（テストで index・誤差・選択結果が一致することを確認しています）。
- `importLod` / `importHlod` は同期で、メインスレッドで動きます（コピーはせず、データの配列をそのまま使います）。

### 保存先

ブラウザでは IndexedDB に `ArrayBuffer` をそのまま入れられます。

```ts
function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('lod-cache', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('data');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveToCache(key: string, data: ArrayBuffer): Promise<void> {
  const db = await openDb();
  const transaction = db.transaction('data', 'readwrite');
  transaction.objectStore('data').put(data, key);
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
  });
}

async function loadFromCache(key: string): Promise<ArrayBuffer | undefined> {
  const db = await openDb();
  return new Promise((resolve) => {
    const request = db.transaction('data').objectStore('data').get(key);
    request.onsuccess = () => resolve(request.result as ArrayBuffer | undefined);
    request.onerror = () => resolve(undefined);
  });
}
```

ビルド時（Node やビルドスクリプト）に作ってモデルの隣に置き、`fetch` で読む使い方もできます。

### データの大きさ

保存データの大きさは、生成したもの（GPU に置くバッファ）とほぼ同じです。

| 対象                                      | 保存データ | gzip 後 |
| ----------------------------------------- | ---------- | ------- |
| メッシュ LoD（生成サンプル, 83 万三角形） | 8.7 MB     | -       |
| HLOD（生成した街 40x40, 5,649 メッシュ）  | 99 MB      | 17.8 MB |
| HLOD（Sponza, 103 メッシュ）              | 7.3 MB     | -       |

HLOD の proxy は頂点属性（位置・法線・UV・焼き込み色）を Float32 で持つので大きくなりますが、よく圧縮できます。
ネットワーク越しに配る場合はサーバの gzip / brotli 圧縮を有効にするか、ブラウザの `CompressionStream` で
圧縮して保存してください。

```ts
const gzip = (data: ArrayBuffer) =>
  new Response(new Blob([data]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
const gunzip = (data: ArrayBuffer) =>
  new Response(
    new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip')),
  ).arrayBuffer();
```

### 形式の互換性

保存データの先頭には形式のバージョンが入っています。ライブラリの更新で形式が変わると、古いデータは例外になります
（0.x の間はマイナーバージョンで変わることがあります）。そのときはビルドし直して保存し直してください。

## ビルドの中断

`buildLodAsync` と `buildHlod` は `signal`（`AbortSignal`）で中断できます。別のモデルを開いたときなど、
作りかけのビルドを止めるのに使います。

```ts
let controller: AbortController | null = null;

async function open(url: string) {
  controller?.abort(); // 前のビルドを止める
  const current = new AbortController();
  controller = current;
  const gltf = await loader.loadAsync(url);
  try {
    const { root } = await buildLodAsync(gltf.scene, { pool, signal: current.signal });
    scene.add(root);
  } catch (error) {
    if (current.signal.aborted) return; // 中断された
    throw error;
  }
}
```

- 中断すると Promise は `signal.reason`（既定では `AbortError` の `DOMException`）で reject されます。
- 待ち行列のジョブは取り除き、実行中のジョブはその Worker を終了します（次のジョブで新しい Worker が作られます）。
  共有の `SimplifyWorkerPool` は中断の後もそのまま使えます。
- 入力は変更されません（`inPlace: true` でも、置き換えは全レベルがそろってから行うため）。
