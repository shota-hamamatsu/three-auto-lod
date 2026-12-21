# Saved data format

How `exportLod` / `exportHlod` store a build and how `importLod` / `importHlod` read it back
([Saving and cancelling](/guide/saving) shows how to use them).

## Container

One `ArrayBuffer`: the magic `TALD`, the format version (currently **6**), a binary table of the arrays
(type, codec, element count and stored size: 12 bytes each), a JSON header (options, groups and materials,
referring to the arrays by their position in the table) and the arrays themselves. The HLOD nodes (hierarchy,
errors, proxy attributes) are not in the header: they are JSON arrays of consecutive nodes, about 256 K
characters each, stored as arrays of the container, so that writing and parsing them is split into short tasks.
Attribute flags that are false (`normalized`, `float16`) are left out of the JSON. Data of another version is
rejected with an error that says to build again. Version 3 added the compression below; version 5 (0.4.0)
dropped HLOD node fields kept only for older readers and moved the list of arrays out of the JSON (a third of
the header, parsed in one task when the data is opened); version 6 moved the HLOD nodes out of the header (the
200x200 city's 24 MB header was one Long Task of 100–160 ms when opened). Data of 0.1.0 – 0.4.x (versions 2 to 5)
is not read.

![Byte layout of the saved data](/images/saved-container.en.svg)

_The JSON header refers to arrays by their position in the table, which holds the type, codec and size of each array_

## Compression

Each array is stored with one of the [meshoptimizer](https://github.com/zeux/meshoptimizer) codecs
(`MeshoptEncoder` / `MeshoptDecoder`, the same compression as the glTF extension `EXT_meshopt_compression`).
The codecs are fast to decode and their output still compresses well with gzip / brotli.

| Array                                        | Codec                                                                              | Lossless                                                         |
| -------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| HLOD proxy positions                         | quantized to a grid (below), then vertex codec                                     | no (half a step: 1/64 of the node error, or a few float32 steps) |
| HLOD proxy UVs                               | half floats as stored; Float32 ones quantized to a grid of 2⁻¹², then vertex codec | half floats: yes; Float32: no (within 2⁻¹³)                      |
| HLOD normals, vertex colors, atlas tiles     | vertex codec (as stored: 8-bit with `quantizeProxies`)                             | yes                                                              |
| HLOD proxy indices                           | index buffer codec where allowed, otherwise index sequence codec                   | yes (see below)                                                  |
| Mesh LoD level indices                       | index sequence codec                                                               | yes                                                              |
| Mesh LoD welded vertices (non-indexed input) | vertex codec                                                                       | yes                                                              |
| Atlas tiles (RGBA texels), triangle counts   | vertex codec                                                                       | yes                                                              |

Mesh LoD data is lossless: levels refer to the vertices of the input model, so the imported levels are
exactly the built ones. HLOD proxies are new geometry that is only shown far enough away for its error
to be below `pixelError`, so their positions and UVs can lose precision far below that error.

### Positions: a grid finer than the error

The positions of a proxy are rounded to multiples of a step `s` and stored as Uint32 grid coordinates:

- `s` is the largest power of two not above **1/32 of the node error**. A position moves by at most
  `s/2` per axis (`√3·s/2 ≈ 0.027 × error`): at the distance where the proxy is shown, that is a few
  hundredths of a pixel. With `quantizeProxies`, a proxy too large for 16-bit positions on that grid uses a
  grid up to 8 times coarser ([HLOD](/logic/hlod)), and the saved step is that grid.
- `s` is at least 8 float32 steps of the largest coordinate, so reading and saving again gives the same
  bytes (and a proxy with error 0 is kept almost exactly).
- The grid does not depend on the proxy (multiples of `s` from 0, not from the proxy's bounds), so a
  position that two proxies with the same step share, such as a [locked border](/logic/hlod), stays
  equal in both. Between proxies with different steps, the gap is below the step of the coarser one.

![Rounding the vertices of two proxies to a grid from 0](/images/quantize-grid.en.svg)

_Two proxies with the same step. The vertex they share rounds to the same grid point in both_

Other options considered:

- `encodeFilterExp` (meshoptimizer's exponential filter) with a shared exponent computes the grid from
  each array's range, so equal positions in two proxies could round differently and open gaps at
  locked borders; with separate exponents, the precision depends on the distance from the origin,
  which is poor for models far from it.
- Storing normalized 16-bit positions with a per-proxy offset and scale in the data would make the grid
  depend on the proxy, as above. At runtime the proxies do use 16-bit positions, but on this grid (the
  offset is a multiple of `s`, see [HLOD](/logic/hlod)): the data keeps the grid coordinates, and the
  imported positions and proxy matrices are the built ones.

### UVs

UVs are rounded to a fixed step of 2⁻¹² (at least 8 float32 steps of the largest value). That is one
texel of a 4096² texture repeat; proxies use UVs only far away, and the atlas reads mip levels of
256² tiles at most. With 2⁻¹⁴ the UVs of the 100x100 city take 34.8 MB instead of 30.8 MB.

### Indices: the provoking vertex

The index buffer codec (`encodeIndexBuffer`) compresses triangle lists best (the indices of the 100x100 city:
13.1 MB, against 26.8 MB with the index sequence codec) but may rotate the three vertices of a triangle (keeping the
winding). The rendering is the same except for `flat` varyings, which take the value of one vertex.
The atlas tile of a proxy (`atlasTile`) is such a varying, so the index buffer codec is used only for
proxies where all three vertices of every triangle have the same tile, and the index sequence codec
(which keeps the order exactly) otherwise. Mesh LoD always keeps the exact order, since materials of
the model may use `flat` varyings.

## Asynchronous import and export

The codecs are WebAssembly modules that become ready asynchronously, and decompressing a large HLOD takes
long, so all four functions return a `Promise` and take a `signal` (`AbortSignal`). The work runs on the
main thread in slices: after about 8 ms it yields to the event loop (and checks the signal), as `buildHlod`
does. Splitting points: per mesh when checking the model, per node when cloning originals and when decoding
proxies, per array when encoding, and when copying the encoded arrays into the result.

`importHlod` decodes the proxies in workers (since 0.3). After checking the model, it copies the stored
bytes of consecutive nodes' proxies into chunks of about 4 MB (`data` itself is not transferred, so the
caller can keep using it) and sends them to the worker pool, which decodes them with meshoptimizer and
converts grid coordinates to Float32; the decoded arrays come back transferred. Meanwhile the main thread
clones the originals, then builds each proxy from its chunk's arrays as they arrive. The decoding code
(`src/io/decodeCore.ts`) does not import three.js, like the simplification core, and is the same on the
main thread.

At most two chunks per worker are copied and sent at a time; the next one is sent when one is done, so the
copies of the 100x100 city do not all exist at once (about 8 chunks of 4 MB with 4 workers, instead of
108 MB). The chunks are copied and sent one per task, as copying 4 MB takes a few milliseconds. When the main thread reaches a node whose chunk has not been sent yet, or is still queued in the
pool behind other jobs (a pool shared with `buildHlod`, for example), it takes the chunk back and decodes
it itself: the pool only uses idle workers, and the import never waits for busy ones.

The main thread also decodes when there is no `Worker` and no `pool`, with `workers: false`, when a chunk fails in a
worker (only that chunk), and when no `pool` is given and the proxies take less than 2 MB (starting
workers would take longer than decoding). For the 100x100 city, decoding took about 0.55 s of the
1.1 s main-thread import; with workers the main thread spends about 0.1 s on the proxies (building the
geometries) and 0.05 s copying the chunks. Quantized arrays are decoded into a reused buffer, so only
the Float32 result is allocated.

`importLod` keeps decoding on the main thread: mesh LoD data holds only indices (and welded vertices of
non-indexed geometries), and the 830 K-triangle sample imports in 12 ms.

## Results

Measured in `examples/hlod` and `examples/gltf` ([performance](/logic/performance#loading-saved-data)):

| Target                                  | Version 2 | Version 3 | gzip (2 → 3)    |
| --------------------------------------- | --------- | --------- | --------------- |
| HLOD, generated 40x40 city              | 75.0 MB   | 15.5 MB   | 15.5 → 6.2 MB   |
| HLOD, generated 100x100 city            | 511.2 MB  | 108.4 MB  | 101.3 → 43.9 MB |
| HLOD, Sponza                            | 11.3 MB   | 4.3 MB    | → 3.5 MB        |
| Mesh LoD, generated sample (830 K tris) | 8.7 MB    | 3.0 MB    | → 1.4 MB        |

What remains in the 100x100 city: positions 36.0 MB, UVs 30.8 MB, normals 14.1 MB, indices 13.1 MB, the JSON
header 11.7 MB (one entry per node and array; 6.2 MB in version 5, now mostly the node chunks) and vertex colors / atlas tiles 2.5 MB. Sponza's data is mostly the atlas tiles (5.8 → 3.0 MB).

Pixel difference between the built and the imported HLOD (RGB difference > 30, fades off): 0.003–0.24% of
the pixels for the 40x40 city (the HLOD itself differs from the originals by 1.8–6.2% in the same views),
0–0.004% for Sponza. The selected proxies and originals are the same.
