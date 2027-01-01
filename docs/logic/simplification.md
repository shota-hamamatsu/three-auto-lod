# Simplification and workers

## How meshoptimizer is used

Simplification uses `simplifyWithAttributes` from [meshoptimizer](https://github.com/zeux/meshoptimizer).

- **Absolute error** (`ErrorAbsolute`): the error is returned in local units and used directly to compute switch distances.
- **Vertex attributes count**: differences in normals (`normalWeight`, default 0.5) and vertex colors
  (`colorWeight`, default 1) are included in the error, so UV seams and normal creases are less likely to break.
- **Per material group**: each group is simplified as its own range (`Sparse`), and vertices shared between
  groups are locked so that no gaps open.
- **Removing small parts** (`Prune`, on by default): small isolated parts below the error can be removed entirely.

## Output: geometries with only a new index

A simplified geometry **shares the original vertex attributes and only has a new index**. The extra memory is
just the index (except for morph targets, see [Deformed meshes](#deformed-meshes)). If there are 65535 vertices or fewer, the worker converts the index to 16 bits before returning it.

![Geometries that share the original vertex attributes and only own an index per level](/images/index-share.en.svg)

_Adding a level only adds an index_

## Preparing (`prepareCore`)

three.js attributes cannot be passed to meshoptimizer as they are, so the worker does the following.

- Decodes normalized integer, interleaved and half-float attributes
- For non-indexed geometries, **welds vertices whose attributes are all bitwise equal** (no tolerance, unlike
  three's `mergeVertices`). The welded attributes are returned in their original array types, and the level
  geometries reference them
- Splits material groups into ranges and builds the lock array for vertices shared between groups

`simplifyCore` / `prepareCore` do not import three.js, so that three is not included in the worker bundle.

## Deformed meshes {#deformed-meshes}

The simplifier only sees the unposed mesh. A straight sleeve or a flat flag has no error there, whatever is removed, and
breaks when it moves. So for skinned meshes and morph targets the worker also computes the **displacement of every
vertex in a few probe poses**:

- **Skinning**: the skeleton is not part of the geometry, but the weights show it. Two bones that share vertices meet in
  a joint at the center of these vertices, and the strongest joints connect the bones to a tree. In four poses every
  joint is bent by 45° around a pseudo-random (but always the same) axis.
- **Morph targets**: one pose per target. Beyond 16 targets, several share a pose.

They are used twice:

1. As extra attributes of the simplifier (`deformationWeight`, relative to positions), which keeps vertices around joints
   and where morph targets act. Parts that move rigidly cost nothing: their displacement is linear, like a flat surface.
   Many morph targets are combined to four attributes (a random projection), as meshoptimizer takes at most 32 numbers.
2. To **measure the error** of each level: up to about 4,096 vertices of the original are matched with the point of the
   simplified surface that stays closest in all poses, and 99% of them are within the reported error. The larger of this and
   the error of meshoptimizer becomes the level error.

The result is an estimate: a joint bent much further than 45° can be off by more. For measurements see
[Animated models](/logic/performance#animated-models).

The renderers keep a texture with all morph targets of all vertices per geometry, so levels that shared the vertices
of the original would each upload everything. Levels with morph targets therefore have their own, compacted vertices.

## What the main thread does

The main thread only runs `toRawGeometry` (turning attributes into plain arrays), `postMessage`, and wraps the results.

- Attributes from GLTFLoader are often views into part of a large buffer, and sending them as they are would
  copy the whole underlying buffer. Only such views are copied before being transferred.
- Compared with a version that also prepared on the main thread, the longest Long Task on huge meshes went from
  270 ms to 63 ms for 4.2 M triangles, and from 345 ms to 66 ms for 1 M non-indexed triangles.
  Almost all of what remains is the structured clone of `postMessage`.

## Worker pool and level parallelism

`SimplifyWorkerPool` is a queue that creates workers lazily and runs up to `size` of them in parallel.

- `buildLodAsync` submits the largest geometries first (so that long jobs start early).
- **Level parallelism**: geometries with at least `parallelLevelsMinTriangles` triangles (default 100,000) split
  their levels (ratios) across several workers.
  1. One worker (the preparer) prepares and sends the prepared arrays directly to the other workers (helpers)
     through a `MessageChannel`. The copy happens on the preparer's thread, so the main thread does no extra work.
  2. A job uses **only workers that are idle** at dispatch time and never waits for a busy one
     (helpers wait for input on their port, so waiting for each other could deadlock).
  3. If the preparer fails it sends an error to the helpers, and if a worker crashes the other workers of the
     same job are terminated before the job rejects.
- **Failures**: a request or response that cannot be deserialized (`messageerror`) fails its job instead of leaving it
  waiting, and when one job of `buildLodAsync` / `buildHlod` fails, the build cancels its other jobs (queued ones are
  removed, running ones are terminated) instead of letting the pool finish them for nothing.

![The preparer sends prepared arrays to helpers through a MessageChannel and the levels are split between them](/images/worker-levels.en.svg)

_Example: 4 levels split across 3 workers_

- Effect: 4.2 M triangles × 4 levels (4 workers) went from 16.4 s to 6.1–6.4 s (about 2.6×), with identical
  results. It is not 4× because the preparer also does the preparing and copying, and levels take different times.
