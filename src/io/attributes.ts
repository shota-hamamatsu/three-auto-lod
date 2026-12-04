import { BufferAttribute, Float16BufferAttribute } from 'three';
import type { BufferGeometry, InterleavedBufferAttribute } from 'three';
import type { TypedArray, WeldedAttribute } from '../simplify/prepareCore.js';
import type { ArrayRef, ContainerReader, ContainerWriter } from './container.js';

/** A vertex attribute in exported data. */
export interface AttributeData {
  name: string;
  array: ArrayRef;
  itemSize: number;
  normalized: boolean;
  float16: boolean;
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
    const data: AttributeData = {
      name,
      array: 0,
      itemSize: a.itemSize,
      normalized: a.normalized,
      float16: (a as { isFloat16BufferAttribute?: boolean }).isFloat16BufferAttribute === true,
    };
    const array = a.array;
    const step =
      array instanceof Float32Array && !data.float16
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

/** Reads (and dequantizes) exported attributes as {@link WeldedAttribute}s (plain arrays). */
export function readAttributes(
  reader: ContainerReader<unknown>,
  data: readonly AttributeData[],
): Record<string, WeldedAttribute> {
  const attributes: Record<string, WeldedAttribute> = {};
  for (const a of data) {
    let array: TypedArray;
    if (a.grid) {
      const q = reader.get(a.array, true);
      if (!(q instanceof Uint32Array) || a.grid.origin.length !== a.itemSize) {
        throw new Error('Corrupt three-auto-lod data (bad quantized attribute).');
      }
      array = fromGrid(q, a.itemSize, a.grid.origin, a.grid.step);
      readGrids.set(array, a.grid.step);
    } else {
      array = reader.get(a.array);
    }
    attributes[a.name] = {
      array,
      itemSize: a.itemSize,
      normalized: a.normalized,
      float16: a.float16,
    };
  }
  return attributes;
}

/** Values of grid coordinates (see {@link quantizeToGrid}). */
function fromGrid(q: Uint32Array, itemSize: number, origin: number[], step: number): Float32Array {
  const values = new Float32Array(q.length);
  const [o0 = 0, o1 = 0, o2 = 0] = origin;
  if (itemSize === 3) {
    for (let i = 0; i < q.length; i += 3) {
      values[i] = (o0 + (q[i] as number)) * step;
      values[i + 1] = (o1 + (q[i + 1] as number)) * step;
      values[i + 2] = (o2 + (q[i + 2] as number)) * step;
    }
  } else if (itemSize === 2) {
    for (let i = 0; i < q.length; i += 2) {
      values[i] = (o0 + (q[i] as number)) * step;
      values[i + 1] = (o1 + (q[i + 1] as number)) * step;
    }
  } else {
    for (let i = 0; i < q.length; i++) {
      values[i] = ((origin[i % itemSize] as number) + (q[i] as number)) * step;
    }
  }
  return values;
}

/** Wraps a plain attribute in a `BufferAttribute` (no copy). */
export function toBufferAttribute(a: WeldedAttribute): BufferAttribute {
  return a.float16
    ? new Float16BufferAttribute(a.array as Uint16Array, a.itemSize, a.normalized)
    : new BufferAttribute(a.array, a.itemSize, a.normalized);
}

/** Reads an index array, checking its type. */
export function readIndex(
  reader: ContainerReader<unknown>,
  ref: ArrayRef,
): Uint16Array | Uint32Array {
  const array = reader.get(ref);
  if (!(array instanceof Uint16Array || array instanceof Uint32Array)) {
    throw new Error('Corrupt three-auto-lod data (index is not Uint16 / Uint32).');
  }
  return array;
}
