import {
  BatchedMesh,
  BufferAttribute,
  BufferGeometry,
  Color,
  Matrix4,
  Object3D,
  Source,
  Vector3,
} from 'three';
import type { Camera, DataTexture, Intersection, Raycaster } from 'three';
import {
  DEFAULT_FOV,
  DEFAULT_HYSTERESIS,
  defaultDistance,
  errorToDistance,
  orthographicDistance,
  type ScreenSpaceErrorParams,
} from './screenSpaceError.js';
import { compactVertices } from '../simplify/prepareCore.js';
import { toBufferAttribute, toRawGeometry } from '../simplify/simplifyGeometry.js';
import { copyDrawState, copyShadowMaterials } from '../utils/drawState.js';
import { attributeArray, halfFloatAttribute } from '../utils/halfFloat.js';
import { indexArray } from '../utils/indexArray.js';
import { inShadowPass } from './shadowPass.js';

/** The internals of `BatchedMesh` read here (present in three r170 – r187). */
interface BatchedInternals {
  _instanceInfo: { active: boolean; visible: boolean; geometryIndex: number }[];
  _geometryInfo: { active?: boolean }[];
  _geometryCount: number;
  _matricesTexture: DataTexture | null;
  _indirectTexture: DataTexture | null;
  _colorsTexture: DataTexture | null;
  _availableInstanceIds: number[];
  _availableGeometryIds: number[];
  _nextIndexStart: number;
  _nextVertexStart: number;
  _maxInstanceCount: number;
  _maxVertexCount: number;
  _maxIndexCount: number;
}

function internals(mesh: BatchedMesh): BatchedInternals {
  return mesh as unknown as BatchedInternals;
}

/** LoD levels of one geometry of a {@link BatchedLod}. */
export interface BatchedLodGeometry {
  /** Geometry ids in `mesh` of each level; `ids[0]` is the original geometry. */
  ids: number[];
  /** Geometric error per level in local units (`errors[0]` is 0). */
  errors: number[];
  /** Switch distance per level for an instance of scale 1 (set by `updateThresholds`). */
  distances: number[];
}

const _camera = new Vector3();
const _inverse = new Matrix4();
const _matrix = new Matrix4();
const _scale = new Vector3();
const _color = new Color();

/**
 * LoD for a `BatchedMesh`: a new batched mesh ({@link mesh}) holds the original geometries
 * and their simplified levels, and every instance switches its geometry id to the level
 * chosen for its distance and scale (like `THREE.LOD`, with hysteresis).
 *
 * Instance ids, matrices, colors and visibility are those of the original; use `mesh` like
 * the original `BatchedMesh` (instances may be added, moved and removed; an instance's
 * geometry can be set with either the original geometry id or a level's id).
 * Level switches are instant (no cross-fade). Raycasting `mesh` tests the original geometry of
 * every instance (`batchId` is the instance id), whatever level it shows.
 *
 * Like `THREE.LOD`, renderers call {@link update} while rendering (`autoUpdate`).
 */
export class BatchedLod extends Object3D {
  readonly isBatchedLod = true;
  /** Makes renderers call {@link update} with the rendering camera, like `THREE.LOD`. */
  readonly isLOD = true;
  /** Whether renderers call {@link update} (as `THREE.LOD.autoUpdate`). */
  autoUpdate = true;
  /** Hysteresis of every level (as in `THREE.LOD`). */
  hysteresis: number;
  /**
   * The batched mesh that draws the instances: a new `BatchedMesh` holding the original
   * geometries (same geometry ids) and their levels, with the instances of the original (same
   * instance ids). Unlike {@link InstancedLod.source}, the original mesh is not kept.
   */
  readonly mesh: BatchedMesh;
  /** Levels per original geometry id. */
  readonly geometries: BatchedLodGeometry[];
  /** Original geometry id and level of each geometry id of {@link mesh}. */
  private readonly owners: { base: number; level: number }[] = [];
  /** The fov the thresholds were made for (see `orthographicDistance`). */
  private thresholdFov = DEFAULT_FOV;

