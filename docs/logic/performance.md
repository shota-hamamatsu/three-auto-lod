# Performance

All numbers are reference values on an RTX 4060. Frame times vary between runs with GPU clocks and the like, so
comparisons **keep both variants loaded and measure them alternately**.

## Mesh LoD

| Item                                                        | Result                                                                |
| ----------------------------------------------------------- | --------------------------------------------------------------------- |
| Rendering (generated sample, about 7.4 M triangles)         | Without LoD about 1.6 ms → with LoD about 0.55 ms (220 K triangles)   |
| Building (4 geometries, 830 K triangles in total)           | Main thread 1.4–1.8 s (UI frozen) → 4 workers 0.6–0.8 s, 0 Long Tasks |
| Longest Long Task on a huge mesh (4.2 M triangles, indexed) | 270 ms → 63 ms (preparing moved to the worker)                        |
| Same (1 M triangles, non-indexed)                           | 345 ms → 66 ms                                                        |
| Build time of 4.2 M triangles × 4 levels                    | 1 worker 16.4 s → level parallelism 6.1–6.4 s                         |

## HLOD (generated 40x40 city: 5,649 meshes, 1.83 M triangles)

Build: 1,023 proxies in about 0.97 s (4 workers), no Long Task.

Moving the merge to the workers took merging on the main thread from 400–440 ms to 18 ms (only preparing the list of
inputs), and the longest Long Task during the build from 61–80 ms to none (build time 0.90 s → 0.97 s).

While the camera is still, `update` does not redo the selection, so it takes almost no time whatever the node count.

### Rendering (one frame of update + render + GPU sync)

With and without HLOD (a group per material, no baking):

| View        | Without HLOD          | HLOD                 |
| ----------- | --------------------- | -------------------- |
| Top-down    | 11.5 ms / 5,650 calls | 1.3 ms / 129 calls   |
| Oblique     | 13.2 ms               | 2.4 ms / 474 calls   |
| Near ground | 13.4 ms / 4,003 calls | 7.3 ms / 1,022 calls |

Visual: the pixel difference from no HLOD (RGB difference > 30) is 0.13% at pixelError 2 and 0.22% even at 8.

### Vertex color baking

8 materials baked. Total draw calls of leaf proxies 2,758 → 512 (one per proxy).
Median frame time measured alternately under the same conditions (a separate measurement from the table above):

| View        | No baking             | Baking              |
| ----------- | --------------------- | ------------------- |
| Near ground | 3.34 ms / 1,022 calls | 2.58 ms / 233 calls |
| Oblique     | 2.55 ms / 857         | 1.54 ms / 119       |
| Top-down    | 1.35 ms / 129         | 1.27 ms / 17        |

Pixel difference 0.3–0.7% (higher by the amount roughness is averaged). Build time and Long Tasks unchanged (0.55 s / 0).

### Baking the average texture color

A city where 3 of 5 building materials have a window texture. Total leaf draw calls 1,291 → 512.

| View        | Not baked           | Baked as average color |
| ----------- | ------------------- | ---------------------- |
| Near ground | 2.31 ms / 550 calls | 1.58 ms / 233 calls    |
| Oblique     | 1.89 ms / 430       | 1.25 ms / 120          |
| Above       | 1.41 ms / 240       | 1.05 ms / 61           |

Visual: averaged over 8x8 / 16x16 pixel blocks the difference from no HLOD is 0% (the average color is right), but
per pixel it is 20.7% in the oblique view (the window pattern becomes a flat color; 1.0% when not baked). The
"texture detail error" below keeps this down.

### Texture detail error

Pixel difference from no HLOD and draw calls in the city with window textures:

| View        | Textures not baked | Baked, no detail error | Baked, tol 0.02 | Baked, tol 0.01 |
| ----------- | ------------------ | ---------------------- | --------------- | --------------- |
| Near ground | 563 calls / 0.44%  | 239 / 5.9%             | 476 / 0.42%     | 563 / 0.40%     |
| Oblique     | 427 / 0.95%        | 120 / 19.1%            | 309 / 2.17%     | 427 / 0.82%     |
| Above       | 244 / 0.47%        | 62 / 5.5%              | 94 / 3.48%      | 244 / 0.39%     |
| Top-down    | 65 / 0.48%         | 17 / 0.50%             | 17 / 0.50%      | -               |

With the detail error, draw calls are always at or below "not baked", and approach "not baked" as the tolerance
goes down. The first implementation (one kind of proxy, with detail added to the error) went all the way down to
the originals at distances where the baked version could not be used, reaching 1,426 calls in the oblique view.
Putting the textured proxy in between solved this.

