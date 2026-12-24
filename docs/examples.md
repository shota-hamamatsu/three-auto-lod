---
outline: [2, 3]
---

<script setup>
import { withBase } from 'vitepress';
</script>

# Examples

Demos that run in the browser. Neither needs external assets: they generate a sample scene on start.
Change parameters with the GUI at the top right; statistics are shown at the bottom left.

::: tip
The demos use WebGL and Web Workers. If the embedded view is too small, use "Open full screen".
:::

## glTF LoD viewer

<p><a :href="withBase('/examples/gltf/')" target="_blank" rel="noopener">Open full screen ↗</a></p>

<iframe class="example-frame" :src="withBase('/examples/gltf/')" title="glTF LoD viewer" loading="lazy"></iframe>

A demo of per-mesh LoD ([Mesh LoD](/guide/mesh-lod)).

- On start it generates a high-poly sample scene and loads it through GLTFExporter → GLTFLoader.
- Replace it with a `.glb` by file selection or drag and drop (Draco / meshopt compression and KTX2 (Basis Universal) textures supported).
  `?url=<URL>` also works (a `.gltf` loads its external files relative to the URL).
- GUI: LoD on/off, pixel error, cross-fade duration, culling instances (`InstancedLod.frustumCulling`), precompiling the fade materials, coloring by level,
  wireframe, shadows, playing the first animation of the model, using workers, simplification ratios, grid copies, how the grid is drawn
  (copies / `InstancedMesh` / `BatchedMesh`; the latter two get per-instance LoD), the renderer
  (WebGL / WebGPU; reloads with `?renderer=webgpu`, [WebGPU](/guide/webgpu)), rebuild,
  saving and reusing build results (IndexedDB, [Saving and cancelling](/guide/saving)), clearing the saved data.
  Changing a setting during a rebuild cancels the previous build.
- Bottom left: build time and where it ran, main-thread blocking during the build (Long Tasks), the
  precompile result, triangles per level, triangles / draw calls actually drawn, the distribution of levels in use
  (per instance) and how many are fading, and the number of culled instances (`InstancedMesh` grid).

## HLOD viewer (generated city)

<p><a :href="withBase('/examples/hlod/')" target="_blank" rel="noopener">Open full screen ↗</a></p>

<iframe class="example-frame" :src="withBase('/examples/hlod/')" title="HLOD viewer" loading="lazy"></iframe>

A demo of HLOD ([HLOD](/guide/hlod)).

- On start it generates a city (buildings, roofs, trees) and builds an HLOD. It can also load a `.glb`, or `?url=<URL>`.
- GUI: HLOD on/off, pixel error, cross-fade duration, precompile, coloring by depth (originals are white),
  wireframe, shadows, vertex-color baking, baking the average texture color, the texture atlas, texture detail error and the
  contrast tolerance, a city with window textures, city size, meshes per leaf, proxy error budget, the renderer
  (WebGL / WebGPU; reloads with `?renderer=webgpu`, [WebGPU](/guide/webgpu)), rebuild,
  saving and reusing build results (IndexedDB), clearing the saved data.
- HUD: build time (or the size of the saved data it was loaded from) / main-thread merge preparation time and locked
  border vertices / Long Tasks, the number of textures in the atlas and the tile size, proxy triangles and draw calls
  per depth (baked / atlas / textured), what is actually drawn, and the selection (original meshes, proxies per depth
  and how many of them are baked or atlas proxies, culled nodes, fading meshes). The HUD folds to a one-line summary
  of what is drawn with "show stats" / "hide stats"; it starts folded when the view is small, as in the embedded view above.

::: details Things to try

- Turn on **coloring by depth** and move the camera: the farther away, the shallower (larger) the selected proxies.
- Change **pixel error** from 2 to 16 and many proxies cross-fade at once.
- Turn on **shadows** and the shadows fade with dithering too.

:::

## Run locally

```sh
git clone https://github.com/shota-hamamatsu/three-auto-lod.git
cd three-auto-lod
npm install
npm run dev   # http://localhost:5173/gltf/ , /hlod/
```
