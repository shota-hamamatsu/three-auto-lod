# バンドラと Worker

簡略化は Web Worker で行います。Worker は次の形で作られます。

```ts
new Worker(new URL('./simplify.worker.js', import.meta.url), { type: 'module' });
```

この形は **Vite** と **webpack 5** が解釈し、Worker を別ファイルとしてバンドルします。追加の設定は不要です
（Vite 8 の dev / build、webpack 5 で確認済み）。

## Worker プール

```ts
import { SimplifyWorkerPool } from 'three-auto-lod';

const pool = new SimplifyWorkerPool({
  size: 4, // 既定: min(4, CPU コア数 - 1)
  parallelLevelsMinTriangles: 100_000, // これ以上のジオメトリはレベルを複数 Worker で分担
});

await buildLodAsync(a, { pool });
await buildHlod(b, { pool });
pool.dispose();
```

`pool` を渡さないと、ビルドごとに一時的なプールを作って終わったら破棄します。何度もビルドするなら
プールを使い回すと Worker の起動コストを省けます。

## 他のバンドラ・特殊な構成

`new URL(..., import.meta.url)` を解釈しないバンドラや、Worker を別の場所から配信したい場合は、
`createWorker` で Worker の作り方を差し替えます。

```ts
const pool = new SimplifyWorkerPool({
  createWorker: () => new Worker('/assets/simplify.worker.js', { type: 'module' }),
});
```

Worker のエントリはパッケージの `three-auto-lod/worker`（`dist/worker/simplify.worker.js`）です
（three.js を import しないので、Worker のバンドルに three は入りません）。たとえば Vite の `?worker` を使う場合:

```ts
import SimplifyWorker from 'three-auto-lod/worker?worker';

const pool = new SimplifyWorkerPool({ createWorker: () => new SimplifyWorker() });
```

## Node

Node には Web Worker がないので、同期版の `buildLod` を使います（`await initSimplifier()` が必要）。
HLOD の構築には Worker（または Worker 互換のオブジェクトを返す `createWorker`）が必要です。
