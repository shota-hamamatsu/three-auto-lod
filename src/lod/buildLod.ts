import { Mesh } from 'three';
import type { BufferGeometry, Object3D } from 'three';
import { clone as cloneHierarchy } from 'three/addons/utils/SkeletonUtils.js';
import {
  isSimplifiable,
  prepareGeometry,
  simplifyPrepared,
  type SimplifiedLevel,
  type SimplifyOptions,
} from '../simplify/simplifyGeometry.js';
import { countGeometryTriangles } from '../utils/countTriangles.js';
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
  /** Wall-clock time spent in {@link buildLod}, in milliseconds. */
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

/**
 * Replaces every eligible `Mesh` under `root` with an {@link AutoLod} holding the
 * original mesh as level 0 and simplified meshes as further levels.
 *
 * `initSimplifier()` must have resolved before calling this.
 * Call `updateLodThresholds()` afterwards (and on resize / fov change) to set switch distances.
 */
export function buildLod(root: Object3D, options: BuildLodOptions = {}): BuildLodResult {
  const startTime = performance.now();
  const ratios = [...(options.ratios ?? DEFAULT_RATIOS)].sort((a, b) => b - a);
  const minTriangles = options.minTriangles ?? 256;
  const minReduction = options.minReduction ?? 0.8;
  const hysteresis = options.hysteresis ?? 0.1;

  const target = options.inPlace ? root : cloneHierarchy(root);

  const meshes: Mesh[] = [];
  target.traverse((object) => {
    if (object instanceof Mesh) meshes.push(object as Mesh);
  });

  const skipped: Record<SkipReason, number> = {
    skinned: 0,
    instanced: 0,
    batched: 0,
    morph: 0,
    unsupported: 0,
    small: 0,
    noReduction: 0,
  };
  const cache = new Map<BufferGeometry, SimplifiedLevel[]>();
  const lods: AutoLod[] = [];
  let originalTriangles = 0;
  const levelTriangles = new Array<number>(ratios.length + 1).fill(0);

  const addSceneTriangles = (perLevel: readonly number[]): void => {
    for (let i = 0; i < levelTriangles.length; i++) {
      levelTriangles[i] =
        (levelTriangles[i] ?? 0) + (perLevel[Math.min(i, perLevel.length - 1)] ?? 0);
    }
  };

  for (const mesh of meshes) {
    const geometry = mesh.geometry;
    const triangles = countGeometryTriangles(geometry);
    originalTriangles += triangles;

    const reason = checkEligibility(mesh, triangles, minTriangles);
    if (reason) {
      skipped[reason]++;
      addSceneTriangles([triangles]);
      continue;
    }

    let levels = cache.get(geometry);
    if (!levels) {
      levels = generateLevels(geometry, triangles, ratios, minReduction, options);
      cache.set(geometry, levels);
    }
    if (levels.length === 0) {
      skipped.noReduction++;
      addSceneTriangles([triangles]);
      continue;
    }

    lods.push(replaceWithLod(mesh, levels, hysteresis));
    addSceneTriangles([triangles, ...levels.map((l) => l.triangleCount)]);
  }

  let simplifiedGeometries = 0;
  for (const levels of cache.values()) if (levels.length > 0) simplifiedGeometries++;

  return {
    root: target,
    lods,
    stats: {
      meshes: meshes.length,
      lodMeshes: lods.length,
      skipped,
      simplifiedGeometries,
      originalTriangles,
      levelTriangles,
      buildTimeMs: performance.now() - startTime,
    },
  };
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

function generateLevels(
  geometry: BufferGeometry,
  triangles: number,
  ratios: readonly number[],
  minReduction: number,
  options: SimplifyOptions,
): SimplifiedLevel[] {
  const prepared = prepareGeometry(geometry, options);
  const kept: SimplifiedLevel[] = [];
  let previousTriangles = triangles;
  let previousError = 0;
  for (const ratio of ratios) {
    const level = simplifyPrepared(prepared, ratio, options);
    if (level.triangleCount === 0 || level.triangleCount > previousTriangles * minReduction) {
      level.geometry.dispose();
      continue;
    }
    // Errors must be non-decreasing for the distance ordering in THREE.LOD.
    level.error = Math.max(level.error, previousError);
    kept.push(level);
    previousTriangles = level.triangleCount;
    previousError = level.error;
  }
  return kept;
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
