// Stores the positions of finished proxies as normalized Int16 on the grid of the saved data,
// with the proxy meshes' matrix restoring them, and reads them back as Float32 for saving.
import { BufferAttribute, Matrix4, Vector3 } from 'three';
import type { BufferGeometry, Mesh } from 'three';
import { gridStepFor } from '../io/attributes.js';
import { PACKED_OFFSET } from '../io/decodeCore.js';

/**
 * Grid step of proxy positions as a fraction of the proxy error (also the grid of the saved
 * data, so built and imported proxies have the same positions).
 */
export const POSITION_GRID = 1 / 32;

/** Normalized Int16 values are `q / 32767`; coordinates are stored around `min + 32767`. */
const LIMIT = PACKED_OFFSET;

/** Grid of packed positions: the value of `q` is `(q + center[c]) * step`. */
export interface PackedGrid {
  step: number;
  center: readonly number[];
}

const packed = new WeakMap<BufferGeometry, PackedGrid>();

let packing = true;

/**
 * Whether proxies may have packed positions. Their 6 bytes per vertex need a renderer that pads
 * them: `WebGPURenderer` before three r185 cannot draw them (see `enableWebGPU`).
 */
export function setPositionPacking(enabled: boolean): void {
  packing = enabled;
}

/**
 * How much coarser than {@link POSITION_GRID} the grid of a proxy may get so that its positions
 * fit 16 bits (a grid of 1/4 of the error: positions move by at most 1/8 of it).
 */
export const MAX_COARSENING = 8;

/** The grid step of the positions of a proxy with error `error`. */
export function positionStep(error: number, positions: Float32Array): number {
  return gridStepFor(error * POSITION_GRID, positions);
}

/**
 * Replaces the Float32 positions of `geometry` by normalized Int16 grid coordinates (half the
 * bytes), stored around `min + 32767` per axis like the saved data reads them, and gives each
 * mesh drawing it the matrix that maps them back (see {@link adoptPackedPositions}). The grid is
 * `step`, or doubled up to `maxStep` while the extent exceeds 65,534 steps; positions that still
 * do not fit are kept as they are. Returns the grid step used, or `null`.
 */
export function packPositions(
  geometry: BufferGeometry,
  step: number,
  meshes: Mesh[],
  maxStep = step,
): number | null {
  if (!packing) return null;
  const attribute = geometry.getAttribute('position');
  const source = attribute.array;
  if (!(source instanceof Float32Array) || attribute.itemSize !== 3) return null;
  let { min, max } = gridBounds(source, step);
  while (min.some((m, c) => (max[c] as number) - m > 2 * LIMIT)) {
    if (step * 2 > maxStep) return null;
    step *= 2;
    ({ min, max } = gridBounds(source, step));
  }
  const center = min.map((m) => m + LIMIT);
  const array = new Int16Array(source.length);
  for (let i = 0; i < source.length; i++) {
    array[i] = Math.round((source[i] as number) / step) - (center[i % 3] as number);
  }
  const position = new BufferAttribute(array, 3, true);
  // Variants have geometries of their own that share the attributes (see `shareGeometry`).
  for (const target of new Set([geometry, ...meshes.map((m) => m.geometry)])) {
    target.setAttribute('position', position);
  }
  adoptPackedPositions(geometry, { step, center }, meshes);
  return step;
}

/** Per-axis minimum and maximum grid coordinates of `source` on a grid of `step`. */
function gridBounds(source: Float32Array, step: number): { min: number[]; max: number[] } {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < source.length; i++) {
    const k = Math.round((source[i] as number) / step);
    const c = i % 3;
    if (k < (min[c] as number)) min[c] = k;
    if (k > (max[c] as number)) max[c] = k;
  }
  return { min, max };
}

/**
 * Takes the normalized Int16 positions of `geometry` (and of the variants in `meshes`) as
 * coordinates on `grid`: gives each mesh the matrix that maps them back (a uniform scale and a
 * translation, so normals are unchanged) and maps the bounding volumes into their space.
 * Without packing (see {@link setPositionPacking}) the positions become Float32 instead.
 */
export function adoptPackedPositions(
  geometry: BufferGeometry,
  grid: PackedGrid,
  meshes: Mesh[],
): void {
  if (!packing) {
    const array = unpack(geometry.getAttribute('position').array, grid);
    const position = new BufferAttribute(array, 3);
    for (const target of new Set([geometry, ...meshes.map((m) => m.geometry)])) {
      target.setAttribute('position', position);
    }
    return;
  }
  const { step, center } = grid;
  const scale = step * LIMIT;
  const offset = new Vector3(center[0], center[1], center[2]).multiplyScalar(step);
  const matrix = new Matrix4().makeScale(scale, scale, scale).setPosition(offset);
  const inverse = matrix.clone().invert();
  for (const target of new Set([geometry, ...meshes.map((m) => m.geometry)])) {
    target.boundingBox?.applyMatrix4(inverse);
    target.boundingSphere?.applyMatrix4(inverse);
    packed.set(target, grid);
  }
  for (const mesh of meshes) {
    mesh.matrix.copy(matrix);
    mesh.matrixWorldNeedsUpdate = true;
  }
}

/**
 * The positions of a proxy geometry as Float32 in the proxy's space and their grid step
 * (`null` when they were not packed): exactly the grid values they were packed from.
 */
export function unpackedPositions(
  geometry: BufferGeometry,
): { array: Float32Array; step: number } | null {
  const grid = packed.get(geometry);
  if (!grid) return null;
  return { array: unpack(geometry.getAttribute('position').array, grid), step: grid.step };
}

/** The Float32 values of the grid coordinates `q`. */
function unpack(q: ArrayLike<number>, { step, center }: PackedGrid): Float32Array {
  const array = new Float32Array(q.length);
  for (let i = 0; i < q.length; i++) {
    array[i] = ((q[i] as number) + (center[i % 3] as number)) * step;
  }
  return array;
}
