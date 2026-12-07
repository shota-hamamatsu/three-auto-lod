import { LOD, MathUtils, Vector3 } from 'three';
import type { Camera, Intersection, Object3D, Raycaster } from 'three';
import { FadeController, fadeClock } from '../render/FadeController.js';
import { inShadowPass } from './shadowPass.js';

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
 * Screen-space error parameters assumed until thresholds are set with `updateLodThresholds`
 * (or `updateThresholds`): fov 50°, a 1080 px high viewport, 2 px error, world scale 1.
 * @internal
 */
export const DEFAULT_SCREEN_SPACE_ERROR: Readonly<ScreenSpaceErrorParams> = {
  fov: 50,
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
 * times the object's world scale.
 * @internal
 */
export function errorToDistance(object: Object3D, params: ScreenSpaceErrorParams): number {
  return object.matrixWorld.getMaxScaleOnAxis() * distanceFactor(params);
}

const _cameraPosition = new Vector3();
const _objectPosition = new Vector3();

/** The own `raycast` of each level object, which is disabled while it is a level. */
const levelRaycasts = new WeakMap<Object3D, Object3D['raycast']>();
const noRaycast = (): void => undefined;

/**
 * A `THREE.LOD` whose switch distances are derived from each level's geometric error.
 *
 * `levelErrors[i]` is the deviation of level `i` from level 0, in the object's local units.
 * Call {@link AutoLod.updateThresholds} whenever the camera fov, viewport size,
 * pixel error or the object's world scale changes.
 *
 * Level switches are cross-faded over {@link fadeDuration} seconds with a screen-space
 * dither (see `FadeController`); the level is chosen exactly like `THREE.LOD` (distance /
 * zoom, per-level hysteresis). `update()` is called by the renderer as usual
 * (`autoUpdate`) and uses `fadeClock.now()` as time.
 */
export class AutoLod extends LOD {
  readonly isAutoLod = true;
  /** Geometric error per level in local units. `levelErrors[0]` is always 0. */
  levelErrors: number[] = [];
  private readonly fader = new FadeController();
  private selectedLevel = 0;

  /** Duration of a cross-fade between levels, in seconds. 0 switches instantly. */
  get fadeDuration(): number {
    return this.fader.duration;
  }
  set fadeDuration(value: number) {
    this.fader.duration = value;
  }

  /** Whether a level switch is currently being cross-faded. */
  get isFading(): boolean {
    return this.fader.fading > 0;
  }

  /** The selected level (the one being faded in during a cross-fade). */
  override getCurrentLevel(): number {
    return this.selectedLevel;
  }

  /**
   * Selects the level like `THREE.LOD.update` and cross-fades to it.
   * @param time Current time in seconds; defaults to `fadeClock.now()`.
   */
  override update(camera: Camera & { zoom?: number }, time: number = fadeClock.now()): void {
    // WebGPURenderer calls this again with the shadow camera; keep the selection for the view.
    if (inShadowPass(this)) return;
    const levels = this.levels;
    if (levels.length <= 1) {
      super.update(camera);
      return;
    }
    _cameraPosition.setFromMatrixPosition(camera.matrixWorld);
    _objectPosition.setFromMatrixPosition(this.matrixWorld);
    const distance = _cameraPosition.distanceTo(_objectPosition) / (camera.zoom ?? 1);

    let i = 1;
    for (; i < levels.length; i++) {
      const level = levels[i] as (typeof levels)[number];
      let levelDistance = level.distance;
      // Hysteresis applies to the level currently shown (as in THREE.LOD).
      if (i === this.selectedLevel) levelDistance -= levelDistance * level.hysteresis;
      if (distance < levelDistance) break;
    }
    this.selectedLevel = i - 1;

    const selected = (levels[this.selectedLevel] as (typeof levels)[number]).object;
    this.fader.update(
      new Set([selected]),
      time,
      levels.map((l) => l.object),
    );
  }

  /** The objects that may cross-fade (the levels), for `precompileFade`. */
  fadeObjects(): Object3D[] {
    return this.levels.map((l) => l.object);
  }

  /** Restores the materials of fading levels and fires `dispose`. */
  override dispose(): void {
    this.fader.dispose();
    // Not `super.dispose()`: `Object3D.dispose` does not exist in three r170.
    this.dispatchEvent({ type: 'dispose' } as never);
  }

  /**
   * Adds a level like `THREE.LOD.addLevel`. The level object is no longer raycast on its own
   * (see {@link raycast}); its `raycast` is restored by {@link removeLevel}.
   */
  override addLevel(object: Object3D, distance = 0, hysteresis = 0): this {
    super.addLevel(object, distance, hysteresis);
    if (!levelRaycasts.has(object)) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with `call(object)`
      levelRaycasts.set(object, object.raycast);
      object.raycast = noRaycast;
    }
    return this;
  }

  override removeLevel(distance: number): boolean {
    const level = this.levels.find((l) => l.distance === distance);
    const removed = super.removeLevel(distance);
    if (removed && level) {
      const raycast = levelRaycasts.get(level.object);
      levelRaycasts.delete(level.object);
      if (level.object.raycast === noRaycast) {
        // Back to the prototype's method, or to the own one it had before.
        delete (level.object as Partial<Object3D>).raycast;
        if (raycast && level.object.raycast !== raycast) level.object.raycast = raycast;
      }
    }
    return removed;
  }

  /**
   * Raycasts level 0 (the original shape) whatever level is shown, so a hit is reported once,
   * with `object` set to the level 0 mesh (the original mesh). The other levels are not tested.
   */
  override raycast(raycaster: Raycaster, intersects: Intersection[]): void {
    const object = this.levels[0]?.object;
    if (!object || !object.layers.test(raycaster.layers)) return;
    levelRaycasts.get(object)?.call(object, raycaster, intersects);
  }

  /**
   * Adds a level by its geometric error (in local units, 0 for the original) instead of a
   * distance, and records it in {@link levelErrors}. Call {@link updateThresholds} (or
   * `updateLodThresholds`) to fit the switch distances to the camera and viewport; until then
   * they assume a 50° fov, a 1080 px high viewport, a 2 px error and world scale 1.
   * @param hysteresis As in `THREE.LOD.addLevel`. Default 0.1 (as `BuildLodOptions.hysteresis`).
   */
  addErrorLevel(object: Object3D, error: number, hysteresis = DEFAULT_HYSTERESIS): this {
    this.addLevel(object, defaultDistance(error), hysteresis);
    // `addLevel` keeps the levels sorted by distance, which grows with the error.
    const index = this.levels.findIndex((l) => l.object === object);
    this.levelErrors.splice(index, 0, error);
    return this;
  }

  /**
   * `THREE.LOD.copy` only copies level objects; this also copies the level errors and
   * non-level children (e.g. children of the original mesh moved under the LoD).
   */
  override copy(source: this, recursive = true): this {
    super.copy(source, recursive);
    this.levelErrors = [...source.levelErrors];
    this.fadeDuration = source.fadeDuration;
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
    const k = errorToDistance(this, params);
    this.levels.forEach((level, i) => {
      level.distance = (this.levelErrors[i] ?? 0) * k;
    });
  }
}

/** Type guard for {@link AutoLod}. */
export function isAutoLod(object: Object3D): object is AutoLod {
  return (object as Partial<AutoLod>).isAutoLod === true;
}

/**
 * Updates the thresholds of every {@link AutoLod}, `InstancedLod` and `BatchedLod` under `root`.
 * World matrices are updated first so that world scale is taken into account.
 * Call it after building (and on resize / fov change); until then the LoD objects assume a 50°
 * fov, a 1080 px high viewport, a 2 px error and world scale 1.
 * @param camera Its `fov` is used (50 when it has none, e.g. an orthographic camera).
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
  const params: ScreenSpaceErrorParams = { fov: camera.fov ?? 50, viewportHeight, pixelError };
  root.traverse((object) => {
    const lod = object as Partial<
      Record<'isAutoLod' | 'isInstancedLod' | 'isBatchedLod', boolean>
    > & { updateThresholds?: (params: ScreenSpaceErrorParams) => void };
    if (lod.isAutoLod || lod.isInstancedLod || lod.isBatchedLod) lod.updateThresholds?.(params);
  });
}
