import {
  BufferGeometry,
  DynamicDrawUsage,
  Frustum,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Object3D,
  Vector3,
} from 'three';
import type { Camera, Intersection, Material, Raycaster } from 'three';
import { fadeClonesOf, INSTANCED_FADE_ATTRIBUTE, setMaterials } from '../render/crossFade.js';
import { fadeClock } from '../render/FadeController.js';
import {
  DEFAULT_FOV,
  DEFAULT_HYSTERESIS,
  defaultDistance,
  orthographicDistance,
  updateLevelDistances,
  type ScreenSpaceErrorParams,
} from './screenSpaceError.js';
import { copyDrawState } from '../utils/drawState.js';
import { shareGeometry } from '../utils/shareGeometry.js';
import { FADING_OUT, LevelSlots, MIN_LEVEL_CAPACITY, SELECTED } from './instancedLevelSlots.js';
import { inShadowPass } from './shadowPass.js';

/** One level of an {@link InstancedLod}. */
export interface InstancedLodLevel {
  /**
   * The `InstancedMesh` drawing the instances that currently show this level. Its buffers are
   * sized to them, and it is replaced (same geometry and material) when they are resized.
   */
  object: InstancedMesh;
  /** Switch distance for an instance of scale 1 (set by `updateThresholds`). */
  distance: number;
  /** Hysteresis of this level (as in `THREE.LOD`). */
  hysteresis: number;
  /**
   * Material(s) the level is drawn with, initially the source's. Assign here rather than to
   * `object.material`, which is swapped for fade clones while instances fade.
   */
  material: Material | Material[];
}

const _camera = new Vector3();
const _inverse = new Matrix4();
const _matrix = new Matrix4();
const _scale = new Vector3();
const _center = new Vector3();
const _frustum = new Frustum();
/** Frustum planes in the local space of the `InstancedLod`: (nx, ny, nz, constant) x 6. */
const _planes = new Float32Array(24);

/**
 * LoD for an `InstancedMesh`: the level is chosen per instance (by its distance and scale,
 * like `THREE.LOD`), and each level is drawn by one `InstancedMesh` holding the instances
 * that show it. Level switches cross-fade per instance with the same dither as `AutoLod`.
 *
 * The original `InstancedMesh` is kept as {@link source} (not rendered): it holds the
 * instance matrices and colors. Change them with {@link setMatrixAt} / {@link setColorAt},
 * or on `source` directly followed by `needsUpdate = true` on its attribute.
 *
 * Like `THREE.LOD`, renderers call {@link update} while rendering (`autoUpdate`).
 * With {@link frustumCulling}, instances outside the view are not drawn.
 */
export class InstancedLod extends Object3D {
  readonly isInstancedLod = true;
  /** Makes renderers call {@link update} with the rendering camera, like `THREE.LOD`. */
  readonly isLOD = true;
  /** Whether renderers call {@link update} (as `THREE.LOD.autoUpdate`). */
  autoUpdate = true;
  /** Geometric error per level in local units. `levelErrors[0]` is always 0. */
  levelErrors: number[] = [];
  readonly levels: InstancedLodLevel[] = [];
  /** Duration of a cross-fade between levels, in seconds. 0 switches instantly. */
  fadeDuration = 0.25;
  /**
   * The original instanced mesh: instance data, material, geometry (level 0). It is not in the
   * scene; the levels draw its instances. Edit instances through it (or {@link setMatrixAt} /
   * {@link setColorAt}).
   */
  readonly source: InstancedMesh;
  /**
   * Draws only the instances in the view of the camera passed to {@link update} (tested with the
   * source geometry's bounding sphere scaled by the instance). Off by default: shadow passes do
   * not call `update`, so instances outside the view would also stop casting shadows into it.
   *
   * Culling is lazy: the drawn set includes the instances within {@link cullingMargin} of the
   * view, and is recomputed only when an instance that is not drawn comes into view or a drawn
   * one gets twice the margin away from it, so the instance buffers are not rewritten on every
   * frame of a camera rotation. An instance outside
   * the view switches levels without a cross-fade, and a fade ends when its instance is culled.
   */
  frustumCulling = false;
  /**
   * Margin of {@link frustumCulling}, as a fraction of each instance's distance from the camera
   * (roughly an angle in radians). Larger values redraw less often but draw more instances.
   */
  cullingMargin = 0.2;