  /**
   * Usually created by `buildLod` / `buildLodAsync`.
   * @param mesh The batched mesh with all levels (see {@link mesh}).
   * @param geometries Levels per original geometry id.
   * @param hysteresis Hysteresis of every level (as in `THREE.LOD`). Default 0.1.
   */
  constructor(
    mesh: BatchedMesh = new BatchedMesh(0, 0),
    geometries: BatchedLodGeometry[] = [],
    hysteresis = DEFAULT_HYSTERESIS,
  ) {
    super();
    this.mesh = mesh;
    this.geometries = geometries;
    this.hysteresis = hysteresis;
    this.name = mesh.name;
    this.indexOwners();
    this.raycastOriginals(mesh);
    this.add(mesh);
  }

  /**
   * Copies `source` with a clone of its batched mesh (instances, matrices, colors and current
   * levels) and of its levels, so that `clone()` gives an independent LoD.
   */
  override copy(source: this, recursive = true): this {
    // Not recursive: `Object3D.copy` would add a plain clone of `source.mesh` next to `this.mesh`.
    super.copy(source, false);
    const mesh = cloneBatchedMesh(source.mesh);
    copyShadowMaterials(source.mesh, mesh);
    this.remove(this.mesh);
    this.mesh.dispose();
    (this as { mesh: BatchedMesh }).mesh = mesh;
    this.raycastOriginals(mesh);
    this.add(mesh);
    this.geometries.length = 0;
    for (const g of source.geometries) {
      this.geometries.push({ ids: [...g.ids], errors: [...g.errors], distances: [...g.distances] });
    }
    this.indexOwners();
    this.hysteresis = source.hysteresis;
    this.thresholdFov = source.thresholdFov;
    this.autoUpdate = source.autoUpdate;
    if (recursive) {
      for (const child of source.children) if (child !== source.mesh) this.add(child.clone());
    }
    return this;
  }

  /** The level shown by instance `instanceId`. */
  getLevelAt(instanceId: number): number {
    return this.owners[this.mesh.getGeometryIdAt(instanceId)]?.level ?? 0;
  }

  /** Recomputes the switch distances from the level errors and screen-space error params. */
  updateThresholds(params: ScreenSpaceErrorParams): void {
    const k = errorToDistance(this, params);
    for (const g of this.geometries) g.distances = g.errors.map((e) => e * k);
    this.thresholdFov = params.fov;
  }

  /** Selects the level of every instance for `camera`. */
  update(camera: Camera & { zoom?: number }): void {
    // WebGPURenderer calls this again with the shadow camera; keep the selection for the view.
    if (inShadowPass(this)) return;
    const mesh = this.mesh;
    mesh.updateMatrixWorld();
    _inverse.copy(mesh.matrixWorld).invert();
    _camera.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(_inverse);
    const distanceScale = mesh.matrixWorld.getMaxScaleOnAxis() / (camera.zoom ?? 1);
    const ortho = orthographicDistance(camera, this.thresholdFov);
    const info = internals(mesh)._instanceInfo;
    for (let id = 0; id < info.length; id++) {
      const instance = info[id];
      if (!instance?.active) continue;
      const owner = this.owners[instance.geometryIndex];
      if (!owner) continue;
      const g = this.geometries[owner.base] as BatchedLodGeometry;
      if (g.ids.length <= 1) continue;
      mesh.getMatrixAt(id, _matrix);
      const e = _matrix.elements;
      const dx = e[12] - _camera.x;
      const dy = e[13] - _camera.y;
      const dz = e[14] - _camera.z;
      const distance = ortho ?? Math.sqrt(dx * dx + dy * dy + dz * dz) * distanceScale;
      _scale.setFromMatrixScale(_matrix);
      const scale = Math.max(_scale.x, _scale.y, _scale.z);

      // Same selection as AutoLod (THREE.LOD), inlined in the per-instance loop (see InstancedLod).
      let l = 1;
      for (; l < g.ids.length; l++) {
        let levelDistance = (g.distances[l] ?? 0) * scale;
        if (l === owner.level) levelDistance -= levelDistance * this.hysteresis;
        if (distance < levelDistance) break;
      }
      const next = l - 1;
      if (next !== owner.level) mesh.setGeometryIdAt(id, g.ids[next] as number);
    }
  }

