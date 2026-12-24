import { Color, Mesh } from 'three';
import type { BatchedMesh, BufferGeometry, InstancedMesh, Object3D } from 'three';
import { clone as cloneHierarchy } from 'three/addons/utils/SkeletonUtils.js';
import type { RawLevel } from '../simplify/simplifyCore.js';
import {
  createLevels,
  isSimplifiable,
  simplifyOnThisThread,
  toRawGeometry,
  type SimplifiedLevel,
  type SimplifyOptions,
} from '../simplify/simplifyGeometry.js';
import { countGeometryTriangles } from '../utils/countTriangles.js';
import { copyDrawState, copyShadowMaterials } from '../utils/drawState.js';
import { SimplifyWorkerPool } from '../worker/SimplifyWorkerPool.js';
import { AutoLod } from './AutoLod.js';
import { DEFAULT_HYSTERESIS } from './screenSpaceError.js';
import type { BatchedLod } from './BatchedLod.js';
import { createBatchedLod, extractBatchedGeometries } from './BatchedLod.js';
import { createLevelMesh, shareDeformation } from './deformedLevels.js';
import { InstancedLod } from './InstancedLod.js';
import { emptySkipCounts, meshSkipReason, type SkipReason } from '../utils/skipReason.js';
import { yieldToEventLoop } from '../utils/slicer.js';
import { cloneSharingUncopyableUserData } from '../utils/userData.js';
import { failFast } from '../utils/failFast.js';

/** Options of {@link buildLod} and {@link buildLodAsync}. */
export interface BuildLodOptions extends Omit<SimplifyOptions, 'lockPositions'> {
  /**
   * Target triangle ratios (relative to the original) for each generated level,
   * from most to least detailed.
   * @default [0.5, 0.25, 0.1, 0.03]
   */
  ratios?: readonly number[];
  /**
   * Meshes with fewer triangles than this are left untouched.
   * @default 256
   */
  minTriangles?: number;
  /**
   * A level is discarded unless its triangle count is at most this fraction of the
   * previous kept level (guards against levels that barely simplify).
   * @default 0.8
   */
  minReduction?: number;
  /**
   * Hysteresis passed to each `THREE.LOD` level, reduces flickering at switch distances.
   * @default 0.1
   */
  hysteresis?: number;
  /**
   * Modify `root` in place instead of working on a clone.
   * @default false
   */
  inPlace?: boolean;
  /**
   * Convert `InstancedMesh` to {@link InstancedLod} and `BatchedMesh` to {@link BatchedLod}
   * (levels chosen per instance). When false they are skipped (`instanced` / `batched`).
   * @default true
   */
  convertInstances?: boolean;
  /**
   * Convert skinned meshes and meshes with morph targets too (their levels share the skeleton
   * and the morph influences). When false they are skipped (`skinned` / `morph`).
   * @default true
   */
  convertDeformed?: boolean;
}

export interface BuildLodAsyncOptions extends BuildLodOptions {
  /**
   * Worker pool to run simplification in. When omitted, a temporary pool is created
   * and disposed after the build. Pass a shared pool to avoid worker start-up per build.
   */
  pool?: SimplifyWorkerPool;
  /** Called after each distinct geometry has been simplified. */
  onProgress?: (done: number, total: number) => void;
  /**
   * Aborts the build: pending simplifications are cancelled (their workers terminated)
   * and the promise rejects with `signal.reason`. The input is left untouched.
   */
  signal?: AbortSignal;
}

export interface BuildLodStats {
  /** Number of `Mesh` objects found (including `InstancedMesh` / `BatchedMesh`). */
  meshes: number;
  /** Number of meshes converted to {@link AutoLod}, {@link InstancedLod} or {@link BatchedLod}. */
  lodMeshes: number;
  /** Number of skipped meshes per reason (`invisible` is always 0: hidden meshes get LoD too). */
  skipped: Record<SkipReason, number>;
  /** Number of distinct geometries that were simplified. */
  simplifiedGeometries: number;
  /** Triangle count of all meshes before LoD (instanced / batched: all instances). */
  originalTriangles: number;
  /**
   * The whole scene when every LoD shows level `i` (`levels[0]` = the originals).
   * `triangles`: meshes with fewer levels contribute their coarsest level, skipped meshes their
   * original; instanced and batched meshes count every instance.
   */
  levels: { triangles: number }[];
  /** Wall-clock time of the build, in milliseconds. */
  buildTimeMs: number;
}