  private selected = new Uint8Array(0);
  /** Level fading out per instance, or -1. */
  private previous = new Int16Array(0);
  /** Opacity of the selected level per instance (1 when not fading). */
  private progress = new Float32Array(0);
  private positions = new Float32Array(0);
  private scales = new Float32Array(0);
  private matrixVersion = -1;
  private colorVersion = -1;
  private lastCount = -1;
  private lastTime: number | null = null;
  private fadingInstances = 0;
  private needsRebuild = true;
  /** 1 for instances not drawn by {@link frustumCulling}. */
  private culled = new Uint8Array(0);
  private culledInstances = 0;
  /** Bounding sphere center (local) and radius per instance. */
  private centers = new Float32Array(0);
  private radii = new Float32Array(0);
  /**
   * The margin {@link culled} was computed with: `null` while {@link frustumCulling} is off,
   * `NaN` when it must be computed again for every instance.
   */
  private culledWith: number | null = null;
  /** Local-to-clip matrix of the last culling check (skipped while it is unchanged). */
  private readonly cullingView = new Matrix4();
  /** What the last selection depended on (see `sameSelection`). */
  private selectionKey: number[] = [];
  /** The fov the thresholds were made for (see `orthographicDistance`). */
  private thresholdFov = DEFAULT_FOV;
  private nextSelectionKey: number[] = [];
  private slots: LevelSlots | null = null;
  /** Camera position (local) of the last update. */
  private readonly lastCamera = new Vector3(NaN, NaN, NaN);
  /** Camera movement per moving frame (local units, smoothed). */
  private speed = 0;
  /** Camera position (local) when every instance was last selected. */
  private reference: Vector3 | null = null;
  /** How far (local units) the camera may move from `reference` before selecting all again. */
  private nearRange = 0;
  /** The instances that may switch before then (the first `nearCount`). */
  private near = new Int32Array(0);
  private nearCount = 0;
  /** Per instance, how far (local units) the camera could move without changing its level. */
  private slack = new Float32Array(0);

  /**
   * @param source The instanced mesh (its geometry is level 0). Not modified, except that it
   *   is kept as {@link source}.
   * @param levels Further levels, from most to least detailed, with their geometric error.
   * @param hysteresis Hysteresis of every level (as in `THREE.LOD`). Default 0.1.
   */
  constructor(
    source: InstancedMesh = new InstancedMesh(new BufferGeometry(), undefined, 0),
    levels: readonly { geometry: BufferGeometry; error: number }[] = [],
    hysteresis = DEFAULT_HYSTERESIS,
  ) {
    super();
    this.source = source;
    this.name = source.name;
    if (source.geometry.getAttribute('position')) {
      this.addInstancedLevel(source.geometry, 0, hysteresis);
      for (const level of levels) this.addInstancedLevel(level.geometry, level.error, hysteresis);
    }
  }

  /** Number of instances (`source.count`). */
  get instanceCount(): number {
    return this.source.count;
  }

  /** Whether a level switch of some instance is being cross-faded. */
  get isFading(): boolean {
    return this.fadingInstances > 0;
  }

  /** Number of instances that are being cross-faded. */
  get fadingCount(): number {
    return this.fadingInstances;
  }

  /** Number of instances not drawn because of {@link frustumCulling}. */
  get culledCount(): number {
    return this.culledInstances;
  }

  /** The selected level of instance `index`. */
  getLevelAt(index: number): number {
    return this.selected[index] ?? 0;
  }

  getMatrixAt(index: number, matrix: Matrix4): Matrix4 {
    this.source.getMatrixAt(index, matrix);
    return matrix;
  }

  setMatrixAt(index: number, matrix: Matrix4): this {
    this.source.setMatrixAt(index, matrix);
    this.source.instanceMatrix.needsUpdate = true;
    return this;
  }

  getColorAt(index: number, color: Parameters<InstancedMesh['getColorAt']>[1]): void {
    this.source.getColorAt(index, color);
  }

  setColorAt(index: number, color: Parameters<InstancedMesh['setColorAt']>[1]): this {
    this.source.setColorAt(index, color);
    if (this.source.instanceColor) this.source.instanceColor.needsUpdate = true;
    return this;
  }

