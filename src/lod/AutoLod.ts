import { LOD, Vector3 } from 'three';
import type { Camera, Intersection, Object3D, Raycaster } from 'three';
import { FadeController, fadeClock } from '../render/FadeController.js';
import {
  DEFAULT_FOV,
  DEFAULT_HYSTERESIS,
  defaultDistance,
  orthographicDistance,
  updateLevelDistances,
  type ScreenSpaceErrorParams,
} from './screenSpaceError.js';
import { inShadowPass } from './shadowPass.js';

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
 * dither (see `FadeController`); the level is chosen like `THREE.LOD` (distance / zoom,
 * per-level hysteresis), except that with an orthographic camera it depends on the zoom and the
 * height of the view, not on the distance (see `updateLodThresholds`). `update()` is called by the renderer as usual
 * (`autoUpdate`) and uses `fadeClock.now()` as time.
 */
export class AutoLod extends LOD {
  readonly isAutoLod = true;
  /** Geometric error per level in local units. `levelErrors[0]` is always 0. */
  levelErrors: number[] = [];
  private readonly fader = new FadeController();
  private selectedLevel = 0;
  /**
   * The level the fader settled on (shown alone, nothing fading), or -1 when the next
   * {@link update} must run in full; with the level count it was settled with.
   */
  private settledLevel = -1;
  private settledCount = 0;
  /** The fov the thresholds were made for (see `orthographicDistance`). */
  private thresholdFov = DEFAULT_FOV;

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
    const levels = this.levels;
    if (levels.length <= 1) {
      if (!inShadowPass(this)) super.update(camera);
      return;
    }
    let distance = orthographicDistance(camera, this.thresholdFov);
    if (distance === null) {
      _cameraPosition.setFromMatrixPosition(camera.matrixWorld);
      _objectPosition.setFromMatrixPosition(this.matrixWorld);
      distance = _cameraPosition.distanceTo(_objectPosition) / (camera.zoom ?? 1);
    }

    let i = 1;
    for (; i < levels.length; i++) {
      const level = levels[i] as (typeof levels)[number];
      let levelDistance = level.distance;
      // Hysteresis applies to the level currently shown (as in THREE.LOD).
      if (i === this.selectedLevel) levelDistance -= levelDistance * level.hysteresis;
      if (distance < levelDistance) break;
    }
    const selectedLevel = i - 1;

    // The common case: the same level, shown alone. Nothing to change, so this costs no
    // traversal or allocation (and needs no shadow-pass check: it changes nothing either).
    if (
      selectedLevel === this.settledLevel &&
      levels.length === this.settledCount &&
      this.fader.fading === 0
    ) {
      this.fader.idle(time);
      return;
    }
    // WebGPURenderer calls this again with the shadow camera; keep the selection for the view.
    if (inShadowPass(this)) return;
    this.selectedLevel = selectedLevel;

    const selected = (levels[selectedLevel] as (typeof levels)[number]).object;
    this.fader.update(
      new Set([selected]),
      time,
      levels.map((l) => l.object),
    );
    // Once nothing fades, every other level is hidden and `selected` is shown alone.
    this.settledLevel = this.fader.fading === 0 ? selectedLevel : -1;
    this.settledCount = levels.length;
  }

  /** The objects that may cross-fade (the levels), for `precompileFade`. */
  fadeObjects(): Object3D[] {
    return this.levels.map((l) => l.object);
  }

  /** Restores the materials of fading levels and fires `dispose`. */
  override dispose(): void {
    this.fader.dispose();
    this.settledLevel = -1;
    // Not `super.dispose()`: `Object3D.dispose` does not exist in three r170.
    this.dispatchEvent({ type: 'dispose' } as never);
  }

  /**
   * Adds a level like `THREE.LOD.addLevel`. Its error in {@link levelErrors} is the one whose
   * default switch distance is `distance`, so {@link updateThresholds} scales it like the other
   * levels. The level object is no longer raycast on its own (see {@link raycast}); its
   * `raycast` is restored by {@link removeLevel}.
   */
  override addLevel(object: Object3D, distance = 0, hysteresis = 0): this {
    super.addLevel(object, distance, hysteresis);
    this.settledLevel = -1;
    // `THREE.LOD.addLevel` inserts by distance; keep the errors at the same positions.
    const index = this.levels.findIndex((l) => l.object === object);
    this.levelErrors.splice(index, 0, distance / defaultDistance(1));
    if (!levelRaycasts.has(object)) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with `call(object)`
      levelRaycasts.set(object, object.raycast);
      object.raycast = noRaycast;
    }
    return this;
  }

  /** Removes a level like `THREE.LOD.removeLevel`, with its entry in {@link levelErrors}. */
  override removeLevel(distance: number): boolean {
    const index = this.levels.findIndex((l) => l.distance === distance);
    const level = this.levels[index];
    const removed = super.removeLevel(distance);
    if (removed && level) {
      this.settledLevel = -1;
      this.levelErrors.splice(index, 1);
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
    // The exact error, not the one `addLevel` derived from the distance.
    this.levelErrors[this.levels.findIndex((l) => l.object === object)] = error;
    return this;
  }

  /**
   * `THREE.LOD.copy` only copies level objects; this also copies the level errors and
   * non-level children (e.g. children of the original mesh moved under the LoD).
   */
  override copy(source: this, recursive = true): this {
    super.copy(source, recursive);
    this.levelErrors = [...source.levelErrors];
    this.thresholdFov = source.thresholdFov;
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
    updateLevelDistances(this, params);
    this.thresholdFov = params.fov;
  }
}

/** Type guard for {@link AutoLod}. */
export function isAutoLod(object: Object3D): object is AutoLod {
  return (object as Partial<AutoLod>).isAutoLod === true;
}