export interface BuildLodResult {
  /** The root containing {@link AutoLod} objects (a clone unless `inPlace`). */
  root: Object3D;
  /** All created LoD objects (from `Mesh`). */
  lods: AutoLod[];
  /** LoD objects created from `InstancedMesh`. */
  instancedLods: InstancedLod[];
  /** LoD objects created from `BatchedMesh`. */
  batchedLods: BatchedLod[];
  stats: BuildLodStats;
}

const DEFAULT_RATIOS = [0.5, 0.25, 0.1, 0.03] as const;

type MeshEntry =
  | { kind: 'mesh' | 'instanced'; mesh: Mesh; triangles: number; reason: SkipReason | null }
  | {
      kind: 'batched';
      mesh: BatchedMesh;
      triangles: number;
      reason: SkipReason | null;
      /** Extracted geometries by geometry id, whether each is simplified, instance counts. */
      geometries: { geometry: BufferGeometry; triangles: number; eligible: boolean }[];
      instances: number[];
    };

/** @internal */
export interface BuildPlan {
  startTime: number;
  target: Object3D;
  entries: MeshEntry[];
  /** Distinct eligible geometries and their triangle count. */
  geometries: Map<BufferGeometry, number>;
  ratios: number[];
  minReduction: number;
  hysteresis: number;
  minTriangles: number;
  convertInstances: boolean;
  convertDeformed: boolean;
}

/**
 * What `exportLod` needs to know about a build: the eligible geometries in plan order and
 * their kept levels (empty when simplification did not reduce enough).
 * @internal
 */
export interface LodRecord {
  ratios: number[];
  minTriangles: number;
  hysteresis: number;
  convertInstances: boolean;
  convertDeformed: boolean;
  geometries: { geometry: BufferGeometry; triangles: number; levels: SimplifiedLevel[] }[];
}

/**
 * The {@link LodRecord} of each build, keyed by its `root` (not the result object, so that a
 * copied or spread result can still be exported). A later build in place replaces it.
 * @internal
 */
export const lodRecords = new WeakMap<Object3D, LodRecord>();

/**
 * Replaces every eligible `Mesh` under `root` with an {@link AutoLod} holding the
 * original mesh as level 0 and simplified meshes as further levels.
 *
 * Runs synchronously on the calling thread; prefer {@link buildLodAsync} in the browser.
 * `initSimplifier()` must have resolved before calling this.
 * Call `updateLodThresholds()` afterwards (and on resize / fov change) to set switch distances.
 */
export function buildLod(root: Object3D, options: BuildLodOptions = {}): BuildLodResult {
  const plan = createPlan(root, options);
  const levels = new Map<BufferGeometry, SimplifiedLevel[]>();
  for (const [geometry, triangles] of plan.geometries) {
    const { prepared, levels: raws } = simplifyOnThisThread(geometry, plan.ratios, options);
    const kept = selectLevels(raws, triangles, plan.minReduction);
    levels.set(geometry, createLevels(geometry, prepared, kept));
  }
  return applyPlan(plan, levels);
}

/**
 * Same as {@link buildLod}, but runs preparation (attribute decoding, welding) and
 * simplification in Web Workers so that the main thread keeps rendering.
 * Geometries are processed in parallel. The main thread only hands over the attribute
 * arrays (copying views into larger buffers) and wraps the returned indices.
 */
