# WebGPU

The library also works with `WebGPURenderer` (`three/webgpu`). Building (`buildLodAsync` and so on)
does not depend on the renderer.

| Feature                        | On WebGPU                                                          |
| ------------------------------ | ------------------------------------------------------------------ |
| `AutoLod` switching            | Works as is (the renderer calls `update(camera)`)                  |
| Clipping planes                | Use a `ClippingGroup` (see below)                                  |
| `InstancedLod` / `BatchedLod`  | Work as is                                                         |
| Cross-fade (including shadows) | Works after `enableWebGPU()`; otherwise use `fadeDuration = 0`     |
| `precompileFade`               | Compiles the fade materials; shadow-pass materials are not handled |
| `Hlod`                         | Works; atlas proxies need `enableWebGPU()` (see below)             |

## Without fading

```ts
import { WebGPURenderer } from 'three/webgpu';
import { buildLodAsync, updateLodThresholds } from 'three-auto-lod';

const renderer = new WebGPURenderer({ antialias: true });
await renderer.init();

const { root, lods, instancedLods } = await buildLodAsync(gltf.scene, { pool });
for (const lod of [...lods, ...instancedLods]) lod.fadeDuration = 0; // switch instantly
scene.add(root);
updateLodThresholds(root, camera, renderer.domElement.clientHeight, 2);
```

The fade clones inject their dither for WebGL with `onBeforeCompile`, so fading on WebGPU without
`enableWebGPU()` draws both the old and the new level in full.

## Enabling cross-fades and atlas proxies

```ts
import { enableWebGPU } from 'three-auto-lod/webgpu';

enableWebGPU(); // once, before building (or importing) and rendering
```

`enableWebGPU()` enables the cross-fades (below) and the texture atlas of HLOD atlas proxies
([HLOD](/guide/hlod)). The atlas material samples its tiles with `onBeforeCompile` on WebGL; on WebGPU it
gets the same sampling as a TSL `colorNode` (its fade clones too). It applies to atlas materials created
after the call, so call it before `buildHlod` / `importHlod`. Without it, atlas proxies on WebGPU show the
textures' average colors only (like the baked proxies).

- The fade clones get the same dither as on WebGL (interleaved gradient noise) as a TSL
  `maskNode`. The WebGPU shadow pass uses `maskNode` too, so shadows fade along. The shadow pass
  draws with the renderer's own shadow material, so the mask reads the opacity from the mesh's
  material (the fade clone) there.
- It works with built-in materials (converted to node materials by the renderer) and with node
  materials. If the original material has a `maskNode`, a pixel is drawn only if both pass. The
  original materials are not modified.
- The clones of one original material share one shader; the opacity is a per-material uniform
  (`materialReference`). `InstancedLod` reads a per-instance attribute.
- `three-auto-lod/webgpu` imports `three/tsl`. WebGL-only apps do not import this subpath, so the
  node system is not bundled.
- It needs a three.js version whose node materials have `maskNode` (r177 or later; tested with r187 and r188).

`precompileFade(renderer, scene, camera)` also accepts a `WebGPURenderer` (it uses `compileAsync`). It takes longer than
on WebGL, because each fade clone is set up on its own (about 8 s for the 840 clones of the generated 40x40 city), but it
runs in short tasks. Start it without `await` and show the scene meanwhile; a fade that starts earlier still works, and
only its first frame is slower.

```ts
void precompileFade(renderer, scene, camera); // in the background
```

## Shadow pass and LoD selection

`WebGPURenderer` projects the scene again with each light's shadow camera and, like in the main pass,
calls `update(camera)` of LoD objects there. `AutoLod`, `InstancedLod` and `BatchedLod` ignore these calls
(they detect the shadow pass by its `scene.overrideMaterial`), so the levels are chosen for the view and the
shadows use the same levels as the meshes. `THREE.LOD` itself does not do this.

## Clipping planes

From r171, `WebGPURenderer` clips only through `ClippingGroup` (`three/webgpu`) in the scene graph;
`material.clippingPlanes` and `renderer.clippingPlanes` are ignored (r170 still uses them, like WebGL).

- Put the LoD objects (or the input before `buildLod`, which replaces meshes in place) into a
  `ClippingGroup`. Fading levels are clipped like the others, and moving the planes applies at once.
- `Hlod` places its originals and proxies directly under itself, so a `ClippingGroup` **inside** the HLOD
  input has no effect. Put the whole `Hlod` into a `ClippingGroup` instead.

## What was tested

In the glTF viewer (`?renderer=webgpu`): halfway through a fade of `AutoLod` and `InstancedLod`,
the changed pixels were "same as before 50% / same as after 50% / neither 0%" (as on WebGL), and
`BatchedLod` switched and drew correctly.

In the HLOD viewer (`?renderer=webgpu`, generated 40x40 city):

- Pixel difference of the proxies from the originals (RGB difference > 30), WebGPU / WebGL: root node
  textured proxy 2.23% / 2.31%, atlas proxy 2.91% / 3.00%, baked proxy 8.25% / 8.35%. Before the atlas got
  its TSL shader, the atlas proxy on WebGPU was the same as the baked one (7.86%).
- Changing `pixelError` from 2 to 16 (264 meshes fading, 173 of them atlas proxies): 50 / 50 / 0%
  halfway through, as on WebGL. With shadows on, no errors.

With an `AutoLod` (two levels) in a `ClippingGroup` and shadows on: halfway through a fade, the kept side
showed both levels dithered (142 / 138 pixels) and the clipped side nothing; flipping the plane during the
fade moved the cut at once. With the second level made invisible, the brightness of the ground in the
shadow went 78 → 91 → 105 → 118 → 129 at 0 / 25 / 50 / 75 / 100% of the fade (linear). Before the fixes
for the shadow pass, a fade with shadows on and `autoUpdate` threw in `NodeUniformsGroup`.