  /**
   * Makes `mesh` raycast the original geometry of every instance (like `AutoLod` and
   * `InstancedLod`), whatever level it shows: the levels are switched back for the raycast.
   */
  private raycastOriginals(mesh: BatchedMesh): void {
    mesh.raycast = (raycaster: Raycaster, intersects: Intersection[]): void => {
      const info = internals(mesh)._instanceInfo;
      const shown: [number, number][] = [];
      for (let id = 0; id < info.length; id++) {
        const instance = info[id];
        const owner = instance && this.owners[instance.geometryIndex];
        if (!instance || !owner || owner.level === 0) continue;
        shown.push([id, instance.geometryIndex]);
        instance.geometryIndex = (this.geometries[owner.base] as BatchedLodGeometry).ids[0] ?? 0;
      }
      try {
        BatchedMesh.prototype.raycast.call(mesh, raycaster, intersects);
      } finally {
        for (const [id, geometryIndex] of shown) {
          (info[id] as { geometryIndex: number }).geometryIndex = geometryIndex;
        }
      }
    };
  }

  private indexOwners(): void {
    this.owners.length = 0;
    this.geometries.forEach((g, base) => {
      g.ids.forEach((id, level) => (this.owners[id] = { base, level }));
    });
  }

  /** Disposes the batched mesh (its buffers belong to this LoD). */
  override dispose(): void {
    this.mesh.dispose();
    this.dispatchEvent({ type: 'dispose' } as never);
  }
}

/**
 * A copy of `source` with its own buffers. Not `source.clone()`: it constructs the mesh without
 * its sizes, three r170's `BatchedMesh.copy` leaves out the free ids, the next free ranges and
 * the instance colors, and its texture copies share their image (`Source`) with the original
 * (r170 – r187), so changing the matrices or colors of one would change the other.
 */
function cloneBatchedMesh(source: BatchedMesh): BatchedMesh {
  const from = internals(source);
  const mesh = new BatchedMesh(
    from._maxInstanceCount,
    from._maxVertexCount,
    from._maxIndexCount,
    source.material,
  ).copy(source);
  const to = internals(mesh);
  to._availableInstanceIds = [...from._availableInstanceIds];
  to._availableGeometryIds = [...from._availableGeometryIds];
  to._nextIndexStart = from._nextIndexStart;
  to._nextVertexStart = from._nextVertexStart;
  to._matricesTexture = copyDataTexture(from._matricesTexture);
  to._indirectTexture = copyDataTexture(from._indirectTexture);
  to._colorsTexture = copyDataTexture(from._colorsTexture);
  return mesh;
}

/** A copy of `texture` with its own image data. */
function copyDataTexture(texture: DataTexture | null): DataTexture | null {
  if (!texture) return null;
  const image = texture.image as {
    data: Float32Array | Uint32Array;
    width: number;
    height: number;
  };
  const copy = texture.clone();
  copy.source = new Source({ ...image, data: image.data.slice() });
  copy.needsUpdate = true;
  return copy;
}

/** Type guard for {@link BatchedLod}. */
export function isBatchedLod(object: Object3D): object is BatchedLod {
  return (object as Partial<BatchedLod>).isBatchedLod === true;
}

/**
 * The geometries of a `BatchedMesh`, by geometry id, as standalone geometries (copies of
 * their vertex range; indices relative to it). Returns null if a geometry was deleted.
 * @internal
 */
export function extractBatchedGeometries(mesh: BatchedMesh): BufferGeometry[] | null {
  const batch = mesh.geometry;
  const index = batch.getIndex();
  const result: BufferGeometry[] = [];
  const { _geometryCount: count, _geometryInfo: infos } = internals(mesh);
  for (let id = 0; id < count; id++) {
    if (infos[id]?.active === false) return null;
    const range = mesh.getGeometryRangeAt(id);
    if (!range) return null;
    const { vertexStart, vertexCount } = range as { vertexStart: number; vertexCount: number };
    const geometry = new BufferGeometry();
    for (const [name, attribute] of Object.entries(batch.attributes)) {
      const a = attribute as BufferAttribute;
      const { array, float16 } = attributeArray(a);
      const part = array.slice(vertexStart * a.itemSize, (vertexStart + vertexCount) * a.itemSize);
      geometry.setAttribute(
        name,
        float16
          ? halfFloatAttribute(part as Uint16Array, a.itemSize, a.normalized)
          : new BufferAttribute(part, a.itemSize, a.normalized),
      );
    }
    if (index) {
      const { indexStart, indexCount } = range as { indexStart: number; indexCount: number };
      const source = index.array;
      const array = indexArray(indexCount, vertexCount);
      for (let i = 0; i < indexCount; i++) {
        array[i] = (source[indexStart + i] as number) - vertexStart;
      }
      geometry.setIndex(new BufferAttribute(array, 1));
    }
    result.push(geometry);
  }
  return result;
}

