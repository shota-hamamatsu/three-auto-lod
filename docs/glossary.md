# Glossary

Terms used in this documentation and in the code.

## LoD and error

| Term                              | Meaning                                                                                                                                                               |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LoD (Level of Detail)             | Switching between shapes of different detail by distance. In this library, discrete per-mesh LoD (`AutoLod`)                                                          |
| Level                             | One step of an LoD. Level 0 is the original mesh; higher numbers are coarser                                                                                          |
| Geometric error                   | How far a simplified shape deviates from the original. The value meshoptimizer returns, **in local units** (`levelErrors`, `HlodNode.error`)                          |
| Screen-space error / `pixelError` | The size of the geometric error projected on screen (px). A coarser level is used from the distance where this drops to `pixelError` or below                         |
| Distance factor k                 | The value of `distanceFactor()`. Geometric error × k is the distance at which that error appears as `pixelError` px ([Screen-space error](/logic/screen-space-error)) |
| Hysteresis                        | Extra margin given only to the displayed level so that levels do not flip back and forth near a switch distance (`hysteresis` of `THREE.LOD`)                         |
| Ratio                             | The target triangle count of each mesh LoD level, relative to the original (`ratios`)                                                                                 |

## Simplification and workers

| Term              | Meaning                                                                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Simplification    | Reducing triangles, with meshoptimizer's `simplifyWithAttributes`                                                                                          |
| Prepare           | Turning three.js attributes into simplifier input (plain typed arrays): decoding, welding, splitting groups                                                |
| Weld              | In a non-indexed geometry, merging vertices whose attributes are all bitwise equal                                                                         |
| Range / group     | A material group of a geometry. Simplification runs per group (range), and vertices shared between groups are locked                                       |
| Prune             | The meshoptimizer option that removes small isolated parts below the error entirely (`prune`)                                                              |
| Worker pool       | The set of Web Workers that simplify (`SimplifyWorkerPool`)                                                                                                |
| Level parallelism | Splitting the levels of a large geometry across several workers                                                                                            |
| Preparer / helper | In level parallelism, the worker that prepares and distributes the arrays (preparer), and the workers that receive them and simplify some levels (helpers) |
| Long Task         | A task that occupies the main thread for more than 50 ms (Long Tasks API). A measure of how long the UI freezes                                            |

## HLOD

| Term                                  | Meaning                                                                                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| HLOD (Hierarchical LoD)               | Partitioning space into a hierarchy and drawing distant regions with merged proxy meshes (`Hlod`)                                               |
| Node / leaf                           | An element of the HLOD tree (`HlodNode`). Leaves are the terminal nodes that hold the original meshes                                           |
| Original                              | A clone of an input mesh. Held by leaf nodes and shown up close                                                                                 |
| Proxy                                 | One mesh made by merging and simplifying everything under a node                                                                                |
| Textured proxy (`proxy`)              | A proxy that keeps textured and unbakeable materials in their own groups. Its error is the geometric error only                                 |
| Baked proxy (`bakedProxy`)            | A proxy that also bakes textures as their average color, drawing everything bakeable in one draw call. Its error is `bakedError`                |
| Atlas proxy (`atlasProxy`)            | A proxy that draws everything bakeable, including the textures in the atlas, in one draw call. Its error is `atlasError`                        |
| Bake                                  | Writing a material's color (the average color for textures) into vertex colors so that one shared `hlod-baked` material can draw it             |
| Texture atlas                         | One texture holding several shrunk textures side by side; the area of each is a tile (`textureAtlas`)                                           |
| Border locking (`lockNodeBorders`)    | Keeping border vertices where meshes of different nodes meet fixed when simplifying proxies, so that neighboring proxies join without gaps      |
| Quantization (`quantizeProxies`)      | Storing proxy normals and vertex colors as 8-bit integers (less memory and smaller saved data)                                                  |
| Error budget (`proxyErrorRatio`)      | How far a proxy may be simplified, relative to the radius of the node's bounding sphere                                                         |
| Texture detail error (`textureError`) | An estimate, in world units, of the texture detail lost by baking                                                                               |
| Contrast                              | How much a texture differs from its average color (RMS of the per-texel maximum RGB difference, linear). Compared with `textureDetailTolerance` |
| UV scale                              | World length per UV unit. Used to convert the size of texture detail into world units                                                           |
| Frustum culling                       | Skipping whole nodes outside the camera's view (`frustumCulling`)                                                                               |

## Cross-fade

| Term                        | Meaning                                                                                                                                  |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Cross-fade                  | Blending the before and after of a switch over `fadeDuration` seconds                                                                    |
| Popping                     | The visible jump of a shape at the moment an LoD switches. Cross-fading hides it                                                         |
| Screen door / dither        | Expressing transparency by drawing or skipping each pixel based on screen-space noise and a threshold. Drawing stays opaque              |
| Complementary               | Something fading in and something fading out at the same progress draw exactly one of the two at every pixel                             |
| Interleaved gradient noise  | The screen-space noise function used for the dither                                                                                      |
| Fade clone                  | A copy of a material with the dither injected. One per original material and opacity step, shared by all meshes (`fadeMaterialCache`)    |
| Per-instance LoD            | Each instance of an `InstancedMesh` / `BatchedMesh` uses its own level by distance (`InstancedLod` / `BatchedLod`)                       |
| `lodFade`                   | The attribute that passes per-instance opacity and direction in `InstancedLod` fades                                                     |
| `maskNode`                  | The condition for discarding fragments in WebGPU (TSL) node materials. WebGPU fades dither with it (`enableWebGPU` / `enableWebGPUFade`) |
| Quantization / `FADE_STEPS` | Rounding opacity to 16 steps. Each step has its own clone                                                                                |
| Precompile                  | Compiling the shaders of the fade clones before the first fade (`precompileFade`)                                                        |
| Variant                     | The unit of precompiling: a pair of (original material, vertex layout)                                                                   |
| Shadow pass                 | Rendering depth into a shadow map. While fading, it uses depth / distance materials with the dither                                      |
| VSM                         | Variance Shadow Map (`VSMShadowMap`). Blurs depth to compute shadow intensity. While fading, shadows change intensity continuously       |
