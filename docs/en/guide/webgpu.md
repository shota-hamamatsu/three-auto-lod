# WebGPU

The library also works with `WebGPURenderer` (`three/webgpu`). Building (`buildLodAsync` and so on)
does not depend on the renderer.

| Feature                        | On WebGPU                                                          |
| ------------------------------ | ------------------------------------------------------------------ |
| `AutoLod` switching            | Works as is (the renderer calls `update(camera)`)                  |
| `InstancedLod` / `BatchedLod`  | Work as is                                                         |
| Cross-fade (including shadows) | Works after `enableWebGPUFade()`; otherwise use `fadeDuration = 0` |
| `precompileFade`               | Compiles the fade materials; shadow-pass materials are not handled |
| `Hlod`                         | Not tested                                                         |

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
`enableWebGPUFade()` draws both the old and the new level in full.

## Enabling cross-fades

```ts
import { enableWebGPUFade } from 'three-auto-lod/webgpu';

enableWebGPUFade(); // once, before rendering
```

- The fade clones get the same dither as on WebGL (interleaved gradient noise) as a TSL
  `maskNode`. The WebGPU shadow pass uses `maskNode` too, so shadows fade along.
- It works with built-in materials (converted to node materials by the renderer) and with node
  materials. If the original material has a `maskNode`, a pixel is drawn only if both pass. The
  original materials are not modified.
- The clones of one original material share one shader; the opacity is a per-material uniform
  (`materialReference`). `InstancedLod` reads a per-instance attribute.
- `three-auto-lod/webgpu` imports `three/tsl`. WebGL-only apps do not import this subpath, so the
  node system is not bundled.
- It needs a three.js version whose node materials have `maskNode` (tested with r187).

`precompileFade(renderer, scene, camera)` also accepts a `WebGPURenderer` (it uses `compileAsync`).

## What was tested

In the glTF viewer (`?renderer=webgpu`): halfway through a fade of `AutoLod` and `InstancedLod`,
the changed pixels were "same as before 50% / same as after 50% / neither 0%" (as on WebGL), and
`BatchedLod` switched and drew correctly.
