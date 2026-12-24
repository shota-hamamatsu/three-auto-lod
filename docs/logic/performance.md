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

### Animated models (0.5) {#animated-models}

Skinned models of the three.js examples, levels of 10% and 3% of the triangles, posed at 3–4 times of their animations.
"Measured" is the distance that 99% of the sampled original vertices stay within of the posed level, "reported" the level
error that decides the switch distance; both in 1/1000 of the height.

| Model    | 10%: triangles | reported | measured | 3%: triangles | reported | measured |
| -------- | -------------- | -------- | -------- | ------------- | -------- | -------- |
| Michelle | 2,809          | 12.8     | 6.8      | 843           | 49.4     | 55.9     |
| Soldier  | 1,117          | 37.7     | 18.1     | 335           | 119.0    | 44.9     |
| Xbot     | 4,910          | 6.8      | 4.2      | 1,472         | 82.6     | 71.6     |

Without the probe poses (`deformationWeight: 0`), the 3% level of Xbot reported 18.2 with 71.6 measured, so it was shown
about 4 times too close. With them only the 3% level of Michelle is slightly above its error (13%).
Models with morph targets (levels of 25%, 5 poses): Facecap reported 16.9, measured 10.9; Horse 76, 49.

The probe poses do not change the build time measurably (Michelle, 28 K triangles × 4 levels: 416 → 408 ms; Xbot, 49 K:
352 → 345 ms; median of 7, alternated).

100 animated copies of Michelle, all posed by an `AnimationMixer`, alternated: 2.45 M → 0.27 M triangles, 13.1 → 12.0 ms per
frame. Most of the frame is CPU work that LoD does not reduce (mixers 3.1 ms, bones, 87 draw calls); the fewer
triangles matter more on weaker GPUs, with shadows, and for heavier characters.

Cross-fades of skinned and morphed meshes, halfway: 50 / 50 / 0% (before / after / neither) for colors and for shadows, on
WebGL and WebGPU.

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

`frustumCulling` (off by default since 0.4, so that objects outside the view keep casting shadows), inside the city
looking along it while the camera turns, measured alternately: off 6.2 ms per frame (`update` 0.5 ms, 728 originals
selected, 292 calls), on 4.9 ms (`update` 0.4 ms, 243 originals, 290 calls, 31 nodes culled). The draw calls barely
change because three.js culls the meshes outside the view anyway; with it off, the renderer only visits more of them.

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

Programs added on the first fade of a test scene (an `AutoLod` and an `Hlod` with shadows, levels and proxies
not drawn before), counted with `renderer.info.programs` before / during / after the fade:

| three | Precompile compiled             | LoD     | HLOD         |
| ----- | ------------------------------- | ------- | ------------ |
| r170  | Fade clones only (before 0.3)   | 12 → 13 | 16 → 16 → 17 |
| r170  | Also own and plain shadow (0.3) | 13 → 13 | 17 → 17 → 17 |
| r187  | Fade clones only (before 0.3)   | 12 → 13 | 16 → 16 → 17 |
| r187  | Also own and plain shadow (0.3) | 13 → 13 | 17 → 17 → 17 |

In the examples (glTF viewer 12 → 12, HLOD viewer 15 → 15, with shadows) no program was added either way, because
the levels and proxies had already been drawn.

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

Cloning the originals (0.3): `Mesh.clone()` constructs each mesh with a default geometry and material, which `copy`
then replaces. The clones are now constructed with the original's geometry and material (the same mesh otherwise;
build and import share this code). The clone loop alone, the two ways alternated, 6 runs each: 35,299 meshes
134–159 → 98–116 ms, 141,200 meshes (200x200 city) 522–605 → 385–562 ms. Most of what is left is the `Object3D`
constructor itself (35,299 empty `Object3D`s take 71–91 ms). The whole import with a shared pool, same session:
100x100 city 522–649 → 456–675 ms (median 569 → 500 ms, within the run-to-run spread), 200x200 city 2.32–2.35 →
1.94–2.11 s. The Long Tasks did not change.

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

