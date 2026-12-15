import type { BufferAttribute, BufferGeometry, InterleavedBufferAttribute } from 'three';
import type { TypedArray, WeldedAttribute } from '../simplify/prepareCore.js';
import type { ArrayRef, ContainerReader, ContainerWriter } from './container.js';
import { PACKED_OFFSET, readGrid, type GridSpec } from './decodeCore.js';

/** A vertex attribute in exported data. */
export interface AttributeData {
  name: string;
  array: ArrayRef;
  itemSize: number;
  /** Written only when true (most attributes are not: keeps the header small). */
  normalized?: true;
  /** Written only when true. */
  float16?: true;
  /**
   * Float attribute stored on a grid (lossy): `array` holds Uint32 grid coordinates `q`
   * and the value of component `c` is `(origin[c] + q) * step`.
   */
  grid?: { origin: number[]; step: number };
}

/**
 * Grid step of a Float32 attribute to store it lossily (see {@link quantizeToGrid}), or
 * `null` to store it as is.
 */
export type GridStep = (name: string, array: Float32Array) => number | null;

/** Grid steps of arrays read with {@link readAttributes}, reused when they are exported again. */
const readGrids = new WeakMap<object, number>();

/** Grids of positions read packed by {@link readAttributes}. */
const packedGrids = new WeakMap<object, { step: number; center: number[] }>();

/**
 * The grid of positions that {@link readAttributes} read as packed Int16: the value of `q` is
 * `(q + center[c]) * step`.
 */
export function packedGridOf(array: object): { step: number; center: number[] } | undefined {
  return packedGrids.get(array);
}

/**
 * Exports the (non-interleaved) attributes of a geometry, compressed with the meshoptimizer
 * vertex codec. With `gridStep`, Float32 attributes are quantized to a grid first.
 */
export function writeAttributes(
  writer: ContainerWriter,
  geometry: BufferGeometry,
  gridStep?: GridStep,
): AttributeData[] {
  return Object.entries(geometry.attributes).map(([name, attribute]) => {
    if ((attribute as Partial<InterleavedBufferAttribute>).isInterleavedBufferAttribute) {
      throw new Error(`Cannot export the interleaved attribute "${name}".`);
    }
    const a = attribute as BufferAttribute;
    const float16 = (a as { isFloat16BufferAttribute?: boolean }).isFloat16BufferAttribute === true;
    const data: AttributeData = { name, array: 0, itemSize: a.itemSize };
    if (a.normalized) data.normalized = true;
    if (float16) data.float16 = true;
    const array = a.array;
    const step =
      array instanceof Float32Array && !float16
        ? (readGrids.get(array) ?? gridStep?.(name, array) ?? null)
        : null;
    const grid = step !== null ? quantizeToGrid(array as Float32Array, a.itemSize, step) : null;
    if (grid && step !== null) {
      data.array = writer.add(grid.q, { vertex: a.itemSize * 4 });
      data.grid = { origin: grid.origin, step };
    } else {
      data.array = writer.add(array, { vertex: a.itemSize * array.BYTES_PER_ELEMENT });
    }
    return data;
  });
}

/**
 * Rounds each value to the nearest multiple of `step` (a power of two). The multiples are
 * stored relative to the smallest one of each component, as Uint32. Equal values give equal
 * results in every array (the grid does not depend on the array), so positions that meet
 * between proxies stay equal. Returns `null` for non-finite values.
 */
export function quantizeToGrid(
  array: Float32Array,
  itemSize: number,
  step: number,
): { q: Uint32Array; origin: number[] } | null {
  const origin: number[] = new Array<number>(itemSize).fill(Infinity);
  const max: number[] = new Array<number>(itemSize).fill(-Infinity);
  for (let i = 0; i < array.length; i++) {
    const k = Math.round((array[i] as number) / step);
    if (!Number.isFinite(k)) return null;
    const c = i % itemSize;
    if (k < (origin[c] as number)) origin[c] = k;
    if (k > (max[c] as number)) max[c] = k;
  }
  if (origin.some((o, c) => (max[c] as number) - o > 0xffffffff)) return null;
  const q = new Uint32Array(array.length);
  for (let i = 0; i < array.length; i++) {
    q[i] = Math.round((array[i] as number) / step) - (origin[i % itemSize] as number);
  }
  return { q, origin: array.length ? origin : origin.fill(0) };
}

/**
 * Grid step for {@link quantizeToGrid}: the largest power of two not above `target`, but
 * at least 8 float32 ulps of the largest value (so that reading and quantizing again gives
 * the same grid coordinates).
 */
export function gridStepFor(target: number, array: Float32Array): number {
  let magnitude = 0;
  for (let i = 0; i < array.length; i++) {
    const v = Math.abs(array[i] as number);
    if (v > magnitude) magnitude = v;
  }
  const step = Math.max(target, magnitude * 2 ** -20, 2 ** -40);
  return 2 ** Math.floor(Math.log2(step));
}

/**
 * Reads (and dequantizes) exported attributes as {@link WeldedAttribute}s (plain arrays).
 * Arrays found in `decoded` (decoded and dequantized elsewhere, e.g. in a worker) are used
 * as they are.
 */
export function readAttributes(
  reader: ContainerReader<unknown>,
  data: readonly AttributeData[],
  decoded?: ReadonlyMap<ArrayRef, TypedArray>,
): Record<string, WeldedAttribute> {
  const attributes: Record<string, WeldedAttribute> = {};
  for (const a of data) {
    let array = decoded?.get(a.array);
    let normalized = a.normalized === true;
    if (a.grid) {
      array ??= readGrid(reader.get(a.array, true), gridSpecOf(a));
      if (array instanceof Int16Array) {
        const origin = a.grid.origin;
        packedGrids.set(array, { step: a.grid.step, center: origin.map((o) => o + PACKED_OFFSET) });
        normalized = true;
      } else if (array instanceof Float32Array) {
        readGrids.set(array, a.grid.step);
      } else {
        throw new Error('Corrupt three-auto-lod data (bad quantized attribute).');
      }
    } else {
      array ??= reader.get(a.array);
    }
    attributes[a.name] = { array, itemSize: a.itemSize, normalized, float16: a.float16 === true };
  }
  return attributes;
}

/** How to decode a gridded attribute: positions packed as Int16 when they fit. */
export function gridSpecOf(a: AttributeData): GridSpec {
  const grid = a.grid ?? { origin: [], step: 1 };
  return {
    itemSize: a.itemSize,
    origin: grid.origin,
    step: grid.step,
    packed: a.name === 'position' && a.itemSize === 3,
  };
}

/** Reads an index array, checking its type. */
export function readIndex(
  reader: ContainerReader<unknown>,
  ref: ArrayRef,
  decoded?: ReadonlyMap<ArrayRef, TypedArray>,
): Uint16Array | Uint32Array {
  const array = decoded?.get(ref) ?? reader.get(ref);
  if (!(array instanceof Uint16Array || array instanceof Uint32Array)) {
    throw new Error('Corrupt three-auto-lod data (index is not Uint16 / Uint32).');
  }
  return array;
}
