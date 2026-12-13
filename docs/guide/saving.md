# Saving and cancelling

## Saving build results

Simplifying and building an HLOD take hundreds of milliseconds to seconds on every load. Save the
result of a build once, and rebuild from it next time **without simplifying** (no simplification in workers, no
meshoptimizer simplifier initialization).

![Build and save on the first run, and rebuild from the saved data next time](/images/save-load.en.svg)

_From the second run on, no simplification in workers is needed_

```ts
import { buildLodAsync, exportLod, importLod } from 'three-auto-lod';

const gltf = await loader.loadAsync(url);
const saved = await loadFromCache(url); // your own cache (example below)

const result = saved
  ? await importLod(gltf.scene, saved)
  : await buildLodAsync(gltf.scene, { pool });
if (!saved) await saveToCache(url, await exportLod(result));

scene.add(result.root);
updateLodThresholds(result.root, camera, renderer.domElement.clientHeight, 2);
```

HLOD works the same way.

```ts
import { buildHlod, exportHlod, importHlod } from 'three-auto-lod';

const { hlod } = saved
  ? await importHlod(cityRoot, saved, { pool })
  : await buildHlod(cityRoot, { pool });
if (!saved) await saveToCache(key, await exportHlod(hlod));
```

- The saved data (an `ArrayBuffer`) holds **only what the build generated**.
  - Mesh LoD: the index and error of each level (plus the welded vertices of non-indexed geometries)
  - HLOD: the hierarchy, errors and proxy meshes
  - The original model, materials and textures are not included: load the model as usual and pass it together with the data.
- On import, meshes are matched in traversal order and checked by vertex and triangle counts. A
  different model throws, so include the model's URL and a date or version in the cache key, and
  build again when it throws.
- Options (`ratios` and so on) are saved with the data. To use other settings, build again.
  `importLod` only lets you change `inPlace` and `hysteresis`.
- The result is the same as with `buildLodAsync` / `buildHlod` (tests check that indices, errors
  and selections match). Mesh LoD data is lossless. HLOD proxy positions and UVs are stored with a
  precision far below the proxy error ([Saved data format](/logic/saved-data)), so they differ
  very slightly from the built ones.
- All four functions return a `Promise` and accept `{ signal }` (an `AbortSignal`, see
  [Cancelling a build](#cancelling-a-build)). The main-thread part runs in short slices that yield
  to the event loop, so they do not block rendering or input.
- `importHlod` decompresses the proxies in Web Workers (`ImportHlodOptions`): pass your
  `SimplifyWorkerPool` as `pool` to reuse its workers (it works even without a global `Worker`,
  e.g. with a custom `createWorker`), otherwise a temporary pool is created where `Worker` exists,
  for data with more than 2 MB of proxies. With `workers: false`, without `Worker` and no `pool`,
  or when a worker fails, it decompresses on the main thread instead, with the same result. It
  never waits for a pool busy with other jobs (such as a build): parts still queued when they are
  needed are decompressed on the main thread. 100x100
  city (35,299 meshes): 0.5–0.6 s, about 0.45 s of it on the main thread (0.9–1.0 s without
  workers). `importLod`, `exportLod` and `exportHlod` run on the main thread (a mesh LoD import takes
  milliseconds).

### Where to store it

In the browser, IndexedDB stores an `ArrayBuffer` as it is.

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

You can also create the data ahead of time (in Node or a build script), put it next to the model
and load it with `fetch`.

### Size

Vertices and indices are compressed with the meshoptimizer codecs
([Saved data format](/logic/saved-data)).

| Target                                       | Saved data | gzipped |
| -------------------------------------------- | ---------- | ------- |
| Mesh LoD (generated sample, 830 K triangles) | 3.0 MB     | 1.4 MB  |
| HLOD (generated 40x40 city, 5,649 meshes)    | 15.5 MB    | 6.2 MB  |
| HLOD (generated 100x100 city, 35,299 meshes) | 108 MB     | 44 MB   |
| HLOD (Sponza, 103 meshes, with the atlas)    | 4.3 MB     | 3.5 MB  |

The data still compresses with gzip / brotli. When serving it over the network, enable them on the
server, or compress it with the browser's `CompressionStream` before storing it.

```ts
const gzip = (data: ArrayBuffer) =>
  new Response(new Blob([data]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
const gunzip = (data: ArrayBuffer) =>
  new Response(
    new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip')),
  ).arrayBuffer();
```

### Compatibility

The data starts with a format version (currently 4). When an update of the library changes the
format, importing old data rejects (during 0.x this can happen in a minor version). Build again and
save it again in that case, for example:

```ts
const result =
  (await importLod(gltf.scene, saved).catch(() => undefined)) ?? // old or other data
  (await buildLodAsync(gltf.scene, { pool }));
```

## Cancelling a build

`buildLodAsync` and `buildHlod` (and `importLod` / `importHlod` / `exportLod` / `exportHlod`) can be
cancelled with `signal` (an `AbortSignal`), for example to stop a build in progress when another model
is opened.

```ts
let controller: AbortController | null = null;

async function open(url: string) {
  controller?.abort(); // stop the previous build
  const current = new AbortController();
  controller = current;
  const gltf = await loader.loadAsync(url);
  try {
    const { root } = await buildLodAsync(gltf.scene, { pool, signal: current.signal });
    scene.add(root);
  } catch (error) {
    if (current.signal.aborted) return; // cancelled
    throw error;
  }
}
```

- When aborted, the promise rejects with `signal.reason` (by default a `DOMException` named `AbortError`).
- Queued jobs are removed, and running jobs have their workers terminated (new workers are created
  for the next jobs). A shared `SimplifyWorkerPool` stays usable after an abort.
- The input is not modified (even with `inPlace: true`, since meshes are only replaced once all
  levels are ready).
