// Screen-space error: how a geometric error (local units) turns into LoD switch distances,
// shared by AutoLod, InstancedLod, BatchedLod and Hlod.
import { MathUtils } from 'three';
import type { Camera, Object3D } from 'three';

/** Parameters for converting screen-space error into LoD switch distances. */
export interface ScreenSpaceErrorParams {
  /** Vertical field of view in degrees (perspective camera). */
  fov: number;
  /** Height of the drawing buffer / viewport in CSS pixels. */
  viewportHeight: number;
  /** Maximum allowed on-screen error in pixels. Larger = more aggressive LoD. */
  pixelError: number;
}

/**
 * Returns `k` such that a geometric error `e` (world units) projects to at most
 * `pixelError` pixels when the object is at distance `e * k` or farther.
 */
export function distanceFactor({
  fov,
  viewportHeight,
  pixelError,
}: ScreenSpaceErrorParams): number {
  const tanHalfFov = Math.tan(MathUtils.degToRad(fov) / 2);
  return viewportHeight / (2 * tanHalfFov * Math.max(pixelError, 1e-6));
}

/** Field of view assumed for cameras without one (orthographic). @internal */
export const DEFAULT_FOV = 50;

/**
 * For an orthographic camera, the distance to compare with switch distances: the size on screen
 * does not depend on the distance there, only on the zoom and the height of the view, so this is
 * the distance at which a perspective camera with `fov` (the one the thresholds were made for)
 * shows things at the same size. Null for other cameras (use the distance divided by the zoom).
 * @internal
 */
export function orthographicDistance(
  camera: Camera & { zoom?: number },
  fov: number,
): number | null {
  const ortho = camera as Partial<
    Record<'isOrthographicCamera', boolean> & Record<'top' | 'bottom' | 'zoom', number>
  >;
  if (ortho.isOrthographicCamera !== true) return null;
  const height = ((ortho.top ?? 1) - (ortho.bottom ?? -1)) / (ortho.zoom ?? 1);
  return height / (2 * Math.tan(MathUtils.degToRad(fov) / 2));
}

/**
 * Screen-space error parameters assumed until thresholds are set with `updateLodThresholds`
 * (or `updateThresholds`): fov 50°, a 1080 px high viewport, 2 px error, world scale 1.
 */
const DEFAULT_SCREEN_SPACE_ERROR: Readonly<ScreenSpaceErrorParams> = {
  fov: DEFAULT_FOV,
  viewportHeight: 1080,
  pixelError: 2,
};

/** Switch distance of `error` under {@link DEFAULT_SCREEN_SPACE_ERROR}. @internal */
export function defaultDistance(error: number): number {
  return error * distanceFactor(DEFAULT_SCREEN_SPACE_ERROR);
}

/** Hysteresis of the levels created by this library unless given (`BuildLodOptions.hysteresis`). @internal */
export const DEFAULT_HYSTERESIS = 0.1;

/**
 * Switch distance per unit of geometric error (local units) for `object`: {@link distanceFactor}
 * times the object's world scale (`scale`: that of a skinned mesh, which its bones decide).
 * @internal
 */
export function errorToDistance(
  object: Object3D,
  params: ScreenSpaceErrorParams,
  scale = object.matrixWorld.getMaxScaleOnAxis(),
): number {
  return scale * distanceFactor(params);
}

/**
 * Sets `levels[i].distance` from `levelErrors[i]` for `params` and the object's world scale
 * (`AutoLod`, `InstancedLod`), or `scale` if given.
 */
export function updateLevelDistances(
  lod: Object3D & { levels: { distance: number }[]; levelErrors: readonly number[] },
  params: ScreenSpaceErrorParams,
  scale?: number,
): void {
  const k = errorToDistance(lod, params, scale);
  lod.levels.forEach((level, i) => {
    level.distance = (lod.levelErrors[i] ?? 0) * k;
  });
}

/**
 * Updates the thresholds of every `AutoLod`, `InstancedLod` and `BatchedLod` under `root`.
 * World matrices are updated first so that world scale is taken into account.
 * Call it after building (and on resize / fov change); until then the LoD objects assume a 50°
 * fov, a 1080 px high viewport, a 2 px error and world scale 1.
 * @param camera Its `fov` is used (50 when it has none, e.g. an orthographic camera, whose
 *   zoom and view height decide the level instead of its distance).
 * @param viewportHeight Height of the viewport in CSS pixels.
 * @param pixelError Maximum allowed on-screen error in pixels. Larger = more aggressive LoD.
 */
export function updateLodThresholds(
  root: Object3D,
  camera: Camera & { fov?: number },
  viewportHeight: number,
  pixelError = 2,
): void {
  root.updateMatrixWorld();
  const params: ScreenSpaceErrorParams = {
    fov: camera.fov ?? DEFAULT_FOV,
    viewportHeight,
    pixelError,
  };
  root.traverse((object) => {
    // Flags rather than `instanceof`: the LoD classes import this module.
    const lod = object as Partial<
      Record<'isAutoLod' | 'isInstancedLod' | 'isBatchedLod', boolean>
    > & {
      updateThresholds?: (params: ScreenSpaceErrorParams) => void;
    };
    if (lod.isAutoLod || lod.isInstancedLod || lod.isBatchedLod) lod.updateThresholds?.(params);
  });
}