  /**
   * Adds a level (its `InstancedMesh` is created here). Levels must be added from most to
   * least detailed (non-decreasing error); the first one is the source geometry. The switch
   * distance assumes a 50° fov, a 1080 px high viewport and a 2 px error until
   * {@link updateThresholds} is called.
   */
  addInstancedLevel(
    geometry: BufferGeometry,
    error: number,
    hysteresis = DEFAULT_HYSTERESIS,
  ): this {
    const source = this.source;
    // A geometry of its own (sharing all buffers) to hold the per-instance fade attribute.
    const shared = shareGeometry(geometry);
    const name = this.levels.length === 0 ? source.name : `${source.name}_lod${this.levels.length}`;
    const capacity = Math.min(source.instanceMatrix.count, MIN_LEVEL_CAPACITY);
    const mesh = this.createLevelMesh(shared, source.material, capacity, name);
    this.add(mesh);

    this.levels.push({
      object: mesh,
      distance: defaultDistance(error),
      hysteresis,
      material: source.material,
    });
    this.levelErrors.push(error);
    this.needsRebuild = true;
    return this;
  }

  /** Recomputes `levels[i].distance` from the level errors and screen-space error params. */
  updateThresholds(params: ScreenSpaceErrorParams): void {
    updateLevelDistances(this, params);
    this.thresholdFov = params.fov;
  }

  /**
   * Selects the level of every instance and advances the cross-fades.
   * @param time Current time in seconds; defaults to `fadeClock.now()`.
   */
  update(camera: Camera & { zoom?: number }, time: number = fadeClock.now()): void {
    // WebGPURenderer calls this again with the shadow camera; keep the selection for the view.
    if (inShadowPass(this)) return;
    const levels = this.levels;
    if (levels.length === 0) return;
    this.refreshInstances();
    const n = this.source.count;

    const dt = this.lastTime === null ? Infinity : Math.max(0, time - this.lastTime);
    this.lastTime = time;
    const step = this.fadeDuration > 0 ? dt / this.fadeDuration : Infinity;

    _inverse.copy(this.matrixWorld).invert();
    _camera.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(_inverse);
    const cx = _camera.x;
    const cy = _camera.y;
    const cz = _camera.z;
    // Distances in world units (thresholds include the world scale, see updateThresholds).
    const distanceScale = this.matrixWorld.getMaxScaleOnAxis() / (camera.zoom ?? 1);
    // Orthographic: the same distance for every instance, whatever the camera position.
    const ortho = orthographicDistance(camera, this.thresholdFov);

    const rebuildAll = this.updateCulling(camera, cx, cy, cz) || this.needsRebuild;
    const moved = this.moveCamera(cx, cy, cz);
    // Instances outside `near` cannot switch until the camera is `nearRange` away from where it
    // was when they were all selected (see planNear).
    const all =
      !this.sameSelection(distanceScale, ortho ?? -1) ||
      this.needsRebuild ||
      this.reference === null ||
      outOfRange(this.reference.distanceTo(_camera), this.nearRange);
    // Nothing that the levels depend on changed and nothing is fading: skip the selection.
    if (!all && !moved && !rebuildAll && this.fadingInstances === 0) {
      for (const level of levels) setLevelMaterials(level, this.source, false);
      return;
    }

    const { selected, previous, progress, positions, scales, culled, slack } = this;
    const list = all ? null : this.near;
    const m = all ? n : this.nearCount;
    const fadingLevel = levels.map(() => false);
    // An instance of scale 1 keeps level k while lower[k] <= distance < upper[k].
    const { lower, upper } = keepRanges(levels);
    let fading = 0;
    for (let k = 0; k < m; k++) {
      const i = list ? (list[k] as number) : k;
      const dx = (positions[i * 3] as number) - cx;
      const dy = (positions[i * 3 + 1] as number) - cy;
      const dz = (positions[i * 3 + 2] as number) - cz;
      const distance = ortho ?? Math.sqrt(dx * dx + dy * dy + dz * dz) * distanceScale;
      const scale = scales[i] as number;
      const current = selected[i] as number;

      // Same selection as AutoLod (THREE.LOD), inlined: a shared function made this loop about
      // 30% slower (1,000,000 instances: 32 -> 42 ms per update).
      let l = 1;
      for (; l < levels.length; l++) {
        const level = levels[l] as InstancedLodLevel;
        let levelDistance = level.distance * scale;
        if (l === current) levelDistance -= levelDistance * level.hysteresis;
        if (distance < levelDistance) break;
      }
      const next = l - 1;
      // Instances that are not drawn switch without a fade (and need no rebuild).
      const hidden = culled[i] === 1;
      const wasFading = (previous[i] as number) >= 0;

      if (next !== current) {
        selected[i] = next;
        if (step === Infinity || hidden) {
          previous[i] = -1;
          progress[i] = 1;
        } else if (previous[i] === next) {
          // Turning back: the level fading out fades in again from where it is.
          previous[i] = current;
          progress[i] = 1 - (progress[i] as number);
        } else {
          previous[i] = current;
          progress[i] = 0;
        }
      }
      const out = previous[i] as number;
      if (out >= 0) {
        const p = hidden ? 1 : (progress[i] as number) + step;
        if (p >= 1) {
          progress[i] = 1;
          previous[i] = -1;
        } else {
          progress[i] = p;
          fading++;
          fadingLevel[next] = true;
          fadingLevel[out] = true;
        }
      }
      if (all) {
        // How far (local units) the camera may move before the selection can change.
        const room = Math.min(
          distance - (lower[next] as number) * scale,
          (upper[next] as number) * scale - distance,
        );
        // An orthographic camera can move anywhere without changing the selection.
        // Negative while fading: always near, also with a range of 0 (the camera never moved).
        slack[i] =
          (previous[i] as number) >= 0 ? -1 : ortho === null ? room / distanceScale : Infinity;
      }
      if (!rebuildAll && !hidden && (next !== current || wasFading)) this.showInstance(i);
    }
    this.fadingInstances = fading;
    if (all) this.planNear(n, cx, cy, cz);
    if (rebuildAll) this.rebuild();
    this.slots?.flush();
    levels.forEach((level, l) => {
      setLevelMaterials(level, this.source, fadingLevel[l] === true);
    });
  }