export async function buildLodAsync(
  root: Object3D,
  options: BuildLodAsyncOptions = {},
): Promise<BuildLodResult> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const plan = createPlan(root, options);
  const pool = options.pool ?? new SimplifyWorkerPool();
  const total = plan.geometries.size;
  let done = 0;
  options.onProgress?.(0, total);
  // A failed geometry cancels the others.
  const jobs = failFast(signal);

  try {
    const results: Promise<[BufferGeometry, SimplifiedLevel[]]>[] = [];
    // Largest first: they take longest and benefit most from level parallelism.
    const ordered = [...plan.geometries].sort((a, b) => b[1] - a[1]);
    for (const [geometry, triangles] of ordered) {
      // Posting copies the attribute arrays; yield between geometries to keep frames flowing.
      await yieldToEventLoop();
      jobs.signal.throwIfAborted();
      const { raw, transfer } = toRawGeometry(geometry, { forTransfer: true });
      const job = pool
        .prepareAndSimplify(raw, plan.ratios, options, transfer, jobs.signal)
        .then((result): [BufferGeometry, SimplifiedLevel[]] => {
          const kept = selectLevels(result.levels, triangles, plan.minReduction);
          options.onProgress?.(++done, total);
          return [geometry, createLevels(geometry, result, kept)];
        });
      // Also keeps jobs that reject after an abort from being reported as unhandled.
      job.catch(jobs.fail);
      results.push(job);
    }
    const levels = new Map(await Promise.all(results));
    signal?.throwIfAborted();
    return applyPlan(plan, levels);
  } finally {
    jobs.done();
    if (!options.pool) pool.dispose();
  }
}

/**
 * Clones `root` (with skeletons). `userData` that JSON cannot copy (circular) is shared with the
 * clone instead of throwing. `Object3D.copy` drops the custom shadow materials, and
 * `BatchedMesh.copy` of three r170 the instance colors (it checks the target's color texture
 * instead of the source's), so they are copied here.
 */
function cloneRoot(root: Object3D): Object3D {
  const sources: Object3D[] = [];
  root.traverse((object) => sources.push(object));
  const { result: clone, shared } = cloneSharingUncopyableUserData(
    () => sources,
    () => cloneHierarchy(root),
  );
  let i = 0;
  clone.traverse((object) => {
    const source = sources[i++];
    if (!source) return;
    const userData = shared.get(source);
    if (userData) object.userData = userData;
    copyShadowMaterials(source, object);
    if (!isBatchedMesh(object) || !isBatchedMesh(source)) return;
    const colors = (mesh: BatchedMesh): { image: { data: Float32Array } } | null =>
      (mesh as unknown as { _colorsTexture: { image: { data: Float32Array } } | null })
        ._colorsTexture;
    const from = colors(source);
    if (!from || colors(object)) return;
    // setColorAt creates the texture; then the whole array (instances included) is copied.
    object.setColorAt(0, _white);
    colors(object)!.image.data.set(from.image.data);
  });
  return clone;
}

function isBatchedMesh(object: Object3D): object is BatchedMesh {
  return (object as Partial<BatchedMesh>).isBatchedMesh === true;
}

const _white = new Color(1, 1, 1);

/** @internal */
export function createPlan(root: Object3D, options: BuildLodOptions): BuildPlan {
  const startTime = performance.now();
  const minTriangles = options.minTriangles ?? 256;
  const target = options.inPlace ? root : cloneRoot(root);

  const entries: MeshEntry[] = [];
  const geometries = new Map<BufferGeometry, number>();
  const convertInstances = options.convertInstances ?? true;
  const convertDeformed = options.convertDeformed ?? true;
  const allow = { instanced: convertInstances, deformed: convertDeformed };
  target.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    const mesh = object as Mesh;
    const flags = mesh as Partial<Record<'isInstancedMesh' | 'isBatchedMesh', boolean>>;
    if (flags.isBatchedMesh && convertInstances) {
      entries.push(planBatched(mesh as unknown as BatchedMesh, minTriangles, geometries));
      return;
    }
    const triangles = countGeometryTriangles(mesh.geometry);
    const reason = checkEligibility(mesh, triangles, minTriangles, allow);
    const kind = flags.isInstancedMesh ? 'instanced' : 'mesh';
    entries.push({ kind, mesh, triangles, reason });
    if (!reason) geometries.set(mesh.geometry, triangles);
  });

  return {
    startTime,
    target,
    entries,
    geometries,
    ratios: [...(options.ratios ?? DEFAULT_RATIOS)].sort((a, b) => b - a),
    minReduction: options.minReduction ?? 0.8,
    hysteresis: options.hysteresis ?? DEFAULT_HYSTERESIS,
    minTriangles,
    convertInstances,
    convertDeformed,
  };
}

