import { Mesh } from 'three';
import type { BufferGeometry, Object3D } from 'three';
import { clone as cloneHierarchy } from 'three/addons/utils/SkeletonUtils.js';
import { simplifyArrays, type RawLevel } from '../simplify/simplifyCore.js';
import {
  createLevelGeometry,
  createWeldedSource,
  isSimplifiable,
  levelFromRaw,
  prepareGeometry,
  toRawGeometry,
  type SimplifiedLevel,
  type SimplifyOptions,
} from '../simplify/simplifyGeometry.js';
import { countGeometryTriangles } from '../utils/countTriangles.js';
import { SimplifyWorkerPool } from '../worker/SimplifyWorkerPool.js';
import { AutoLod } from './AutoLod.js';

export interface BuildLodOptions extends SimplifyOptions {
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

/** Why a mesh was not converted to an {@link AutoLod}. */
export type SkipReason =
  'skinned' | 'instanced' | 'batched' | 'morph' | 'unsupported' | 'small' | 'noReduction';

export interface BuildLodStats {
  /** Number of `Mesh` objects found. */
  meshes: number;
  /** Number of meshes converted to {@link AutoLod}. */
  lodMeshes: number;
  /** Number of skipped meshes per reason. */
  skipped: Record<SkipReason, number>;
  /** Number of distinct geometries that were simplified. */
  simplifiedGeometries: number;
  /** Triangle count of all meshes before LoD. */
  originalTriangles: number;
  /**
   * Triangle count of the whole scene when every LoD shows level `i`
   * (meshes with fewer levels contribute their coarsest level; skipped meshes their original).
   */
  levelTriangles: number[];
  /** Wall-clock time of the build, in milliseconds. */
  buildTimeMs: number;
}

export interface BuildLodResult {
  /** The root containing {@link AutoLod} objects (a clone unless `inPlace`). */
  root: Object3D;
  /** All created LoD objects. */
  lods: AutoLod[];
  stats: BuildLodStats;
}

const DEFAULT_RATIOS = [0.5, 0.25, 0.1, 0.03] as const;

interface MeshEntry {
  mesh: Mesh;
  triangles: number;
  reason: SkipReason | null;
}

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
  geometries: { geometry: BufferGeometry; triangles: number; levels: SimplifiedLevel[] }[];
}

/** @internal */
export const lodRecords = new WeakMap<BuildLodResult, LodRecord>();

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
    const prepared = prepareGeometry(geometry, options);
    const raws = plan.ratios.map((ratio) => simplifyArrays(prepared, ratio, options));
    const kept = selectLevels(raws, triangles, plan.minReduction);
    levels.set(
      geometry,
      kept.map((raw) => levelFromRaw(prepared, raw)),
    );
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

  try {
    const jobs: Promise<[BufferGeometry, SimplifiedLevel[]]>[] = [];
    // Largest first: they take longest and benefit most from level parallelism.
    const ordered = [...plan.geometries].sort((a, b) => b[1] - a[1]);
    for (const [geometry, triangles] of ordered) {
      // Posting copies the attribute arrays; yield between geometries to keep frames flowing.
      await yieldToEventLoop();
      signal?.throwIfAborted();
      const { raw, transfer } = toRawGeometry(geometry, { forTransfer: true });
      const job = pool
        .prepareAndSimplify(raw, plan.ratios, options, transfer, signal)
        .then((result): [BufferGeometry, SimplifiedLevel[]] => {
          const source = result.welded ? createWeldedSource(geometry, result.welded) : geometry;
          const kept = selectLevels(result.levels, triangles, plan.minReduction);
          options.onProgress?.(++done, total);
          return [geometry, kept.map((level) => createLevelGeometry(source, result.ranges, level))];
        });
      // Jobs started before an abort reject too; keep them from being reported as unhandled.
      job.catch(() => undefined);
      jobs.push(job);
    }
    const levels = new Map(await Promise.all(jobs));
    signal?.throwIfAborted();
    return applyPlan(plan, levels);
  } finally {
    if (!options.pool) pool.dispose();
  }
}