  /** The objects that may cross-fade (the level meshes), for `precompileFade`. */
  fadeObjects(): Object3D[] {
    return this.levels.map((l) => l.object);
  }

  /** Raycasts the source instances (with the level 0 geometry); `instanceId` refers to them. */
  override raycast(raycaster: Raycaster, intersects: Intersection[]): void {
    const source = this.source;
    source.matrixWorld.copy(this.matrixWorld);
    const start = intersects.length;
    source.raycast(raycaster, intersects);
    for (let i = start; i < intersects.length; i++) (intersects[i] as Intersection).object = this;
  }

  /** Releases the instance buffers of the level meshes (geometries are not disposed). */
  override dispose(): void {
    for (const level of this.levels) level.object.dispose();
    this.dispatchEvent({ type: 'dispose' } as never);
  }

  override copy(source: this, recursive = true): this {
    super.copy(source, false);
    (this as { source: InstancedMesh }).source = source.source.clone();
    this.levels.length = 0;
    this.levelErrors = [];
    this.fadeDuration = source.fadeDuration;
    this.autoUpdate = source.autoUpdate;
    this.frustumCulling = source.frustumCulling;
    this.cullingMargin = source.cullingMargin;
    this.thresholdFov = source.thresholdFov;
    for (const [i, level] of source.levels.entries()) {
      const geometry = i === 0 ? this.source.geometry : level.object.geometry;
      this.addInstancedLevel(geometry, source.levelErrors[i] ?? 0, level.hysteresis);
      (this.levels[i] as InstancedLodLevel).distance = level.distance;
      (this.levels[i] as InstancedLodLevel).material = level.material;
    }
    if (recursive) {
      const levelObjects = new Set<Object3D>(source.levels.map((l) => l.object));
      for (const child of source.children) {
        if (!levelObjects.has(child)) this.add(child.clone());
      }
    }
    return this;
  }

  /**
   * Remembers the camera position (local space).
   * @returns Whether it moved since the last update.
   */
  private moveCamera(cx: number, cy: number, cz: number): boolean {
    const last = this.lastCamera;
    const step = Math.hypot(cx - last.x, cy - last.y, cz - last.z);
    last.set(cx, cy, cz);
    if (!(step > 0)) return Number.isNaN(step);
    this.speed = this.speed === 0 ? step : this.speed * 0.75 + step * 0.25;
    return true;
  }

