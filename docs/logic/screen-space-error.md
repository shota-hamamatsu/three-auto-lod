# Screen-space error

When to switch LoD is decided by **how many pixels on screen** a level would be off from the original shape.

## Distance factor

![How a geometric error e at distance d projects to pixels on screen](/images/screen-space-error.en.svg)

_The same error e looks smaller on screen the farther away it is_

With a perspective projection, a segment of length e at distance d appears roughly this long on screen
(H is the viewport height in px, fov the vertical field of view).

```
px = (e / d) × H / (2 · tan(fov / 2))
```

This is `pixelError` or less from the following distance.

```
d ≥ e × k,    k = H / (2 · tan(fov / 2) · pixelError)
```

`distanceFactor({ fov, viewportHeight, pixelError })` returns this k.

## Switch distances of mesh LoD

From the error of each level, `levelErrors[i]` (in local units, returned by meshoptimizer; for skinned and
morphed meshes also [measured in poses](./simplification#deformed-meshes)),

```
levels[i].distance = levelErrors[i] × world scale × k
```

is set by `AutoLod.updateThresholds` / `updateLodThresholds`. The world scale is
`matrixWorld.getMaxScaleOnAxis()`. Level selection itself is the same as `THREE.LOD` (distance to the camera / zoom,
with hysteresis only on the displayed level).

For a skinned mesh, the scale is the largest one of its bones (`bone.matrixWorld × boneInverse`), and the distance is the
one to a point that follows its main bone: the center of the vertices moved by the bone with the most weight. The
matrix of the mesh itself often says neither (an armature scaled by 0.01, a character moved by its root bone).

With an orthographic camera the size on screen does not depend on the distance: an error e shows as
`e × viewportHeight × zoom / (top − bottom)` px. So the distance compared with the switch distances is the one at which
a perspective camera with the `fov` of the thresholds (50° for an orthographic camera in `updateLodThresholds`) shows
things at that size, `(top − bottom) / zoom / (2 tan(fov / 2))`: the level follows the zoom, not where the camera is.
The same holds for `InstancedLod`, `BatchedLod` and `Hlod`.

When `fov`, the viewport height, `pixelError` or the object's scale changes, call `updateLodThresholds` again.
Until it is first called, the distances assume a 50° `fov`, a 1080 px high viewport, a `pixelError` of 2 and world
scale 1, so a forgotten call still gives reasonable switch distances on a typical screen.

![Levels 0 to 4 switching with the distance from the camera](/images/lod-distances.en.svg)

_Coarser levels take over farther away. The boundaries d1 to d4 are proportional to the errors of the levels_

## HLOD

HLOD uses, every frame, the distance d to the **point of the node's bounding sphere closest to the camera**, and
uses a proxy that satisfies

```
error × world scale × k ≤ d
```

(see [Building and selecting HLOD](./hlod) for details).

## Limits of geometric error

meshoptimizer's error is geometric (how far vertices move), so shading degradation (faceting, normal changes)
tends to be underestimated. As a visual criterion, start tuning `pixelError` at around 1–2 px.

For reference (RTX 4060, generated sample of about 7.4 M triangles): without LoD about 1.6 ms/frame → with LoD about
0.55 ms/frame (220 K triangles).
