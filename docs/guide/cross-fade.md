# Cross-fade

`AutoLod`, `InstancedLod` and `Hlod` cross-fade level (proxy) switches over `fadeDuration` seconds (default 0.25 s).
They blend with **dithering (screen door)** instead of alpha blending, so materials stay opaque with depth
writes and need no sorting.

```ts
lod.fadeDuration = 0.4; // AutoLod
hlod.fadeDuration = 0; // 0 switches instantly
```

![HLOD in the middle of a fade (colored by depth)](/images/cross-fade-mid.jpg)

_Right after changing pixelError from 2 to 16, mid-fade. The old and new proxies are mixed pixel by pixel_

## Your materials are not modified

Only while a mesh is fading, its material is temporarily swapped for a clone with the dither injected, and
restored when the fade ends. Clones are made per original material and shared by all meshes (`fadeMaterialCache`).

::: warning After changing a material
Clones are created from the original material as it was at its first fade. If you later change its color,
wireframe and so on, call the following so that the clones are recreated.

```ts
import { fadeMaterialCache } from 'three-auto-lod';
fadeMaterialCache.dispose();
```

If you `material.dispose()` the original material, its clones are disposed automatically.

Clipping planes are shared with the clones: moving a `Plane` of `material.clippingPlanes` (a section view, for
example) also applies while fading. Only replacing the array itself needs `fadeMaterialCache.dispose()`.
:::

## Precompiling shaders

A fade clone is a different shader program from its original material, so by default it is **compiled on the
frame of the first fade**, which can stall a large switch for tens of milliseconds.
`precompileFade` compiles the clones of every material that can fade, in advance.

```ts
import { precompileFade } from 'three-auto-lod';

// After lights, fog and shadows are set up (they change the shaders)
const result = await precompileFade(renderer, scene, camera);
// { variants, materials, baseMaterials, shadowMaterials, baseShadowMaterials }
```

- By default it looks for `AutoLod` / `Hlod` (objects with `fadeObjects()`) in `scene`.
  You can also pass the targets as the fourth argument.
- It also compiles each level's own material (`baseMaterials`), so a level that has not been drawn yet does not
  compile on its first fade either.
- It uses `renderer.compileAsync` (`KHR_parallel_shader_compile`), so the main thread barely stalls.
- Call it again after changing lights, shadows or materials.

## InstancedMesh

`InstancedLod` fades per instance. A switching instance is in the `InstancedMesh` of both the old
and the new level, and a per-instance attribute (`lodFade`) sets its dither amount and direction.
Opacity is not quantized, so each original material has a single clone
(`fadeMaterialCache.clone(material, 'instanced')`), shown only by levels that have fading instances.
`precompileFade` compiles it too.

`BatchedLod` (`BatchedMesh`) does not fade; it switches instantly.

## WebGPU

`WebGPURenderer` does not use `onBeforeCompile`. Call `enableWebGPU()` from `three-auto-lod/webgpu` once, and the dither is added as a TSL `maskNode` (which also fades
shadows). Without it, set `fadeDuration = 0`. See [WebGPU](./webgpu).

## Shadows

Shadows (shadow maps) fade together with the meshes. A fading mesh gets dithered materials as
`customDepthMaterial` / `customDistanceMaterial`, which are restored when the fade ends.

| Shadow map          | Behavior                                                           |
| ------------------- | ------------------------------------------------------------------ |
| `BasicShadowMap`    | The old and new shadows also swap pixel by pixel                   |
| `PCFShadowMap` etc. | Same (the filter blurs the boundary a little)                      |
| `VSMShadowMap`      | Averaged by the blur, so the shadow intensity changes continuously |

![Shadows before, during and after a fade. Mid-fade, the outlines of the old and new shadows mix through the dither](/images/shadow-fade.png)

_Only the shadows of a mesh LoD switch, seen from above (left: level 0, middle: mid-fade, right: the simplified level). Mid-fade, where the old and new shadows differ, they mix pixel by pixel (`BasicShadowMap`; the meshes are hidden from the camera and simplified strongly to make the difference visible)_

If `renderer.shadowMap.enabled` and a light casts shadows, `precompileFade` also compiles the shadow materials,
including the plain ones three.js draws non-fading shadows with (`baseShadowMaterials`).

::: tip VSM caveat
With VSM, if nothing is drawn in the shadow map behind a shadow caster (as seen from the light), its shadow
mostly disappears while fading. This does not happen in ordinary scenes where the ground receiving the shadow
is drawn with `receiveShadow`.
:::

## Time

`AutoLod` has `update(camera)` called by the renderer, so it reads the time from `fadeClock.now()`
(`performance.now() / 1000`). Replace it to control time, for example in tests.

```ts
import { fadeClock } from 'three-auto-lod';
fadeClock.now = () => myTime;
```

`Hlod.update(camera, height, time)` also takes the time as an argument.

See [Cross-fade and shadows](/logic/cross-fade) for how it works.