  /**
   * After selecting every instance: chooses how far the camera may move before the next full
   * selection (`nearRange`), and lists the instances that may switch before then (`near`). A
   * larger range checks more instances per frame, a smaller one selects all of them more often.
   */
  private planNear(n: number, cx: number, cy: number, cz: number): void {
    const { slack, speed } = this;
    let range = 0;
    if (speed > 0) {
      // Instances per bucket b: slack < speed (b = 0) or in [speed * 2^(b-1), speed * 2^b).
      // From a sample: the range does not need to be exact.
      const histogram = new Float64Array(32);
      const stride = Math.max(1, Math.floor(n / 8192));
      for (let i = 0; i < n; i += stride) {
        const s = (slack[i] as number) / speed;
        const b = s < 1 ? 0 : Math.min(31, Math.floor(Math.log2(s)) + 1);
        histogram[b] = (histogram[b] as number) + stride;
      }
      // Cost per frame of range speed * 2^b: the near instances, plus all of them every 2^b frames.
      let near = 0;
      let best = Infinity;
      for (let b = 0; b < 31; b++) {
        near += histogram[b] as number;
        const cost = near + n / 2 ** b;
        if (cost < best) {
          best = cost;
          range = speed * 2 ** b;
        }
      }
    }
    let count = 0;
    const list = this.near;
    for (let i = 0; i < n; i++) if ((slack[i] as number) < range) list[count++] = i;
    this.nearCount = count;
    this.nearRange = range;
    (this.reference ??= new Vector3()).set(cx, cy, cz);
  }

  /** Writes instance `i`'s levels and fade into the level slots. */
  private showInstance(i: number): void {
    const slots = this.slots as LevelSlots;
    const out = this.previous[i] as number;
    const p = out >= 0 ? (this.progress[i] as number) : 1;
    slots.set(i, SELECTED, this.selected[i] as number, p);
    if (out >= 0) slots.set(i, FADING_OUT, out, 1 - p);
    else slots.remove(i, FADING_OUT);
  }

  /**
   * Whether the level selection would see the same inputs as last time apart from the camera
   * position (distance scale, instance count, level thresholds); remembers them if not.
   */
  private sameSelection(distanceScale: number, orthographic: number): boolean {
    const key = this.nextSelectionKey;
    key.length = 0;
    key.push(distanceScale, orthographic, this.source.count);
    for (const level of this.levels) key.push(level.distance, level.hysteresis);
    const last = this.selectionKey;
    if (key.length === last.length && key.every((v, i) => v === last[i])) return true;
    this.nextSelectionKey = last;
    this.selectionKey = key;
    return false;
  }

  /**
   * Updates which instances are culled (see {@link frustumCulling}).
   * @param cx Camera position in local space.
   * @returns Whether the culled set changed.
   */
  private updateCulling(camera: Camera, cx: number, cy: number, cz: number): boolean {
    const culled = this.culled;
    const n = this.source.count;
    if (!this.frustumCulling) {
      if (this.culledWith === null) return false;
      this.culledWith = null;
      culled.fill(0);
      this.culledInstances = 0;
      return true;
    }
    const margin = this.cullingMargin;
    // Turned on, margin changed or instances moved: check every instance.
    const all = this.culledWith !== margin;

    _matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _matrix.multiply(this.matrixWorld);
    if (!all && _matrix.equals(this.cullingView)) return false;
    this.cullingView.copy(_matrix);
    _frustum.setFromProjectionMatrix(_matrix, camera.coordinateSystem, camera.reversedDepth);
    // The planes are normalized in local space: distances are in local units.
    _frustum.planes.forEach((plane, p) => {
      _planes[p * 4] = plane.normal.x;
      _planes[p * 4 + 1] = plane.normal.y;
      _planes[p * 4 + 2] = plane.normal.z;
      _planes[p * 4 + 3] = plane.constant;
    });
    const { centers, radii } = this;

    const distanceTo = (i: number): number => {
      const dx = (centers[i * 3] as number) - cx;
      const dy = (centers[i * 3 + 1] as number) - cy;
      const dz = (centers[i * 3 + 2] as number) - cz;
      return Math.sqrt(dx * dx + dy * dy + dz * dz);
    };

    // Lazy: recompute only when an instance that is not drawn comes into view, or a drawn one
    // is twice the margin away from it.
    let recompute = all;
    for (let i = 0; i < n && !recompute; i++) {
      const radius = radii[i] as number;
      if (culled[i] === 1) recompute = inFrustum(centers, i, radius);
      else recompute = !inFrustum(centers, i, radius + 2 * margin * distanceTo(i));
    }
    if (!recompute) return false;
    this.culledWith = margin;

    let changed = false;
    let count = 0;
    for (let i = 0; i < n; i++) {
      const out = inFrustum(centers, i, (radii[i] as number) + margin * distanceTo(i)) ? 0 : 1;
      if (out !== culled[i]) {
        culled[i] = out;
        changed = true;
      }
      count += out;
    }
    this.culledInstances = count;
    return changed;
  }