/**
 * Builds a {@link BatchedLod} from a `BatchedMesh`, its extracted geometries and their levels.
 * The new batched mesh is indexed; levels are compacted to the vertices they use.
 * @internal
 */
export function createBatchedLod(
  source: BatchedMesh,
  originals: readonly BufferGeometry[],
  levels: readonly (readonly { geometry: BufferGeometry; error: number }[])[],
  hysteresis: number,
): BatchedLod {
  const parts = originals.map((original, i) => [
    withIndex(original),
    ...(levels[i] ?? []).map((l) => compactGeometry(l.geometry)),
  ]);
  let vertexCount = 0;
  let indexCount = 0;
  for (const geometry of parts.flat()) {
    vertexCount += geometry.getAttribute('position').count;
    indexCount += geometry.getIndex()?.count ?? 0;
  }
  const mesh = new BatchedMesh(
    source.maxInstanceCount,
    Math.max(vertexCount, 1),
    Math.max(indexCount, 1),
    source.material,
  );
  mesh.name = source.name;
  copyDrawState(source, mesh);
  mesh.perObjectFrustumCulled = source.perObjectFrustumCulled;
  mesh.sortObjects = source.sortObjects;
  mesh.customSort = source.customSort;

  // Original geometries first (same ids as in the source), then the levels.
  const ids = parts.map((p) => [mesh.addGeometry(p[0] as BufferGeometry)]);
  parts.forEach((p, i) => {
    for (const geometry of p.slice(1)) (ids[i] as number[]).push(mesh.addGeometry(geometry));
  });
  const geometries: BatchedLodGeometry[] = ids.map((levelIds, i) => {
    const errors = [0, ...(levels[i] ?? []).map((l) => l.error)];
    return { ids: levelIds, errors, distances: errors.map(defaultDistance) };
  });

  // Same instance ids: deleted instances are added and deleted again afterwards.
  const info = internals(source)._instanceInfo;
  const hasColors = internals(source)._colorsTexture != null;
  const deleted: number[] = [];
  for (let id = 0; id < info.length; id++) {
    const instance = info[id];
    if (!instance?.active) {
      deleted.push(mesh.addInstance(0));
      continue;
    }
    const added = mesh.addInstance(instance.geometryIndex);
    source.getMatrixAt(id, _matrix);
    mesh.setMatrixAt(added, _matrix);
    if (hasColors) {
      source.getColorAt(id, _color);
      mesh.setColorAt(added, _color);
    }
    mesh.setVisibleAt(added, source.getVisibleAt(id));
  }
  for (const id of deleted) mesh.deleteInstance(id);

  const lod = new BatchedLod(mesh, geometries, hysteresis);
  lod.name = source.name;
  return lod;
}

/** The geometry itself if indexed, otherwise a copy with an identity index. */
function withIndex(geometry: BufferGeometry): BufferGeometry {
  if (geometry.getIndex()) return geometry;
  const count = geometry.getAttribute('position').count;
  const index = indexArray(count, count);
  for (let i = 0; i < count; i++) index[i] = i;
  const result = geometry.clone();
  result.setIndex(new BufferAttribute(index, 1));
  return result;
}

/** A copy of an indexed geometry with only the vertices its index uses (attributes in order). */
export function compactGeometry(geometry: BufferGeometry): BufferGeometry {
  const { raw } = toRawGeometry(geometry);
  if (!raw.index) return geometry;
  const compacted = compactVertices(raw.index, raw.attributes);
  const result = new BufferGeometry();
  for (const [name, a] of Object.entries(compacted.attributes)) {
    result.setAttribute(name, toBufferAttribute(a));
  }
  result.setIndex(new BufferAttribute(compacted.indices, 1));
  return result;
}
