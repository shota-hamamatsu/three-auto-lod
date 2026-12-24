import type { BufferGeometry, Object3D } from 'three';
import {
  readAttributes,
  readIndex,
  writeAttributes,
  type AttributeData,
} from '../io/attributes.js';
import { ContainerReader, ContainerWriter, type ArrayRef } from '../io/container.js';
import { readGroups, writeGroups, type SavedGroups } from '../io/groups.js';
import { createSlicer } from '../utils/slicer.js';
import {
  createWeldedSource,
  levelGeometry,
  levelSourceOf,
  withPlainMorphs,
  type SimplifiedLevel,
} from '../simplify/simplifyGeometry.js';
import { applyPlan, createPlan, lodRecords, type BuildLodResult } from './buildLod.js';

const KIND = 'lod';

interface LodBody {
  ratios: number[];
  minTriangles: number;
  hysteresis: number;
  convertInstances: boolean;
  convertDeformed: boolean;
  /** Eligible geometries in traversal order (first occurrence). */
  geometries: GeometryData[];
}

interface GeometryData {
  /** Vertex count of the input geometry (for validation). */
  vertexCount: number;
  /** Triangle count of the input geometry (for validation). */
  triangles: number;
  /**
   * Attributes the levels refer to, when the input was welded (not indexed); morph attributes
   * under their `morphKey`.
   */
  welded: AttributeData[] | null;
  levels: LevelData[];
}

interface LevelData {
  error: number;
  triangleCount: number;
  index: ArrayRef;
  groups: SavedGroups;
}

/** Options of {@link exportLod}. */
export interface ExportLodOptions {
  /** Aborts the export: the promise rejects with `signal.reason`. */
  signal?: AbortSignal;
}

export interface ImportLodOptions {
  /** Aborts the import: the promise rejects with `signal.reason`. */
  signal?: AbortSignal;
  /**
   * Modify `root` in place instead of working on a clone.
   * @default false
   */
  inPlace?: boolean;
  /**
   * Hysteresis of each level.
   * @default the value used when the data was built
   */
  hysteresis?: number;
}

/**
 * Serializes the generated levels of a mesh LoD build (the result of {@link buildLodAsync},
 * {@link buildLod} or {@link importLod}) into one `ArrayBuffer`.
 *
 * The data holds only what the build generated (indices, errors, and the welded vertices
 * of non-indexed geometries), not the model itself: load the model as usual and pass both
 * to {@link importLod}. Store it in IndexedDB or next to the model file to skip the
 * simplification on the next load.
 *
 * Indices and vertices are compressed losslessly with the meshoptimizer codecs; the work is
 * split into short tasks on the main thread.
 */
export async function exportLod(
  result: BuildLodResult,
  options: ExportLodOptions = {},
): Promise<ArrayBuffer> {
  options.signal?.throwIfAborted();
  const record = lodRecords.get(result.root);
  if (!record) {
    throw new Error('exportLod expects the result of buildLod, buildLodAsync or importLod.');
  }
  const writer = new ContainerWriter();
  const body: LodBody = {
    ratios: record.ratios,
    minTriangles: record.minTriangles,
    hysteresis: record.hysteresis,
    convertInstances: record.convertInstances,
    convertDeformed: record.convertDeformed,
    geometries: record.geometries.map(({ geometry, triangles, levels }) => {
      const source = levels[0] && sourceOf(levels[0]).source;
      const welded = source && source !== geometry;
      return {
        vertexCount: geometry.getAttribute('position').count,
        triangles,
        welded: welded ? writeAttributes(writer, withPlainMorphs(source)) : null,
        levels: levels.map((level) => writeLevel(writer, level)),
      };
    }),
  };
  return writer.finish(KIND, body, createSlicer(options.signal));
}

/**
 * Rebuilds a mesh LoD from data saved with {@link exportLod}, without simplifying.
 *
 * `root` must be the same model the data was built from (meshes are matched in traversal
 * order and checked by vertex and triangle count; a mismatch throws). Like `buildLod`,
 * it works on a clone unless `inPlace` is set. Call `updateLodThresholds()` afterwards.
 * Needs no worker and no `initSimplifier()`: the data is decompressed on the main thread in
 * short tasks.
 */
export async function importLod(
  root: Object3D,
  data: ArrayBuffer | ArrayBufferView,
  options: ImportLodOptions = {},
): Promise<BuildLodResult> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const slice = createSlicer(signal);
  const reader = await ContainerReader.open<LodBody>(data, KIND);
  signal?.throwIfAborted();
  const body = reader.body;
  const plan = createPlan(root, {
    ratios: body.ratios,
    minTriangles: body.minTriangles,
    hysteresis: options.hysteresis ?? body.hysteresis,
    convertInstances: body.convertInstances,
    convertDeformed: body.convertDeformed,
    ...(options.inPlace !== undefined && { inPlace: options.inPlace }),
  });

  const geometries = [...plan.geometries];
  if (geometries.length !== body.geometries.length) {
    throw new Error(
      `The LoD data does not match this model: ${body.geometries.length} geometries were ` +
        `saved, the model has ${geometries.length}.`,
    );
  }
  const levels = new Map<BufferGeometry, SimplifiedLevel[]>();
  for (const [i, [geometry, triangles]] of geometries.entries()) {
    const saved = body.geometries[i] as GeometryData;
    const vertexCount = geometry.getAttribute('position').count;
    if (saved.vertexCount !== vertexCount || saved.triangles !== triangles) {
      throw new Error(
        `The LoD data does not match this model: geometry #${i} has ${vertexCount} vertices / ` +
          `${triangles} triangles, the data expects ${saved.vertexCount} / ${saved.triangles}.`,
      );
    }
    const source = saved.welded
      ? createWeldedSource(geometry, readAttributes(reader, saved.welded))
      : geometry;
    levels.set(
      geometry,
      saved.levels.map((level) => ({
        geometry: levelGeometry(source, readIndex(reader, level.index), readGroups(level.groups)),
        error: level.error,
        triangleCount: level.triangleCount,
      })),
    );
    await slice();
  }
  return applyPlan(plan, levels);
}

function sourceOf(level: SimplifiedLevel): NonNullable<ReturnType<typeof levelSourceOf>> {
  const source = levelSourceOf(level.geometry);
  if (!source) throw new Error('A LoD level was not made by this build.');
  return source;
}

function writeLevel(writer: ContainerWriter, level: SimplifiedLevel): LevelData {
  return {
    error: level.error,
    triangleCount: level.triangleCount,
    index: writer.add(sourceOf(level).index, 'index'),
    groups: writeGroups(level.geometry),
  };
}