  /** Re-reads instance positions / scales when the source's instances changed. */
  private refreshInstances(): void {
    const source = this.source;
    const matrices = source.instanceMatrix;
    const capacity = matrices.count;
    if (this.selected.length !== capacity) {
      this.selected = new Uint8Array(capacity);
      this.previous = new Int16Array(capacity).fill(-1);
      this.progress = new Float32Array(capacity).fill(1);
      this.positions = new Float32Array(capacity * 3);
      this.scales = new Float32Array(capacity);
      this.culled = new Uint8Array(capacity);
      this.culledInstances = 0;
      this.centers = new Float32Array(capacity * 3);
      this.radii = new Float32Array(capacity);
      this.slack = new Float32Array(capacity);
      this.near = new Int32Array(capacity);
      this.nearCount = 0;
      this.matrixVersion = -1;
    }
    const colorVersion = source.instanceColor?.version ?? -1;
    if (colorVersion !== this.colorVersion || source.count !== this.lastCount) {
      this.colorVersion = colorVersion;
      this.needsRebuild = true;
    }
    if (matrices.version === this.matrixVersion && source.count === this.lastCount) return;
    this.matrixVersion = matrices.version;
    this.lastCount = source.count;
    this.needsRebuild = true;
    if (this.culledWith !== null) this.culledWith = NaN;

    // The renderer culls each level with one sphere around all instances (the level-0 geometry
    // bounds them all); computing it also computes the geometry's sphere.
    source.computeBoundingSphere();
    source.computeBoundingBox();
    const sphere = source.geometry.boundingSphere;
    const radius = sphere?.radius ?? 0;
    for (let i = 0; i < capacity; i++) {
      _matrix.fromArray(matrices.array, i * 16);
      this.positions[i * 3] = _matrix.elements[12];
      this.positions[i * 3 + 1] = _matrix.elements[13];
      this.positions[i * 3 + 2] = _matrix.elements[14];
      _scale.setFromMatrixScale(_matrix);
      const scale = Math.max(_scale.x, _scale.y, _scale.z);
      this.scales[i] = scale;
      if (sphere) _center.copy(sphere.center).applyMatrix4(_matrix);
      else _center.set(0, 0, 0).applyMatrix4(_matrix);
      this.centers[i * 3] = _center.x;
      this.centers[i * 3 + 1] = _center.y;
      this.centers[i * 3 + 2] = _center.z;
      this.radii[i] = radius * scale;
    }
    for (const level of this.levels) {
      level.object.boundingSphere = source.boundingSphere;
      level.object.boundingBox = source.boundingBox;
    }
  }

  /** Writes every drawn instance into the level slots again. */
  private rebuild(): void {
    this.needsRebuild = false;
    const source = this.source;
    const meshes = this.levels.map((l) => l.object);
    if (!this.slots?.matches(meshes, source.instanceMatrix.count)) {
      this.slots = new LevelSlots(source, meshes, (level, capacity) =>
        this.resizeLevel(level, capacity),
      );
    }
    // Instances each level will hold, to size its buffers once.
    const needed = meshes.map(() => 0);
    for (let i = 0; i < source.count; i++) {
      if (this.culled[i] === 1) continue;
      const level = this.selected[i] as number;
      needed[level] = (needed[level] as number) + 1;
      const out = this.previous[i] as number;
      if (out >= 0) needed[out] = (needed[out] as number) + 1;
    }
    this.slots.clear(needed);
    for (let i = 0; i < source.count; i++) {
      if (this.culled[i] !== 1) this.showInstance(i);
    }
  }

