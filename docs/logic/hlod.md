# Building and selecting HLOD

## Spatial partitioning

Builds a binary tree by **median splits along the longest axis** of the bounding box of the mesh centers. A leaf
holds at most `maxMeshesPerLeaf` (default 16) meshes.

![Regions split at the median of the longest axis of mesh centers, and the binary tree](/images/hlod-split.en.svg)

_Each split halves the number of meshes, so the tree is nearly balanced_

The originals are clones (sharing geometries and materials) placed with matrices relative to the HLOD root, so the input is not modified.

## Building proxies

At each node, the representations of the children (the originals for a leaf, the children's proxies for an
inner node) are merged and simplified in a worker. Levels are built from the bottom up, and nodes at the same
depth are built in parallel.

1. **Merge** (worker): transforms positions and normals with the matrices (flipping the winding for mirroring
   transforms). `normal`, `uv` and `uv1` are kept when any input has them: an input without UVs gets zeros (what
   three.js reads for a missing attribute, so its materials look the same), one without normals gets normals
   computed from its triangles. (Dropping them for the whole proxy made every textured material in it sample one
   texel.) `color` is kept when every input has it, and always when baking. Vertices that are identical in every
   attribute are then welded: indexed geometries can hold such duplicates (the tip of a cone, the cap centers of a
   cylinder), and proxies simplify further without them (in the generated city about a fifth of the proxy vertices
   were duplicates). The main thread only builds
   and sends the list of inputs (the geometry arrays, plus matrices, material indices and baked colors).
   In the generated city, merging on the main thread went from 400–440 ms to 18 ms (preparation only), with no Long Task.
2. **Simplify** (same worker): simplifies down to the error budget (next section). Vertices on node borders are
   kept fixed (see below).
3. **Compact and quantize**: moves the result into a small vertex buffer of the proxy's own. Keeping references to
   the merged input vertices would multiply memory by the depth of the tree. With `quantizeProxies` (on by default),
   normals become 8-bit signed integers and vertex colors 8-bit integers (4 components = 4 bytes each, instead of 12
   bytes as Float32), and UVs within [-1, 1] half floats (steps of 2⁻¹¹ at most). UVs are left out when no
   material of the node reads them (no texture, no shader of its own).
4. **Pack the positions** (main thread, once the parent is built): positions stay Float32 until then, so that the
   border positions of child proxies match exactly when the parent merges them. Then, with `quantizeProxies`, they
   are rounded to the grid of the [saved data](./saved-data) (a power of two not above 1/32 of the error, multiples
   from 0) and stored as normalized 16-bit integers around the proxy's center. The proxy meshes get the matrix that
   maps them back (a uniform scale and a translation, so normals are unchanged): 6 bytes per vertex instead of 12.
   A proxy whose extent exceeds 65,534 steps (a proxy that is large compared with its error) gets a grid up to 8
   times coarser (1/4 of the error: positions move by at most 1/8 of it, below a pixel where the proxy is shown);
   if it still does not fit, it keeps Float32 positions. The saved data stores the grid used, so built and imported
   proxies have the same positions and matrices.

