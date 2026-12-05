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
import { fadeMaterialCache, INSTANCED_FADE_ATTRIBUTE } from '../render/crossFade.js';
import { fadeClock } from '../render/FadeController.js';
import {
  DEFAULT_HYSTERESIS,
  defaultDistance,
  distanceFactor,
  type ScreenSpaceErrorParams,
} from './AutoLod.js';
import { inShadowPass } from './shadowPass.js';

/** One level of an {@link InstancedLod}. */
export interface InstancedLodLevel {
  /** The `InstancedMesh` drawing the instances that currently show this level. */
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
  private cullingActive = false;
  private cullingMarginUsed = -1;
  /** Local-to-clip matrix of the last culling check (skipped while it is unchanged). */
  private readonly cullingView = new Matrix4().makeScale(0, 0, 0);
  private needsCulling = true;
  /** What the last selection depended on (see `sameSelection`). */
  private selectionKey: number[] = [];
  private nextSelectionKey: number[] = [];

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
    const capacity = source.instanceMatrix.count;
    // A geometry of its own (sharing all buffers) to hold the per-instance fade attribute.
    const shared = shareGeometry(geometry);
    const fade = new InstancedBufferAttribute(new Float32Array(capacity * 2), 2);
    fade.setUsage(DynamicDrawUsage);
    shared.setAttribute(INSTANCED_FADE_ATTRIBUTE, fade);

    const mesh = new InstancedMesh(shared, source.material, capacity);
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
    mesh.name = this.levels.length === 0 ? source.name : `${source.name}_lod${this.levels.length}`;
    mesh.castShadow = source.castShadow;
    mesh.receiveShadow = source.receiveShadow;
    mesh.renderOrder = source.renderOrder;
    mesh.frustumCulled = source.frustumCulled;
    mesh.layers.mask = source.layers.mask;
    mesh.customDepthMaterial = source.customDepthMaterial;
    mesh.customDistanceMaterial = source.customDistanceMaterial;
    // Raycasting goes through the source (instance ids of the source).
    mesh.raycast = () => undefined;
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
    const worldScale = this.matrixWorld.getMaxScaleOnAxis();
    const k = distanceFactor(params);
    this.levels.forEach((level, i) => {
      level.distance = (this.levelErrors[i] ?? 0) * worldScale * k;
    });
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

    let changed = this.updateCulling(camera, cx, cy, cz) || this.needsRebuild;
    // Nothing that the levels depend on changed and nothing is fading: skip the loop over all
    // instances (about 10 ms per frame for 1,000,000 instances).
    const same = this.sameSelection(cx, cy, cz, distanceScale);
    if (same && !changed && this.fadingInstances === 0) {
      for (const level of levels) setLevelMaterials(level, this.source, false);
      return;
    }

    const { selected, previous, progress, positions, scales, culled } = this;
    let fading = 0;
    for (let i = 0; i < n; i++) {
      const dx = (positions[i * 3] as number) - cx;
      const dy = (positions[i * 3 + 1] as number) - cy;
      const dz = (positions[i * 3 + 2] as number) - cz;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz) * distanceScale;
      const scale = scales[i] as number;
      const current = selected[i] as number;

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

      if (next !== current) {
        if (!hidden) changed = true;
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
      if ((previous[i] as number) >= 0) {
        changed = true;
        const p = hidden ? 1 : (progress[i] as number) + step;
        if (p >= 1) {
          progress[i] = 1;
          previous[i] = -1;
        } else {
          progress[i] = p;
          fading++;
        }
      }
    }
    this.fadingInstances = fading;
    if (changed) {
      this.rebuild();
    } else {
      // Settled: keep up with material changes of the levels.
      for (const level of levels) setLevelMaterials(level, this.source, false);
    }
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
   * Whether the level selection would see the same inputs as last time (camera position in
   * local space, distance scale, instance count, level thresholds); remembers them if not.
   */
  private sameSelection(cx: number, cy: number, cz: number, distanceScale: number): boolean {
    const key = this.nextSelectionKey;
    key.length = 0;
    key.push(cx, cy, cz, distanceScale, this.source.count);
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
      if (!this.cullingActive) return false;
      this.cullingActive = false;
      culled.fill(0);
      this.culledInstances = 0;
      return true;
    }
    const margin = this.cullingMargin;
    if (!this.cullingActive || margin !== this.cullingMarginUsed) {
      this.cullingActive = true;
      this.cullingMarginUsed = margin;
      this.needsCulling = true;
    }

