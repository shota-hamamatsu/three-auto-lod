# Bundlers and workers

Simplification runs in Web Workers. The worker is created like this:

```ts
new Worker(new URL('./simplify.worker.js', import.meta.url), { type: 'module' });
```

**Vite** and **webpack 5** understand this form and bundle the worker as a separate file. No extra
configuration is needed (checked with Vite 8 dev / build and webpack 5).

## Worker pool

```ts
import { SimplifyWorkerPool } from 'three-auto-lod';

const pool = new SimplifyWorkerPool({
  size: 4, // default: min(4, CPU cores - 1)
  parallelLevelsMinTriangles: 100_000, // geometries this large split their levels across workers
});

await buildLodAsync(a, { pool });
await buildHlod(b, { pool });
pool.dispose();
```

Without `pool`, each build creates a temporary pool and disposes it when done. If you build many times,
reusing a pool saves the cost of starting workers.

## Other bundlers and special setups

For bundlers that do not understand `new URL(..., import.meta.url)`, or to serve the worker from
somewhere else, replace how the worker is created with `createWorker`.

```ts
const pool = new SimplifyWorkerPool({
  createWorker: () => new Worker('/assets/simplify.worker.js', { type: 'module' }),
});
```

The worker entry is the package's `three-auto-lod/worker` (`dist/worker/simplify.worker.js`)
(it does not import three.js, so three is not included in the worker bundle). For example, with Vite's `?worker`:

```ts
import SimplifyWorker from 'three-auto-lod/worker?worker';

const pool = new SimplifyWorkerPool({ createWorker: () => new SimplifyWorker() });
```

## Node

Node has no Web Workers, so use the synchronous `buildLod` (requires `await initSimplifier()`).
Building an HLOD needs workers (or a `createWorker` that returns a worker-compatible object).