## Cross-fade

| Item                                                  | Result                                                                                                           |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Complementarity (changed pixels at the halfway point) | Before 50% / after 50% / neither 0%                                                                              |
| Shadows (BasicShadowMap, pixels whose shadow changes) | Before 50% / after 50% / 0% (without dither: before 99% / after 1%)                                              |
| Shadows (glTF viewer)                                 | Before 54% / after 46% / 0% (without dither: 93.5% / 6.5%)                                                       |
| Shadows (VSMShadowMap)                                | Median progress of a disappearing shadow at 25 / 50 / 75% of the fade: 0 / 0.34 / 0.65 (always 0 without dither) |

Both the old and the new are drawn while fading, so draw calls increase temporarily (for example 476 → 513 near the ground).

### The first frame of a fade (423 meshes start fading at once)

| Approach                                 | Time                               |
| ---------------------------------------- | ---------------------------------- |
| No precompile                            | 36–47 ms (programs go from 3 to 6) |
| Clones per (mesh, material) + precompile | About 32 ms                        |
| Shared clones + precompile               | 18–21 ms (no new programs)         |

Later frames take 6–9 ms. With shared clones, `update` takes 0.3 ms.
What remains is mostly uploading proxy geometries drawn for the first time to the GPU: even without fading
(`fadeDuration` 0), the first frame of the same switch takes 7–13 ms (2–3 ms afterwards).

Precompiling itself takes about 0.3 s for 17 variants × 30 = 510 materials in the city, and about 0.08 s for
4 variants / 120 materials in the glTF viewer (asynchronous, since it uses `compileAsync`). With shadows, the city
adds 60 shadow materials.

## Loading saved data

Data saved with `exportLod` / `exportHlod`, loaded with `importLod` / `importHlod` ([Saving and cancelling](/guide/saving)).
Indices, errors and selections match the build (HLOD proxy positions and UVs are stored on a grid finer than the
error, see [Saved data format](/logic/saved-data)).

| Target                                       | Build              | From saved data | Saved data | gzipped |
| -------------------------------------------- | ------------------ | --------------- | ---------- | ------- |
| Mesh LoD (generated sample, 830 K triangles) | 1.35 s (4 workers) | 12 ms           | 3.0 MB     | 1.4 MB  |
| HLOD (generated 40x40 city)                  | 0.97 s (4 workers) | 0.18 s          | 15.5 MB    | 6.2 MB  |
| HLOD (Sponza, with the atlas)                | 1.2 s              | 15 ms           | 4.3 MB     | 3.5 MB  |

Compressing the data (format version 3) and making the import asynchronous, before → after (`examples/hlod`,
render loop paused while measuring, Long Tasks API, 3 runs each):

| City                    | Saved data       | gzipped         | `exportHlod`                          | `importHlod`         | Longest Long Task of the import |
| ----------------------- | ---------------- | --------------- | ------------------------------------- | -------------------- | ------------------------------- |
| 40x40 (5,649 meshes)    | 75.0 → 15.5 MB   | 15.5 → 6.2 MB   | 39 ms → 0.72 s (no Long Task)         | 54–60 ms → 0.18 s    | 59 ms → none                    |
| 100x100 (35,299 meshes) | 511.2 → 108.4 MB | 101.3 → 43.9 MB | 0.24 s → 4.7 s (longest task ≤ 53 ms) | 0.31–0.49 s → 1.15 s | 494 ms → ≤ 51 ms (mostly none)  |

The import used to be one synchronous task; it now yields every few milliseconds, so nothing blocks for long, but it
takes longer in total (about half of it is decompressing). Exporting is slower because encoding runs at about
240 MB/s; it runs once after a build, in the background of the page. Earlier, storing proxy normals and vertex colors
as 8-bit integers (`quantizeProxies`) had taken the city from 99 MB to 66 MB (75 MB with the atlas added later).

### Decompressing in workers (0.3)