/** @internal */
export function createPlan(root: Object3D, options: BuildLodOptions): BuildPlan {
  const startTime = performance.now();
  const minTriangles = options.minTriangles ?? 256;
  const target = options.inPlace ? root : cloneHierarchy(root);

  const entries: MeshEntry[] = [];
  const geometries = new Map<BufferGeometry, number>();
  target.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    const mesh = object as Mesh;
    const triangles = countGeometryTriangles(mesh.geometry);
    const reason = checkEligibility(mesh, triangles, minTriangles);
    entries.push({ mesh, triangles, reason });
    if (!reason) geometries.set(mesh.geometry, triangles);
  });

  return {
    startTime,
    target,
    entries,
    geometries,
    ratios: [...(options.ratios ?? DEFAULT_RATIOS)].sort((a, b) => b - a),
    minReduction: options.minReduction ?? 0.8,
    hysteresis: options.hysteresis ?? 0.1,
    minTriangles,
  };
}

/** @internal */
export function applyPlan(
  plan: BuildPlan,
  levelsByGeometry: ReadonlyMap<BufferGeometry, SimplifiedLevel[]>,
): BuildLodResult {
  const skipped: Record<SkipReason, number> = {
    skinned: 0,
    instanced: 0,
    batched: 0,
    morph: 0,
    unsupported: 0,
    small: 0,
    noReduction: 0,
  };
  const lods: AutoLod[] = [];
  let originalTriangles = 0;
  const levelTriangles = new Array<number>(plan.ratios.length + 1).fill(0);
  const addSceneTriangles = (perLevel: readonly number[]): void => {
    for (let i = 0; i < levelTriangles.length; i++) {
      levelTriangles[i] =
        (levelTriangles[i] ?? 0) + (perLevel[Math.min(i, perLevel.length - 1)] ?? 0);
    }
  };

  for (const { mesh, triangles, reason } of plan.entries) {
    originalTriangles += triangles;
    const levels = reason ? undefined : levelsByGeometry.get(mesh.geometry);
    if (reason || !levels || levels.length === 0) {
      skipped[reason ?? 'noReduction']++;
      addSceneTriangles([triangles]);
      continue;
    }
    lods.push(replaceWithLod(mesh, levels, plan.hysteresis));
    addSceneTriangles([triangles, ...levels.map((l) => l.triangleCount)]);
  }

  let simplifiedGeometries = 0;
  for (const levels of levelsByGeometry.values()) if (levels.length > 0) simplifiedGeometries++;

  const result: BuildLodResult = {
    root: plan.target,
    lods,
    stats: {
      meshes: plan.entries.length,
      lodMeshes: lods.length,
      skipped,
      simplifiedGeometries,
      originalTriangles,
      levelTriangles,
      buildTimeMs: performance.now() - plan.startTime,
    },
  };
  lodRecords.set(result, {
    ratios: plan.ratios,
    minTriangles: plan.minTriangles,
    hysteresis: plan.hysteresis,
    geometries: [...plan.geometries].map(([geometry, triangles]) => ({
      geometry,
      triangles,
      levels: levelsByGeometry.get(geometry) ?? [],
    })),
  });
  return result;
}

function checkEligibility(mesh: Mesh, triangles: number, minTriangles: number): SkipReason | null {
  const flags = mesh as Partial<
    Record<'isSkinnedMesh' | 'isInstancedMesh' | 'isBatchedMesh', boolean>
  >;
  if (flags.isSkinnedMesh) return 'skinned';
  if (flags.isInstancedMesh) return 'instanced';
  if (flags.isBatchedMesh) return 'batched';
  const geometry = mesh.geometry;
  if (Object.keys(geometry.morphAttributes).length > 0) return 'morph';
  if (!isSimplifiable(geometry)) return 'unsupported';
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
 * Resolves in a new macrotask so that rendering and input can run in between.
 * Uses MessageChannel when available (setTimeout is clamped/throttled in background tabs).
 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof MessageChannel === 'undefined') {
      setTimeout(resolve, 0);
      return;
    }
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

function replaceWithLod(
  mesh: Mesh,
  levels: readonly SimplifiedLevel[],
  hysteresis: number,
): AutoLod {
  const lod = new AutoLod();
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
  lod.addErrorLevel(mesh, 0, hysteresis);

  levels.forEach((level, i) => {
    const levelMesh = new Mesh(level.geometry, mesh.material);
    levelMesh.name = `${mesh.name}_lod${i + 1}`;
    levelMesh.castShadow = mesh.castShadow;
    levelMesh.receiveShadow = mesh.receiveShadow;
    levelMesh.renderOrder = mesh.renderOrder;
    levelMesh.frustumCulled = mesh.frustumCulled;
    levelMesh.layers.mask = mesh.layers.mask;
    lod.addErrorLevel(levelMesh, level.error, hysteresis);
  });

  return lod;
}