/** @internal */
export function applyPlan(
  plan: BuildPlan,
  levelsByGeometry: ReadonlyMap<BufferGeometry, SimplifiedLevel[]>,
): BuildLodResult {
  const skipped = emptySkipCounts();
  const lods: AutoLod[] = [];
  const instancedLods: InstancedLod[] = [];
  const batchedLods: BatchedLod[] = [];
  let originalTriangles = 0;
  const levelTriangles = new Array<number>(plan.ratios.length + 1).fill(0);
  const addSceneTriangles = (perLevel: readonly number[]): void => {
    for (let i = 0; i < levelTriangles.length; i++) {
      levelTriangles[i] =
        (levelTriangles[i] ?? 0) + (perLevel[Math.min(i, perLevel.length - 1)] ?? 0);
    }
  };

  for (const entry of plan.entries) {
    if (entry.kind === 'batched') {
      const perGeometry = entry.geometries.map(({ geometry, triangles }, id) => {
        const levels = levelsByGeometry.get(geometry) ?? [];
        const counts = [triangles, ...levels.map((l) => l.triangleCount)];
        return counts.map((t) => t * (entry.instances[id] ?? 0));
      });
      const total = (level: number): number =>
        perGeometry.reduce((sum, c) => sum + (c[Math.min(level, c.length - 1)] ?? 0), 0);
      originalTriangles += total(0);
      const hasLevels = perGeometry.some((c) => c.length > 1);
      if (entry.reason || !hasLevels) {
        skipped[
          entry.reason ?? (entry.geometries.some((g) => g.eligible) ? 'noReduction' : 'small')
        ]++;
        addSceneTriangles([total(0)]);
        continue;
      }
      const lod = createBatchedLod(
        entry.mesh,
        entry.geometries.map((g) => g.geometry),
        entry.geometries.map((g) => levelsByGeometry.get(g.geometry) ?? []),
        plan.hysteresis,
      );
      replaceObject(entry.mesh, lod);
      batchedLods.push(lod);
      const maxLevels = Math.max(...perGeometry.map((c) => c.length));
      addSceneTriangles(Array.from({ length: maxLevels }, (_, l) => total(l)));
      continue;
    }
    const { mesh, triangles, reason } = entry;
    const instances = entry.kind === 'instanced' ? (mesh as InstancedMesh).count : 1;
    originalTriangles += triangles * instances;
    const levels = reason ? undefined : levelsByGeometry.get(mesh.geometry);
    if (reason || !levels || levels.length === 0) {
      skipped[reason ?? 'noReduction']++;
      addSceneTriangles([triangles * instances]);
      continue;
    }
    if (entry.kind === 'instanced') {
      const lod = new InstancedLod(mesh as InstancedMesh, levels, plan.hysteresis);
      replaceObject(mesh, lod);
      instancedLods.push(lod);
    } else {
      lods.push(replaceWithLod(mesh, levels, plan.hysteresis));
    }
    addSceneTriangles([triangles, ...levels.map((l) => l.triangleCount)].map((t) => t * instances));
  }

  let simplifiedGeometries = 0;
  for (const levels of levelsByGeometry.values()) if (levels.length > 0) simplifiedGeometries++;

  const result: BuildLodResult = {
    root: plan.target,
    lods,
    instancedLods,
    batchedLods,
    stats: {
      meshes: plan.entries.length,
      lodMeshes: lods.length + instancedLods.length + batchedLods.length,
      skipped,
      simplifiedGeometries,
      originalTriangles,
      levels: levelTriangles.map((triangles) => ({ triangles })),
      buildTimeMs: performance.now() - plan.startTime,
    },
  };
  lodRecords.set(result.root, {
    ratios: plan.ratios,
    minTriangles: plan.minTriangles,
    hysteresis: plan.hysteresis,
    convertInstances: plan.convertInstances,
    convertDeformed: plan.convertDeformed,
    geometries: [...plan.geometries].map(([geometry, triangles]) => ({
      geometry,
      triangles,
      levels: levelsByGeometry.get(geometry) ?? [],
    })),
  });
  return result;
}

