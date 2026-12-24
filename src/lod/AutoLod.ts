import { BufferGeometry, LOD, Vector3 } from 'three';
import type { Camera, Intersection, Mesh, Object3D, Raycaster, Skeleton } from 'three';
import { FadeController, fadeClock } from '../render/FadeController.js';
import {
  DEFAULT_FOV,
  DEFAULT_HYSTERESIS,
  defaultDistance,
  orthographicDistance,
  updateLevelDistances,
  type ScreenSpaceErrorParams,
} from './screenSpaceError.js';
import { isSkinnedMesh, shareDeformation } from './deformedLevels.js';
import { inShadowPass } from './shadowPass.js';
import { skinnedWorldPosition, skinnedWorldScale } from './skinnedPose.js';

const _cameraPosition = new Vector3();
const _objectPosition = new Vector3();

/** The own `raycast` of each level object, which is disabled while it is a level. */
const levelRaycasts = new WeakMap<Object3D, Object3D['raycast']>();
/** See {@link AutoLod.geometry}. */
const morphStandIns = new WeakMap<BufferGeometry, BufferGeometry>();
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
 * height of the view, not on the distance (see `updateLodThresholds`), and that a skinned mesh is
 * where its bones put it, not at its own origin. `update()` is called by the renderer as usual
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

  /**
   * The morph influences of level 0 (shared by all levels), so that animations and code that
   * address the original mesh by name also work on the LoD in its place. Undefined without
   * morph targets.
   */
  get morphTargetInfluences(): number[] | undefined {
    return (this.levels[0]?.object as Mesh | undefined)?.morphTargetInfluences;
  }
  set morphTargetInfluences(value: number[] | undefined) {
    if (!value) return;
    for (const { object } of this.levels) {
      if ((object as Mesh).morphTargetInfluences) (object as Mesh).morphTargetInfluences = value;
    }
  }

  /** The morph target names of level 0 (see {@link morphTargetInfluences}). */
  get morphTargetDictionary(): Record<string, number> | undefined {
    return (this.levels[0]?.object as Mesh | undefined)?.morphTargetDictionary;
  }

  /** The skeleton of level 0 (shared by all levels). Undefined without skinning. */
  get skeleton(): Skeleton | undefined {
    const object = this.levels[0]?.object;
    return isSkinnedMesh(object) ? object.skeleton : undefined;
  }

  /**
   * Only for `PropertyBinding`, which binds `name.morphTargetInfluences[i]` tracks (FBXLoader)
   * only to objects whose geometry has morph attributes: a geometry with nothing else, so that
   * e.g. `Box3.setFromObject` does not count level 0 twice. Undefined without morph targets.
   * @internal
   */
  get geometry(): BufferGeometry | undefined {
    const geometry = (this.levels[0]?.object as Mesh | undefined)?.geometry;
    if (!geometry || Object.keys(geometry.morphAttributes).length === 0) return undefined;
    let standIn = morphStandIns.get(geometry);
    if (!standIn) {
      standIn = new BufferGeometry();
      standIn.morphAttributes = geometry.morphAttributes;
      morphStandIns.set(geometry, standIn);
    }
    return standIn;
  }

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
      const original = levels[0]?.object;
      if (!isSkinnedMesh(original) || !skinnedWorldPosition(original, _objectPosition)) {
        _objectPosition.setFromMatrixPosition(this.matrixWorld);
      }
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
   * non-level children (e.g. children of the original mesh moved under the LoD), in the order
   * of the source (`SkeletonUtils.clone` walks both side by side to find the cloned bones).
   */
  override copy(source: this, recursive = true): this {
    super.copy(source, recursive);
    this.levelErrors = [...source.levelErrors];
    this.thresholdFov = source.thresholdFov;
    this.fadeDuration = source.fadeDuration;
    if (recursive) {
      const clones = new Map(source.levels.map((l, i) => [l.object, this.levels[i]?.object]));
      const children = source.children.map((child) => {
        const clone = clones.get(child) ?? child.clone();
        if (!clones.has(child)) this.add(clone);
        return clone;
      });
      this.children.splice(0, this.children.length, ...children);
    }
    // The clones have their own influences and bounds: share those of the new level 0.
    const [original, ...others] = this.levels.map((l) => l.object as Mesh);
    if (original) for (const level of others) shareDeformation(original, level);
    return this;
  }

  /** Recomputes `levels[i].distance` from the level errors and screen-space error params. */
  updateThresholds(params: ScreenSpaceErrorParams): void {
    const original = this.levels[0]?.object;
    updateLevelDistances(
      this,
      params,
      isSkinnedMesh(original) ? skinnedWorldScale(original) : undefined,
    );
    this.thresholdFov = params.fov;
  }
}

/** Type guard for {@link AutoLod}. */
export function isAutoLod(object: Object3D): object is AutoLod {
  return (object as Partial<AutoLod>).isAutoLod === true;
}
