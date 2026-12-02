import { LOD, MathUtils } from 'three';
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

/**
 * A `THREE.LOD` whose switch distances are derived from each level's geometric error.
 *
 * `levelErrors[i]` is the deviation of level `i` from level 0, in the object's local units.
 * Call {@link AutoLod.updateThresholds} whenever the camera fov, viewport size,
 * pixel error or the object's world scale changes.
 */
export class AutoLod extends LOD {
  readonly isAutoLod = true;
  /** Geometric error per level in local units. `levelErrors[0]` is always 0. */
  levelErrors: number[] = [];

  addErrorLevel(object: Object3D, error: number, hysteresis = 0): this {
    // Use the error as a provisional distance so that levels stay ordered.
    this.addLevel(object, error, hysteresis);
    this.levelErrors = this.levels.map((l) => l.distance);
    return this;
  }

  /**
   * `THREE.LOD.copy` only copies level objects; this also copies the level errors and
   * non-level children (e.g. children of the original mesh moved under the LoD).
   */
  override copy(source: this, recursive = true): this {
    super.copy(source, recursive);
    this.levelErrors = [...source.levelErrors];
    if (recursive) {
      const levelObjects = new Set(source.levels.map((l) => l.object));
      for (const child of source.children) {
        if (!levelObjects.has(child)) this.add(child.clone());
      }
    }
    return this;
  }

  /** Recomputes `levels[i].distance` from the level errors and screen-space error params. */
  updateThresholds(params: ScreenSpaceErrorParams): void {
    const worldScale = this.matrixWorld.getMaxScaleOnAxis();
    const k = distanceFactor(params);
    this.levels.forEach((level, i) => {
      level.distance = (this.levelErrors[i] ?? 0) * worldScale * k;
    });
  }
}

/** Type guard for {@link AutoLod}. */
export function isAutoLod(object: Object3D): object is AutoLod {
  return (object as Partial<AutoLod>).isAutoLod === true;
}

/**
 * Updates the thresholds of every {@link AutoLod} under `root`.
 * World matrices are updated first so that world scale is taken into account.
 */
export function updateLodThresholds(
  root: Object3D,
  camera: Camera & { fov?: number },
  viewportHeight: number,
  pixelError: number,
): void {
  root.updateMatrixWorld();
  const params: ScreenSpaceErrorParams = { fov: camera.fov ?? 50, viewportHeight, pixelError };
  root.traverse((object) => {
    if (isAutoLod(object)) object.updateThresholds(params);
  });
}