In the 200x200 city, the proxy buffers went from 2.0 to 1.45 GB with these (positions 668 → 334 MB, UVs 434 → 217 MB),
and to 0.79 GB with the welding in step 1 ([Performance](./performance#welding-merged-vertices-0-5)).

### Error budget

A proxy is simplified until its error reaches "radius of the node's bounding sphere × `proxyErrorRatio` (default 0.01)"
(decided by error, not by a triangle ratio). This is the same idea as geometric error in 3D Tiles.

Simplifying by ratio alone without `maxError` sometimes let meshoptimizer's `Prune` remove whole objects even at
mild targets, making the error jump (measured: error 2.26 at ratio 0.5 → 0.11 with the budget).

A node's error is "maximum error of its children + error of its own simplification", so it increases monotonically toward the root.

When every object of a node is smaller than its budget (the buildings of a large city seen from the root), `Prune`
removes all of them: together they are visible, but each is below the error. An empty proxy would make that region
vanish, so such a node gets no proxy (`proxy: null`), and neither do its ancestors (their merge would leave a hole):
selection goes down to the children instead. The generated 200x200 city loses its root proxy this way.

### Locking node borders

Proxies of neighboring nodes are simplified separately, so splitting a **continuous surface** such as terrain tiles
lets the border vertices move in different directions and leaves gaps. `lockNodeBorders` (on by default) prevents this:

1. A worker finds the positions of the vertices on the **open border** of each mesh (edges used by one triangle
   only; vertices at the same position count as one).
2. Leaves are numbered depth-first, so the leaves below each node form a contiguous range. When only some of the
   leaves touching a position are in a node's range, the position is on that node's border and is locked in its proxy.
3. The simplifier does not move vertices at locked positions (meshoptimizer's vertex lock).

Nodes that contain all of those leaves (the root, for example) do not lock them, so coarse distant proxies are not
tied to the borders. Positions must match exactly, so the borders of independent objects that are apart are not locked.

![A gap at the border without locking, and none with locking](/images/hlod-borders.en.svg)

_The locked vertex stays at the same position in both proxies, so no gap opens_

## Baking into vertex colors

If a proxy still has a group (draw call) per material, draw calls do not go down. So simple materials (opaque,
FrontSide MeshStandard / Physical without transmission, or MeshPhong / Lambert, without emissive, alphaMap,
alphaTest or clipping) have **their color written
into vertex colors** and are combined into one shared `hlod-baked` material (`vertexColors: true`).
In a scene with only bakeable materials, **one proxy = one draw call**.

- Textured materials are baked as the average color of `map` × `color`. The average is computed after shrinking
  sRGB images at up to 512 texels, converting to linear per pixel and averaging down to at most 256 texels (browser
  downscaling averages sRGB values, which darkens contrasted textures).
- If the original material uses `vertexColors`, the result is multiplied by the vertex color. The baked material
  itself is bakeable, so colors are kept when a parent node merges the children's proxies.
- The roughness / metalness of `hlod-baked` is the average, weighted by triangle count, of each material's value
  (multiplied by the average of its `roughnessMap` / `metalnessMap`, if any); per-material differences are lost.
  glTF materials often keep the factors at 1 and put the values into the map; ignoring the maps makes proxies
  metallic and nearly black (seen on Sponza).

## Three kinds of proxies

Averaging a texture makes patterns such as windows flat up close. So each node has three ways of drawing that
share the same vertex and index buffers.

| `kind`     | Groups                                                                                        | Error                                         |
| ---------- | --------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `baked`    | Textured materials are baked as their average color too; everything bakeable in 1 group       | `max(error, texture detail error)`            |
| `atlas`    | Bakeable materials, including textures in the atlas, in 1 group (other textures in their own) | `max(error, detail lost by the atlas' tiles)` |
| `textured` | Untextured bakeable materials in 1 group; textured and unbakeable ones in their own groups    | `error` (geometric error only)                |

They are `HlodNode.proxies` (`{ kind, mesh, error }`), in this order (fewest draw calls first).

Groups are ordered by kind of material (bakeable untextured → textures in the atlas → other textures →
unbakeable), so the same buffer can be drawn with any of the three group layouts. Nodes with no textured bakeable
material have no `baked` proxy, and nodes with no texture in the atlas have no `atlas` proxy.

![The same nodes drawn with the originals and the three kinds of proxies](/images/proxy-kinds.jpg)

_Nodes at depth 4 of the generated city (top left: originals, top right: `baked`, bottom left: `atlas`, bottom right: `textured`). Windows become the average color in `baked` and stay in `atlas` and `textured`_

### Texture atlas

With `textureAtlas` (on by default), the `map`s of the bakeable materials are packed into one texture (the atlas).

- Each texture is shrunk to a square tile of `atlasTileSize` (default 256) texels, averaging in linear space, and the
  tiles are laid out on a power-of-two grid. Tiles are halved when the atlas would exceed 4096².
- Each vertex has a 4-byte attribute (`atlasTile`) with its tile, the wrap modes (repeat / clamp / mirror) and whether
  it is textured; the shader maps the UV into the tile. Reads are kept inside the tile so that mip levels do not bleed
  from neighboring tiles.
- The vertex color holds "color × average texture color", so the shader divides the tile value by the tile's average
  (its last mip) before multiplying. This way the atlas proxy uses the same vertex colors as the baked proxy.
- The atlas error is the size of the detail lost by shrinking: the smaller of one tile texel (1 /
  `atlasTileSize` in UV) and the texture's detail size (next section), times the UV scale. It is 0 when the original
  texture is no larger than a tile.

### Texture detail error

The texture detail lost in the baked version is treated as error (`textureDetailTolerance`, default 0.02).

1. Build a linear mip pyramid of the image and compute, for each level, how much it differs from the average color
   (RMS of the per-texel maximum RGB difference = contrast).
2. The texel size (in UV units) of the first mip level whose contrast is within the tolerance is the "detail size".
   The original is drawn with the mip where a texel is about one pixel, so from the distance at which that texel
   appears small enough, the difference from the average color is within the tolerance.
3. Compute the world length per UV unit from the geometry and matrix (square root of world area / UV area), and
   turn detail size × UV scale / repeat into an error in world units.

## Runtime selection

`hlod.update` walks from the root and, at each node, picks in this order:

1. Outside the frustum (only with `frustumCulling`, off by default) → skip the whole node; its meshes are shown or
   hidden at once rather than faded, since they are off screen
2. The error of the `baked` proxy within tolerance → the baked proxy (1 draw call)
3. The error of the `atlas` proxy within tolerance → the atlas proxy (one more draw call per texture outside the atlas or unbakeable material)
4. `error` within tolerance → the `textured` proxy
5. Otherwise go down to the children (the originals for a leaf)

![Walking the HLOD tree from the root and stopping at the coarsest representation that is good enough](/images/hlod-selection.en.svg)

_Distant nodes stop at a parent's proxy; only near ones go down to leaves and originals_

![The HLOD viewer merging into proxies of shallower nodes as the camera moves away](/images/hlod-zoom.gif)

_Colored by the depth of the selected nodes (originals in white). As the camera moves away, shallower (larger) nodes' proxies take over_

"Within tolerance" means `error × world scale × k ≤ d` for the distance d to the point of the node's bounding sphere
closest to the camera, divided by the camera's `zoom` as in `THREE.LOD` ([Screen-space error](./screen-space-error)).
Far away is 1 draw call, middle distances are proxies that keep the atlas or the textures, and up close are the originals.

Selection walks the tree, so it is proportional to the node count, but it is not redone when the camera (matrix and
projection), the HLOD's transform, the viewport height and `pixelError` / `enabled` / `frustumCulling` are the same as
last time and no mesh is fading. Fade bookkeeping also only visits meshes whose visibility can change (fading or newly
selected ones). Meshes whose selection changes switch with a [cross-fade](./cross-fade).

The originals and proxies never move relative to the `Hlod`, so their world matrices are only recomputed when the
`Hlod`'s own world matrix changes (three.js would otherwise recompute all of them in every frame: 49 ms per frame for
the 234,042 meshes of the generated 200x200 city).

## Known limitations

- Border locking matches positions exactly, so it does not close gaps between surfaces that touch slightly apart.
- Translucent, double-sided, alpha-tested, emissive (color or map) and compressed-texture (KTX2) materials cannot be
  baked and are not put in the atlas.
  Textures with a transform or a second UV set, and non-sRGB textures, are not put in the atlas either.
- The texture detail error is approximate (the UV scale is an average area ratio, contrast is an RMS in linear space).