function checkEligibility(
  mesh: Mesh,
  triangles: number,
  minTriangles: number,
  allow: { instanced: boolean; deformed: boolean },
): SkipReason | null {
  const reason = meshSkipReason(mesh, allow);
  if (reason) return reason;
  if (!isSimplifiable(mesh.geometry)) return 'unsupported';
  if (triangles < minTriangles) return 'small';
  return null;
}

/**
 * Keeps levels that reduce the triangle count enough, and makes errors non-decreasing
 * (required for the distance ordering in THREE.LOD).
 */
function selectLevels(
  raws: readonly RawLevel[],
  triangles: number,
  minReduction: number,
): RawLevel[] {
  const kept: RawLevel[] = [];
  let previousTriangles = triangles;
  let previousError = 0;
  for (const raw of raws) {
    if (raw.triangleCount === 0 || raw.triangleCount > previousTriangles * minReduction) continue;
    const error = Math.max(raw.error, previousError);
    kept.push({ ...raw, error });
    previousTriangles = raw.triangleCount;
    previousError = error;
  }
  return kept;
}

/**
 * Puts `lod` in the place of `mesh` (transform, visibility, layers, user data, position among
 * its siblings, children) and resets the mesh's transform.
 */
function replaceObject(mesh: Object3D, lod: Object3D): void {
  lod.name = mesh.name;
  lod.position.copy(mesh.position);
  lod.quaternion.copy(mesh.quaternion);
  lod.scale.copy(mesh.scale);
  lod.matrixAutoUpdate = mesh.matrixAutoUpdate;
  lod.matrix.copy(mesh.matrix);
  lod.visible = mesh.visible;
  lod.layers.mask = mesh.layers.mask;
  lod.userData = mesh.userData;

  const parent = mesh.parent;
  if (parent) {
    const index = parent.children.indexOf(mesh);
    parent.remove(mesh);
    parent.add(lod);
    parent.children.splice(parent.children.indexOf(lod), 1);
    parent.children.splice(index, 0, lod);
  }
  for (const child of [...mesh.children]) lod.add(child);

  mesh.position.set(0, 0, 0);
  mesh.quaternion.identity();
  mesh.scale.set(1, 1, 1);
  mesh.visible = true;
  mesh.updateMatrix();
}

/** Plans a `BatchedMesh`: its geometries are extracted and simplified individually. */
function planBatched(
  mesh: BatchedMesh,
  minTriangles: number,
  geometries: Map<BufferGeometry, number>,
): MeshEntry {
  const extracted = extractBatchedGeometries(mesh);
  const instances: number[] = [];
  const info = (mesh as unknown as { _instanceInfo: { active: boolean; geometryIndex: number }[] })
    ._instanceInfo;
  for (const instance of info) {
    if (instance.active) {
      instances[instance.geometryIndex] = (instances[instance.geometryIndex] ?? 0) + 1;
    }
  }
  if (!extracted || Array.isArray(mesh.material)) {
    return {
      kind: 'batched',
      mesh,
      triangles: 0,
      reason: 'unsupported',
      geometries: [],
      instances,
    };
  }
  const list = extracted.map((geometry) => {
    const triangles = countGeometryTriangles(geometry);
    const eligible = isSimplifiable(geometry) && triangles >= minTriangles;
    if (eligible) geometries.set(geometry, triangles);
    return { geometry, triangles, eligible };
  });
  const triangles = list.reduce((sum, g) => sum + g.triangles, 0);
  return { kind: 'batched', mesh, triangles, reason: null, geometries: list, instances };
}

function replaceWithLod(
  mesh: Mesh,
  levels: readonly SimplifiedLevel[],
  hysteresis: number,
): AutoLod {
  const lod = new AutoLod();
  replaceObject(mesh, lod);
  lod.addErrorLevel(mesh, 0, hysteresis);

  levels.forEach((level, i) => {
    const levelMesh = createLevelMesh(mesh, level.geometry, mesh.material);
    shareDeformation(mesh, levelMesh);
    levelMesh.name = `${mesh.name}_lod${i + 1}`;
    copyDrawState(mesh, levelMesh);
    lod.addErrorLevel(levelMesh, level.error, hysteresis);
  });

  return lod;
}