`importHlod` decompresses the proxies in workers ([Saved data format](/logic/saved-data#asynchronous-import-and-export)).
`examples/hlod`, render loop paused, the three ways alternated, 3 runs each (16 logical cores, pools of 4 workers).
Main-thread time adds up the slices of the import (an upper bound: it includes short waits for the workers).

| Data                                | Main thread only (`workers: false`) | Shared pool (`pool`)           | Temporary pool                 |
| ----------------------------------- | ----------------------------------- | ------------------------------ | ------------------------------ |
| 100x100 city (108 MB, 8,191 nodes)  | 0.90–1.01 s (main 0.85–0.90 s)      | 0.50–0.65 s (main 0.42–0.49 s) | 0.47–0.79 s (main 0.39–0.52 s) |
| 40x40 city (15.5 MB, 1,023 nodes)   | 108–124 ms                          | 61–63 ms                       | 91–264 ms                      |
| Sponza (4.3 MB, proxies under 2 MB) | 10–14 ms                            | 7–12 ms                        | 10–12 ms (no pool created)     |

Main thread for the 100x100 city, by step (one run each): building the proxies 678 → 98 ms, copying the chunks for the
workers 47 ms (new), checking the model and opening the data about 70 ms, and cloning the 35,299 originals 190–220 ms,
now the largest part. No Long Task with the main thread only or a shared pool; the temporary pool had one or two
(51–76 ms) in two of the three runs, while its workers started. The imported HLOD exports to the same bytes as the
saved data in all three ways.

A pool shared with a build: the import used to wait behind the build's jobs. Now at most two chunks per worker are in
flight (instead of all of them, about 100 MB of copies for the 100x100 city). Chunks are only sent while no other job
waits in the pool's queue or holds all of its workers (sending resumes when the pool is free again), and chunks still
queued when their nodes are reached are decoded on the main thread. 100x100 city, 3 runs each, the modes alternated in
one session:

| Pool                                          | Main thread only | Shared pool (`pool`)        | Temporary pool |
| --------------------------------------------- | ---------------- | --------------------------- | -------------- |
| Idle                                          | 0.99–1.16 s      | 0.62–0.86 s (all 23 chunks) | 0.63–0.76 s    |
| Building the same city (started 0.8 s before) | 1.34–1.52 s      | 1.13–1.29 s (no chunk sent) | —              |

Before these changes the shared pool took 1.31–1.36 s while building, against 1.09–1.19 s for the main thread only
(another session). The idle times are slower than in the first table on this page in every mode, including the main
thread only, whose code did not change. Without the limit on chunks in flight, the shared pool took 0.54–0.75 s
against 0.70–0.80 s with it (4 alternated runs; within the noise, so the limit stays).

## A real model (Sponza, glTF Sample Assets)

103 meshes, 262 K triangles, 25 textured materials (1024², including alpha test).

| Item                      | Result                                                                                               |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| Mesh LoD build            | 57 geometries in 149 ms (40 skipped as too small, 6 not reduced enough)                              |
| Mesh LoD quality          | Pixel difference from no LoD (RGB difference > 30): 0.07% (pixelError 1) / 0.51% (2) / 0.59% (4)     |
| HLOD build                | 15 nodes in 1.2 s (0.7 s when the textures are already analysed)                                     |
| HLOD main-thread blocking | Splitting the texture analysis (average color, detail, atlas tiles): longest Long Task 165 ms → none |
| Locked node borders       | 48 vertices                                                                                          |

Texture analysis no longer relies on browser downscaling (which averages sRGB values) and averages in linear space,
which takes about 15 ms per texture (about 0.4 s for the 25 `map`s; roughness / metalness maps are read at 256 texels,
about 4 ms each).

With and without the texture atlas (22 textures, 256² tiles), pixel difference from no HLOD and what is drawn (no
HLOD: 262 K triangles / 104 calls):

| View          | Without atlas             | With atlas                | Pixel difference (both) |
| ------------- | ------------------------- | ------------------------- | ----------------------- |
| Far           | 29 K triangles / 56 calls | 29 K triangles / 13 calls | 0.01% or less           |
| From outside  | 113 K / 82                | 113 K / 53                | 0.00%                   |
| Oblique above | 189 K / 90                | 189 K / 74                | 0.00%                   |
| From above    | 89 K / 72                 | 89 K / 39                 | 0.01%                   |

Sponza's textures have large detail, so the baked proxies (average colors) are rarely used, but the atlas proxies are,
with as many draw calls as the baked ones (4 / 8 / 11 / 17 per depth, against 25 / 44 / 52 / 62 for the textured ones).

The brightness of the root proxy seen from above (relative to the originals) was 0.23 before roughness / metalness
maps were taken into account (drawn as metal, nearly black), and is 0.98 for the baked proxy and 0.95 for the atlas
proxy after.

## More real models (glTF Sample Assets)

Materials that cannot be baked or put in the atlas.

| Model          | Contents                                                                | Findings                                                                                                                                                                                               |
| -------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ABeautifulGame | 49 meshes, 1.5 M triangles, 17 materials (13 textured, 2 glass)         | The glass (`transmission`) was baked as an opaque color; it is now kept as its own draw call (root proxy 1 → 3 calls). Pixel difference of the root proxies: atlas 2.79 → 2.64%, textured 1.61 → 1.47% |
| (same, Phong)  | The same meshes with `MeshPhongMaterial`, as the OBJ / FBX loaders make | Phong / Lambert were not baked at all (root proxy 14 calls in every variant). Now baked: baked / atlas proxies 1 / 2 / 4 calls per depth; brightness of the baked root proxy 0.999                     |
| FlightHelmet   | 6 meshes, 95 K triangles, 6 textured materials (1 double-sided)         | As expected: the double-sided material keeps its call (root proxy 2 calls)                                                                                                                             |

Mesh LoD on ABeautifulGame (3 x 3 copies): 8 geometries in 329 ms (4 workers), no Long Task.

## Very large scene (generated 100x100 city: 35,299 meshes, 11.5 M triangles)

| Item                               | Result                                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Build                              | 8,191 nodes in 6.1 s (4 workers)                                                                       |
| Longest Long Task during the build | 435 ms → 50 ms (splitting, cloning the originals and border locking now yield to the event loop)       |
| Saved data / `exportHlod`          | 511 MB → 108 MB (gzipped 44 MB) / 4.7 s in short tasks ([Loading saved data](#loading-saved-data))     |
| `importHlod`                       | 0.42 s synchronous → 1.15 s in short tasks (longest Long Task 494 → ≤ 51 ms) → 0.5–0.65 s with workers |
| `update` while the camera moves    | 0.2–0.3 ms (8,191 nodes; 40x40 city: 0.1 ms)                                                           |

Rendering (one frame of update + render + GPU sync, median, measured alternately; canvas 2060 x 1674):

| View        | Without HLOD                    | HLOD                         | 40x40 city (without → HLOD) |
| ----------- | ------------------------------- | ---------------------------- | --------------------------- |
| Top-down    | 88.6 ms / 35,300 calls / 11.5 M | 15.0 ms / 129 calls / 0.87 M | 13.7 → 6.3 ms               |
| Oblique     | 70.7 ms / 28,788 calls / 9.3 M  | 17.9 ms / 275 calls / 0.84 M | 9.9 → 3.0 ms                |
| Near ground | 42.4 ms / 14,176 calls / 4.6 M  | 13.4 ms / 500 calls / 0.50 M | 6.2 → 3.1 ms                |

## Many instances (`InstancedLod`)

An `InstancedMesh` of a sphere (16 K triangles) on a grid, built with `buildLodAsync` (default ratios), camera near
the ground inside the grid, pixelError 2.

| Instances | Build               | `update` (moving / still) | Frame without LoD          | Frame with LoD           |
| --------- | ------------------- | ------------------------- | -------------------------- | ------------------------ |
| 10,000    | 28 ms, no Long Task | 0.1 / 0.1 ms              | 20.0 ms / 161 M triangles  | 1.7 ms / 6.0 M triangles |
| 100,000   | 36 ms, no Long Task | 1.1 / 1.6 ms              | 205.7 ms / 1.6 G triangles | 15.8 ms / 49 M triangles |

Almost all instances use the coarsest level (482 triangles), and instances outside the view are drawn too
(`frustumCulling` off), so with 100,000 instances the coarsest level dominates the frame.

## Per-instance frustum culling (`InstancedLod`)

`InstancedLod` with 99,856 spheres (64 × 32 segments, 4 levels, 316 × 316 grid 4 units apart), 1024 × 768 at
device pixel ratio 2, `fadeDuration` 0. One frame is update + render + GPU sync (median), with
`frustumCulling` off and on measured alternately.

| View                                           | Off                     | On (`frustumCulling`)                                        |
| ---------------------------------------------- | ----------------------- | ------------------------------------------------------------ |
| Inside the field, looking along it             | 39.5 M triangles, 14 ms | 9.5 M triangles (75,847 culled), 4.6–4.8 ms                  |
| Above a corner, about 70% of the field in view | 39.4 M triangles, 14 ms | 27.6 M triangles (30,008 culled), 10.5 ms                    |
| Inside, rotating 0.5° per frame for 60°        | 14–15 ms                | 5.8–8.8 ms; instance buffers rewritten 5 times in 120 frames |

Without culling, most of the triangles are off-screen instances at the coarsest level. `update` alone takes about
0.9 ms (off) and 1.0 ms (on) per frame for the 99,856 instances while the camera moves, and the culling test is
skipped while the camera is still. Culling is lazy with a margin (`cullingMargin`, 0.2 by default), so a rotating
camera rewrites the instance buffers only every 10° or so instead of every frame.

In the glTF viewer (30 × 30 instanced grid, 3,600 instances), turning culling on drew 9.9 / 15.6 / 14.4 M triangles
instead of 22.3 M in three views, with no pixel difference.