Is the worker path worth keeping? 100x100 city, render loop paused, the three ways alternated, 9 runs each (another
session):

| Way                                 | `importHlod` (median / min) | Runs with a Long Task | Longest Long Task |
| ----------------------------------- | --------------------------- | --------------------- | ----------------- |
| Main thread only (`workers: false`) | 925 / 880 ms                | 1 of 9                | 73 ms             |
| Temporary pool (default)            | 559 / 487 ms                | 4 of 9                | 281 ms            |
| Shared pool (`pool`)                | 651 / 457 ms                | 6 of 9                | 119 ms            |

The workers save about 40% of the import (0.37 s here, more than 2 s for the 200x200 city), so they stay. The main
thread only already yields in short slices, so the workers make the import shorter, not smoother.

The worker ways had more Long Tasks than the main thread only, unlike the first table. Where the slices stalled
(gaps between the slicer's checks, with their stacks):

- Opening the data (`ContainerReader.open`, mostly the header): one task of 43–54 ms in every way, just under or over
  the 50 ms of a Long Task.
- Starting the worker decoding: planning the chunks over the 8,191 nodes (about 25 ms, not sliced), then copying and
  sending the first 8 chunks of 4 MB in the same task (and creating the workers of a temporary pool): 50–56 ms.
- The longer ones (73–281 ms) came in the middle of building the proxies, at a different node each time, and only when
  the runs followed each other: with 8 s idle before each run, none of 8 worker runs had them (4 of 8 without). Most
  likely garbage collection of the previous runs (each leaves 35,299 cloned meshes and 108 MB of chunk copies, in a
  heap of about 790 MB), so not something a single import meets.

The chunks are now planned in slices and sent one per task (0.3). 8 s idle before each run, 3 runs each: no Long Task
left apart from opening the data (45–54 ms, 1 of 3 runs in each way); temporary pool 597–713 ms, shared pool 609–641 ms,
main thread only 1.01–1.17 s (before: 601–646 ms and 587–591 ms with the pools).

### Smaller header (0.4)

Opening the data parses the JSON header in one task. For the 100x100 city it was 11.3 MB (a tenth of the data):
3.9 MB listed the 49,148 arrays, and 4.0 MB described the proxy attributes, mostly repeating `normalized: false` /
`float16: false`. Opening took 43–54 ms (`JSON.parse` 37–46 ms), a Long Task in some runs. Format version 5 stores
the list of arrays as a binary table (0.6 MB) and leaves false flags out: the JSON is 6.2 MB and the data
107.9 → 103.4 MB. 9 runs, the three ways alternated, 8 s idle before each: opening takes 30–42 ms, and no Long Task
came from it (before: 1 of 3 runs in each way). Writing the attributes as arrays instead of objects would take the
JSON to about 4.5 MB (`JSON.parse` 17 ms against 21 ms, measured on a rewritten header), not worth a less readable
format.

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

### Materials that cannot be baked (0.3)

`examples/hlod` with `?url=` (glTF Sample Assets). "Root" is the root proxy, compared with the originals at the distance
where it is selected (pixels differing by more than 30 in RGB, relative to the pixels the model covers).

| Model                     | Contents                                                                                                        | Findings                                                                                                                                                                                                                                                                                      |
| ------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TextureTransformMultiTest | 29 meshes: texture transforms, a second UV set, unlit, emissive and clearcoat materials, an untextured backdrop | **Bug**: the backdrop has no `uv`, so the proxies of its nodes had no `uv` at all (and never `uv1`): every textured material kept in them sampled one texel (labels and check marks went flat gray). Fixed: missing UVs are filled with 0 instead. The atlas proxy now exists (12 → 11 calls) |
| CarConcept                | 109 meshes, 213 K triangles, 23 materials: glass, double-sided clearcoat paint, emissive maps                   | As expected: 8 materials baked, the others keep their calls (root 16 calls instead of 109). Root pixel difference 0.7% of the screen near the car. Precompiling the fades: 2,190 materials (73 variants), 1.4 s the first time (asynchronous, no Long Task)                                   |
| TransmissionTest          | 22 meshes, 129 K triangles, 12 glass materials (some alpha-tested and textured)                                 | Root 14 calls (one per material, 46 → 30 with the transmission pass). The alpha-tested spheres differ in 43–47% of their pixels (the hole pattern moves with the simplified surface; 43% also without transmission), the rest about 5%: a limitation of the geometric error                   |
| AlphaBlendModeTest        | 9 meshes: opaque, blended and alpha-tested double-sided materials                                               | As expected: one leaf, 6 calls, 0.2% difference                                                                                                                                                                                                                                               |
| StainedGlassLamp (KTX2)   | 8 meshes, 35 K triangles, Basis Universal (KTX2) textures, emissive maps, glass                                 | The examples could not load KTX2: they now register a `KTX2Loader`. The proxy draws the compressed textures like the originals (8 calls, only the untextured steel is baked)                                                                                                                  |

Proxies merged meshes with and without `uv` / `normal` by dropping the attribute; they now keep `uv`, `uv1` and `normal`
when any merged mesh has them (zeros for missing UVs, which three.js reads for a missing attribute; normals computed
from the triangles for missing normals).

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

## Larger scene (generated 200x200 city: 141,200 meshes, 45.8 M triangles) (0.3)

`examples/hlod` with `params.citySize = 200`, 4 workers, render loop paused while measuring.

| Item                            | Result                                                                                                                                                                                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build                           | 32,767 nodes, depth 14, in 29–31 s. JS heap about 2.8 GB                                                                                                                                                              |
| Longest Long Task of the build  | 178 ms → 53–67 ms (collecting the meshes now yields to the event loop). A last task of 61–155 ms (the `Hlod` and its statistics) varies between runs                                                                  |
| Root proxy                      | Was empty: every building is smaller than its error budget, so the simplification removed all of them and the city vanished from far away. Now the root has no proxy and depth 1 is drawn (57,732 triangles, 2 calls) |
| Proxies                         | 35.7 M triangles, 55.7 M vertices: 2.0 GB of buffers (the originals share 5 geometries)                                                                                                                               |
| `exportHlod`                    | 435 MB in 19.3 s; Long Tasks of 274 and 93 ms (the JSON header is 47 MB: 32,767 nodes, 196,598 arrays)                                                                                                                |
| `importHlod`                    | 2.9–3.6 s with a shared pool, 5.0–6.6 s on the main thread only; Long Tasks of 125–460 ms (`JSON.parse` of the header takes about 170 ms; the rest is mostly garbage collection with a heap of several GB)            |
| `update` while the camera moves | 0–0.3 ms                                                                                                                                                                                                              |

Rendering (one frame of update + render + GPU sync, median; canvas 2048 x 1536):

| View        | Without HLOD                    | HLOD before the fix below | HLOD                         |
| ----------- | ------------------------------- | ------------------------- | ---------------------------- |
| Top-down    | 416 ms / 141,201 calls / 45.8 M | 65.5 ms                   | 14.6 ms / 97 calls / 1.64 M  |
| Oblique     | 373 ms / 141,197 calls / 45.8 M | 67.5 ms                   | 11.6 ms / 140 calls / 2.03 M |
| Near ground | 274 ms / 104,662 calls / 34.0 M | 69.0 ms                   | 11.6 ms / 481 calls / 2.50 M |

### Proxy memory and saved data (0.4)

The same city, built again, after the proxy positions became 16-bit grid coordinates and UVs half floats
([HLOD](./hlod)). Imports alternated between the two ways, 8 s idle before each:

| Item                           | 0.3                            | 0.4                                                                |
| ------------------------------ | ------------------------------ | ------------------------------------------------------------------ |
| Proxy buffers                  | 2.0 GB                         | 1.45 GB (positions 668 → 334 MB, UVs 434 → 217 MB)                 |
| Longest Long Task of the build | 53–67 ms                       | 54–55 ms (packing the positions is sliced)                         |
| `exportHlod`                   | 435 MB in 19.3 s, header 47 MB | 401 MB in 12.6 s, header 24 MB; Long Tasks of 67 and 148 ms        |
| `JSON.parse` of the header     | about 170 ms                   | 74 ms                                                              |
| `importHlod`, shared pool      | 2.9–3.6 s                      | 2.8–3.2 s                                                          |
| `importHlod`, main thread only | 5.0–6.6 s                      | 4.75–4.8 s                                                         |
| Long Tasks of the import       | 125–460 ms                     | opening the data 101–160 ms; others 51–197 ms (garbage collection) |

The workers decode the saved grid coordinates straight into the 16-bit positions (no Float32 step): repacking the
Float32 positions on the main thread had made the import with a shared pool 4.8 s. Opening the data is still one
task over 50 ms at this size; splitting the header further would need another format change.

### Nodes out of the header (0.5)

Format version 6 stores the HLOD nodes as JSON chunks of about 256 K characters (91 chunks for the 200x200 city),
outside the header, written and parsed one chunk per slice. The same city, render loop paused:

| Item                                     | 0.4                                  | 0.5                                                                                                     |
| ---------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| JSON header                              | 24 MB                                | 1 KB                                                                                                    |
| Opening the data                         | 101–160 ms (one task)                | 3–4 ms                                                                                                  |
| Parsing the nodes                        | (in the header)                      | 76–121 ms in all, at most 1.4–10.5 ms per chunk                                                         |
| Long Tasks of `exportHlod`               | 67 and 148 ms                        | none (3 runs)                                                                                           |
| Long Tasks of `importHlod` (shared pool) | opening 101–160 ms; others 51–197 ms | none when opening; others 53–183 ms, once 573 ms (garbage collection, at a different point in each run) |

Writing the nodes in chunks takes 74–88 ms against 41 ms for one `JSON.stringify` (after warm-up), spread over short
tasks. The size of the data does not change (401 MB). The Long Tasks left in the import come at a different point of
each run with a heap of several GB, as before (garbage collection).

Drawing the proxies with 16-bit positions and their matrix against Float32 positions on the same grid: identical except
for scattered pixels at the edges of buildings 1–2 px wide (0.8% of the pixels from straight above at a height of 900,
0–52 pixels in oblique and ground views).

### Welding merged vertices (0.5) {#welding-merged-vertices-0-5}

About a fifth of the proxy vertices were identical to another vertex in every attribute (23% at depth 8, 19% in the
leaves). Merging now welds them ([HLOD](./hlod#building-proxies)). They come from inside the source geometries (the
tips of the cone roofs, the cap centers of the cylinder trunks): in a 12x12 city, none were shared between two inputs.
Without them the proxies also simplify further. The average error of each depth is practically unchanged (for example
1.97 at depth 8, 0.09 in the leaves). The gain depends on the model: the city is built from such primitives, while
Sponza saves 11%. The first import after the 100x100 build took 1.7 s and is left out of the table.

| Item                                                      | Before                    | After                     |
| --------------------------------------------------------- | ------------------------- | ------------------------- |
| 200x200: proxy buffers                                    | 1.45 GB                   | 0.79 GB                   |
| 200x200: proxy triangles / vertices                       | 35.7 M / 55.7 M           | 21.6 M / 30.1 M           |
| 200x200: saved data                                       | 401 MB                    | 260 MB (149 MB gzipped)   |
| 200x200: build / `importHlod` (shared pool)               | 37.1 s / 2.8–3.2 s        | 33.7 s / 2.7–3.2 s        |
| 100x100: proxy buffers                                    | 361 MB                    | 197 MB                    |
| 100x100: saved data (gzipped)                             | 99.9 MB (43.2 MB)         | 64.4 MB (36.9 MB)         |
| 100x100: `exportHlod`                                     | 3.8 s                     | 2.3 s                     |
| 100x100: `importHlod` (temporary pool / main thread only) | 0.60–0.72 s / 1.07–1.20 s | 0.57–0.59 s / 0.79–0.87 s |
| 40x40: proxy buffers / saved data                         | 52.9 MB / 14.8 MB         | 27.8 MB / 9.1 MB          |
| Sponza: proxy buffers / saved data                        | 4.57 MB / 4.25 MB         | 4.05 MB / 4.12 MB         |

Rendering the 200x200 city with `pixelError` 2 (update + render + GPU sync, median; canvas 2048 x 1536; pixels whose
RGB differs by more than 30 from the originals):

| View        | Before                                | After                                 |
| ----------- | ------------------------------------- | ------------------------------------- |
| Top-down    | 12.0 ms / 169 calls / 2.41 M / 0.036% | 9.0 ms / 170 calls / 1.02 M / 0.067%  |
| Oblique     | 14.3 ms / 253 calls / 2.60 M / 0.59%  | 9.2 ms / 253 calls / 1.06 M / 0.97%   |
| Near ground | 14.2 ms / 633 calls / 2.01 M / 0.001% | 11.6 ms / 633 calls / 0.89 M / 0.001% |

The proxies now use more of their error budget, so with the same `pixelError` more pixels differ from the
originals: 100x100 city 1.37 → 2.29% from above and 1.54 → 2.04% obliquely (894 K → 386 K triangles, the same
draw calls), 40x40 city 1.28 → 2.25% and 0.71 → 1.15%. Sponza is unchanged (0.04% from above, 0 elsewhere). For
the earlier look, lower `pixelError`: in the 100x100 city, `pixelError` 1 gives 1.59% / 0.80% with 561 K / 571 K
triangles, but 519 / 726 draw calls instead of 165 / 245, as the selection goes further down the tree. A smaller
`proxyErrorRatio` (0.005: 290 MB of proxies, 1.96% from above with 58 draw calls) moves the proxies closer instead.

### World matrices of still meshes (0.3)

The `Hlod` has `matrixAutoUpdate` on (like any `Object3D`), so three.js recomputed the world matrix of every original
and proxy below it in every frame, even though none of them move. `scene.updateMatrixWorld()` took 49 ms per frame for
the 234,042 meshes of the 200x200 city, most of its HLOD frame. The containers of the originals and proxies now update
their children only when their own world matrix changes: 2.3 ms. For the 100x100 city (35,299 originals + 24,573
proxies) it was 16.5 ms per frame: HLOD frames now take 3–11 ms against 20–25 ms with the old update, measured
alternately (the table of the 100x100 city above includes that cost).

## Many instances (`InstancedLod`)

An `InstancedMesh` of a sphere (16 K triangles) on a grid, built with `buildLodAsync` (default ratios), camera near
the ground inside the grid, pixelError 2.

| Instances | Build               | `update` (moving / still) | Frame without LoD          | Frame with LoD           |
| --------- | ------------------- | ------------------------- | -------------------------- | ------------------------ |
| 10,000    | 28 ms, no Long Task | 0.1 / 0.1 ms              | 20.0 ms / 161 M triangles  | 1.7 ms / 6.0 M triangles |
| 100,000   | 36 ms, no Long Task | 1.1 / 1.6 ms              | 205.7 ms / 1.6 G triangles | 15.8 ms / 49 M triangles |

Almost all instances use the coarsest level (482 triangles), and instances outside the view are drawn too
(`frustumCulling` off), so with 100,000 instances the coarsest level dominates the frame.

### 1,000,000 instances (0.3)

Spheres (64 × 32 segments, 4 levels) on a 1,000 × 1,000 grid 4 units apart, camera inside the field, 2048 x 1536,
`fadeDuration` 0. The same field with 316 × 316 instances for comparison.

| Instances | Build                                | `update`: still / rotating / translating | Frame without culling | Frame with `frustumCulling` |
| --------- | ------------------------------------ | ---------------------------------------- | --------------------- | --------------------------- |
| 99,856    | 17 ms, no Long Task, +35 MB          | 0 / 0 (0–1.8 with culling) / 2.2–3.7 ms  | 39 ms / 39.5 M        | 3.7 ms / 9.5 M              |
| 1,000,000 | 72 ms, 1 Long Task of 55 ms, +345 MB | 0 / 0 (8.6 with culling) / 35–36 ms      | 125 ms / 395 M        | 30 ms / 95 M                |

The selection used to visit every instance in every frame: 10 ms per frame for 1,000,000 instances (1.3 ms for
99,856) even with a still camera. It is now skipped while the camera position (in the object's space), the instances,
the thresholds and the culled set stay the same and nothing fades; the level of an instance depends only on its
distance, so rotating the camera does not redo it either. While the camera translated, the selection and the rewriting
of the level buffers remained proportional to the instance count (see below for 0.4). Memory: each level kept a matrix
buffer of the full instance count (4 levels × 64 MB for 1,000,000 instances, plus the source; see below for 0.5).

### While the camera translates (0.4)

Of the 35 ms per `update` above, most was rewriting and uploading every level buffer whenever any instance switched
(about 49 of 61 ms in Node with the same field), the rest the selection itself. Both now only touch what can change:

- **Level buffers**: each instance keeps its slot in its level. A switch moves the level's last slot into the hole and
  appends the instance to its new level, and only the slots written are uploaded (`addUpdateRange`, nearby slots
  merged; over 256 ranges, the whole buffer).
- **Selection**: when every instance is selected, each one records how far the camera may move before its level can
  change (its distance to the nearest switch distance, hysteresis included). Until the camera is `R` away from where
  that happened, only the instances with less room than `R` are selected again. `R` is chosen from a sample of those
  distances and the camera speed so that the instances checked per frame plus a full selection every `R / speed`
  frames cost the least.

1,000,000 spheres (64 × 32, 32 × 16, 16 × 8 and 8 × 4 segments) 4 units apart, camera 3 units above the field moving
0.14 per frame, 2048 x 1536, `fadeDuration` 0. "Every frame" forces a full selection and a full rewrite in each frame
(about what 0.3 did), alternated with the new update in the same session, 34 frames each:

| Translating     | `update` (median / max) | Frame (median) |
| --------------- | ----------------------- | -------------- |
| Every frame     | 46.9 / 50.5 ms          | 129.3 ms       |
| Only what moves | 0.10 / 0.2 ms           | 25.0 ms        |

A full selection now takes about 13 ms (Node) and comes every few hundred frames at this speed (4,201 instances were
checked per frame, `R` = 72 units). With `fadeDuration` 0.25 (about 50 instances fading at a time) `update` took
0.20 ms. The drawn result is the same as with a full selection in every frame (pixel-identical in WebGL and WebGPU, and
compared per slot in the tests).

### Level buffers sized to their instances (0.5)

Each level used to keep buffers for every instance, although each instance is in one level (two while it fades). A
level's buffers now hold about the instances that show it: sized when every instance is written again (1.5 times the
count), doubled when it gets more than they hold, halved when it holds less than a quarter of them (never below 64
instances). Resizing replaces the level's `InstancedMesh`, since renderers do not follow a buffer that changes size.

The same 1,000,000 instances (4 levels, switch distances 30 / 60 / 120 units) with the camera 3 units above the field
moving across it for 3,000 frames (Node):

|                                       | Before       | After             |
| ------------------------------------- | ------------ | ----------------- |
| Instance slots of the 4 level buffers | 4,000,000    | 1,004,213 at most |
| Their memory (matrix, fade, slot map) | 304 MB       | 76 MB             |
| `update` while translating            | 0.23 / 56 ms | 0.22 / 56–63 ms   |

(`update` as median / max; the max is the full selection.) The drawn result is the same as after writing every instance
again (WebGL and WebGPU, a 40 × 40 instanced grid in the glTF viewer walked through, resizing levels 6–11 times).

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