  /**
   * An `InstancedMesh` drawing a level with buffers for `capacity` instances (none shown yet);
   * `geometry` (of its own) gets a fade attribute of that size.
   */
  private createLevelMesh(
    geometry: BufferGeometry,
    material: Material | Material[],
    capacity: number,
    name: string,
  ): InstancedMesh {
    const source = this.source;
    const fade = new InstancedBufferAttribute(new Float32Array(capacity * 2), 2);
    fade.setUsage(DynamicDrawUsage);
    geometry.setAttribute(INSTANCED_FADE_ATTRIBUTE, fade);
    const mesh = new InstancedMesh(geometry, material, capacity);
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    if (source.instanceColor) {
      mesh.instanceColor = new InstancedBufferAttribute(
        new Float32Array(capacity * source.instanceColor.itemSize),
        source.instanceColor.itemSize,
      );
      mesh.instanceColor.setUsage(DynamicDrawUsage);
    }
    mesh.count = 0;
    mesh.visible = false;
    mesh.name = name;
    mesh.boundingSphere = source.boundingSphere;
    mesh.boundingBox = source.boundingBox;
    copyDrawState(source, mesh);
    // Raycasting goes through the source (instance ids of the source).
    mesh.raycast = () => undefined;
    return mesh;
  }

  /**
   * Replaces level `level`'s mesh with one (same geometry and material) holding `capacity`
   * instances, at the same place among the children, and releases the old one's buffers.
   */
  private resizeLevel(level: number, capacity: number): InstancedMesh {
    const entry = this.levels[level] as InstancedLodLevel;
    const old = entry.object;
    const mesh = this.createLevelMesh(old.geometry, old.material, capacity, old.name);
    const index = this.children.indexOf(old);
    this.remove(old);
    this.add(mesh);
    if (index >= 0) {
      this.children.pop();
      this.children.splice(index, 0, mesh);
    }
    entry.object = mesh;
    old.dispose();
    return mesh;
  }
}

/**
 * For each level k: the distances (instance of scale 1) between which an instance that shows k
 * keeps it, with the selection rule of `update` (the loop stops at the first threshold above).
 */
function keepRanges(levels: readonly InstancedLodLevel[]): { lower: number[]; upper: number[] } {
  const lower: number[] = [];
  const upper: number[] = [];
  let below = -Infinity;
  levels.forEach((level, k) => {
    // Thresholds of the levels up to k: hysteresis applies to the current level's own.
    lower.push(k === 0 ? -Infinity : Math.max(below, level.distance * (1 - level.hysteresis)));
    if (k > 0) below = Math.max(below, level.distance);
    upper.push(levels[k + 1]?.distance ?? Infinity);
  });
  return { lower, upper };
}

/** Whether the camera moved `distance` from where all instances were selected, as far as `range`. */
function outOfRange(distance: number, range: number): boolean {
  return distance > 0 && distance >= range;
}

/** Whether the sphere of instance `i` (center in `centers`) intersects the frustum `_planes`. */
function inFrustum(centers: Float32Array, i: number, radius: number): boolean {
  const x = centers[i * 3] as number;
  const y = centers[i * 3 + 1] as number;
  const z = centers[i * 3 + 2] as number;
  for (let p = 0; p < 24; p += 4) {
    const d =
      (_planes[p] as number) * x +
      (_planes[p + 1] as number) * y +
      (_planes[p + 2] as number) * z +
      (_planes[p + 3] as number);
    if (d < -radius) return false;
  }
  return true;
}

/** Shows the level's materials, or their instanced fade clones while instances fade. */
function setLevelMaterials(level: InstancedLodLevel, source: InstancedMesh, fading: boolean): void {
  const base = {
    material: level.material,
    depth: source.customDepthMaterial,
    distance: source.customDistanceMaterial,
  };
  setMaterials(level.object, fading ? fadeClonesOf(base, 'instanced') : base);
}

/** Type guard for {@link InstancedLod}. */
export function isInstancedLod(object: Object3D): object is InstancedLod {
  return (object as Partial<InstancedLod>).isInstancedLod === true;
}
