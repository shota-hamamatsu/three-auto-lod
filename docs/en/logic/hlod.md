# Building and selecting HLOD

## Spatial partitioning

Builds a binary tree by **median splits along the longest axis** of the bounding box of the mesh centers. A leaf
holds at most `maxMeshesPerLeaf` (default 16) meshes.

The originals are clones (sharing geometries and materials) placed with matrices relative to the HLOD root, so the input is not modified.

## Building proxies

At each node, the representations of the children (the originals for a leaf, the children's proxies for an
inner node) are merged and simplified in a worker. Levels are built from the bottom up, and nodes at the same
depth are built in parallel.

1. **Merge** (`mergeMeshes`, main thread): transforms positions and normals with the matrices (flipping the
   winding for mirroring transforms), and keeps `normal` / `uv` / `color` only when every input has them.
   It yields between nodes, so building 1,023 proxies causes no Long Task over 50 ms.
2. **Simplify** (worker): simplifies down to the error budget (next section).
3. **Compact**: moves the result into a small vertex buffer of the proxy's own. Keeping references to the merged
   input vertices would multiply memory by the depth of the tree.

### Error budget

A proxy is simplified until its error reaches "radius of the node's bounding sphere × `proxyErrorRatio` (default 0.01)"
(decided by error, not by a triangle ratio). This is the same idea as geometric error in 3D Tiles.

Simplifying by ratio alone without `maxError` sometimes let meshoptimizer's `Prune` remove whole objects even at
mild targets, making the error jump (measured: error 2.26 at ratio 0.5 → 0.11 with the budget).

A node's error is "maximum error of its children + error of its own simplification", so it increases monotonically toward the root.

## Baking into vertex colors

If a proxy still has a group (draw call) per material, draw calls do not go down. So simple materials (opaque,
FrontSide MeshStandard / Physical without emissive, alphaMap, alphaTest or clipping) have **their color written
into vertex colors** and are combined into one shared `hlod-baked` material (`vertexColors: true`).
In a scene with only bakeable materials, **one proxy = one draw call**.

- Textured materials are baked as the average color of `map` × `color`. The average is computed after shrinking
  the image to at most 256 texels, converting sRGB to linear per pixel before averaging.
- If the original material uses `vertexColors`, the result is multiplied by the vertex color. The baked material
  itself is bakeable, so colors are kept when a parent node merges the children's proxies.
- The roughness / metalness of `hlod-baked` is an average weighted by triangle count (per-material differences are lost).

## Two kinds of proxies

Averaging a texture makes patterns such as windows flat up close. So each node has two ways of drawing that
share the same vertex and index buffers.

| Proxy                | Groups                                                                                     | Error                                   |
| -------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------- |
| `bakedProxy` (baked) | Textured materials are baked as their average color too; everything bakeable in 1 group    | `bakedError = max(error, textureError)` |
| `proxy` (textured)   | Untextured bakeable materials in 1 group; textured and unbakeable ones in their own groups | `error` (geometric error only)          |

Groups are ordered by kind of material (bakeable untextured → bakeable textured → unbakeable), so the same buffer
can be drawn with either group layout. Nodes with no textured bakeable material have no `bakedProxy`.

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

1. Outside the frustum → skip the whole node
2. `bakedError` within tolerance → the baked proxy (1 draw call)
3. `error` within tolerance → the textured proxy
4. Otherwise go down to the children (the originals for a leaf)

![Walking the HLOD tree from the root and stopping at the coarsest representation that is good enough](/images/hlod-selection.en.svg)

_Distant nodes stop at a parent's proxy; only near ones go down to leaves and originals_

"Within tolerance" means `error × world scale × k ≤ d` for the distance d to the point of the node's bounding sphere
closest to the camera ([Screen-space error](./screen-space-error)).
Far away is 1 draw call, middle distances are proxies that keep textures, and up close are the originals.

Selection is a simple implementation that walks every node each frame (proportional to the node count). Meshes
whose selection changes switch with a [cross-fade](./cross-fade).

## Known limitations

- Proxies of neighboring nodes are simplified independently, so splitting a continuous surface such as terrain can leave gaps at the borders.
- Translucent, double-sided, emissive and compressed-texture materials cannot be baked (no texture atlasing yet).
- The texture detail error is approximate (the UV scale is an average area ratio, contrast is an RMS in linear space).