    _matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _matrix.multiply(this.matrixWorld);
    if (!this.needsCulling && _matrix.equals(this.cullingView)) return false;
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
    let recompute = this.needsCulling;
    for (let i = 0; i < n && !recompute; i++) {
      const radius = radii[i] as number;
      if (culled[i] === 1) recompute = inFrustum(centers, i, radius);
      else recompute = !inFrustum(centers, i, radius + 2 * margin * distanceTo(i));
    }
    if (!recompute) return false;
    this.needsCulling = false;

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
    this.needsCulling = true;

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

  /** Writes each level's instances (matrix, color, fade) and swaps fade materials. */
  private rebuild(): void {
    this.needsRebuild = false;
    const source = this.source;
    const levels = this.levels;
    const counts = new Array<number>(levels.length).fill(0);
    const fadingLevel = new Array<boolean>(levels.length).fill(false);
    const srcMatrices = source.instanceMatrix.array;
    const srcColors = source.instanceColor;
    const meshes = levels.map((l) => l.object);
    const fades = meshes.map(
      (m) => (m.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE) as InstancedBufferAttribute).array,
    );

    const push = (l: number, i: number, opacity: number, mode: number): void => {
      const mesh = meshes[l] as InstancedMesh;
      const j = counts[l] as number;
      counts[l] = j + 1;
      const dst = mesh.instanceMatrix.array;
      for (let c = 0; c < 16; c++) dst[j * 16 + c] = srcMatrices[i * 16 + c] as number;
      if (srcColors && mesh.instanceColor) {
        const size = srcColors.itemSize;
        const src = srcColors.array;
        const out = mesh.instanceColor.array;
        for (let c = 0; c < size; c++) out[j * size + c] = src[i * size + c] as number;
      }
      const fade = fades[l] as Float32Array;
      fade[j * 2] = opacity;
      fade[j * 2 + 1] = mode;
      if (opacity < 1) fadingLevel[l] = true;
    };

    for (let i = 0; i < source.count; i++) {
      if (this.culled[i] === 1) continue;
      const previous = this.previous[i] as number;
      const p = previous >= 0 ? (this.progress[i] as number) : 1;
      push(this.selected[i] as number, i, p, 1);
      if (previous >= 0) push(previous, i, 1 - p, 0);
    }

    meshes.forEach((mesh, l) => {
      const count = counts[l] as number;
      mesh.count = count;
      mesh.visible = count > 0;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE).needsUpdate = true;
      setLevelMaterials(levels[l] as InstancedLodLevel, source, fadingLevel[l] === true);
    });
  }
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
  const mesh = level.object;
  const base = level.material;
  if (!fading) {
    mesh.material = base;
    mesh.customDepthMaterial = source.customDepthMaterial;
    mesh.customDistanceMaterial = source.customDistanceMaterial;
    return;
  }
  const cache = fadeMaterialCache;
  mesh.material = Array.isArray(base) ? base.map((m) => cache.instanced(m)) : cache.instanced(base);
  const first = Array.isArray(base) ? base[0] : base;
  const shadow = (
    kind: 'depth' | 'distance',
    custom: Material | undefined,
  ): Material | undefined =>
    custom ? cache.instanced(custom) : first ? cache.instancedShadow(kind, first) : undefined;
  mesh.customDepthMaterial = shadow('depth', source.customDepthMaterial);
  mesh.customDistanceMaterial = shadow('distance', source.customDistanceMaterial);
}

/** A new geometry sharing the attributes, index and groups (and their GPU buffers). */
function shareGeometry(geometry: BufferGeometry): BufferGeometry {
  const shared = new BufferGeometry();
  shared.name = geometry.name;
  shared.setIndex(geometry.getIndex());
  for (const [name, attribute] of Object.entries(geometry.attributes)) {
    shared.setAttribute(name, attribute);
  }
  for (const group of geometry.groups) {
    shared.addGroup(group.start, group.count, group.materialIndex);
  }
  shared.setDrawRange(geometry.drawRange.start, geometry.drawRange.count);
  if (geometry.boundingBox) shared.boundingBox = geometry.boundingBox.clone();
  if (geometry.boundingSphere) shared.boundingSphere = geometry.boundingSphere.clone();
  return shared;
}

/** Type guard for {@link InstancedLod}. */
export function isInstancedLod(object: Object3D): object is InstancedLod {
  return (object as Partial<InstancedLod>).isInstancedLod === true;
}
