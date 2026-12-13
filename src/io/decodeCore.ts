// Decoding of saved arrays (see container.ts). Runs in workers too: must not import three.js.

import { MeshoptDecoder } from 'meshoptimizer/decoder';
import type { TypedArray } from '../simplify/prepareCore.js';

/** @internal */
export const ARRAY_TYPES = {
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
} as const;
/** @internal */
export type ArrayTypeName = keyof typeof ARRAY_TYPES;

/** @internal */
export type Codec = 'vertex' | 'index' | 'triangles';

/** How one array is stored in a container. @internal */
export interface ArrayEntry {
  type: ArrayTypeName;
  /** Element count of the (decoded) array. */
  length: number;
  /** Stored byte length (absent for raw arrays: `length` times the element size). */
  byteLength?: number;
  codec?: Codec;
  /** Element size in bytes of the vertex codec. */
  stride?: number;
}

/**
 * Float attribute stored on a grid: Uint32 grid coordinates `q`, the value of component `c`
 * is `(origin[c] + q) * step`. @internal
 */
export interface GridSpec {
  itemSize: number;
  origin: number[];
  step: number;
  /**
   * Return the coordinates as Int16 `q - PACKED_OFFSET` (positions packed around
   * `origin + PACKED_OFFSET`) when every one fits, instead of their Float32 values.
   */
  packed?: boolean;
}

/** Offset of packed grid coordinates (see {@link GridSpec.packed}). @internal */
export const PACKED_OFFSET = 32767;

/** Waits until the meshoptimizer decoder can be used. @internal */
export function decoderReady(): Promise<void> {
  return MeshoptDecoder.ready;
}

/** Byte length of an array as stored. @internal */
export function storedByteLength(entry: ArrayEntry): number {
  const Ctor = ARRAY_TYPES[entry.type] as (typeof ARRAY_TYPES)[ArrayTypeName] | undefined;
  return entry.byteLength ?? entry.length * (Ctor?.BYTES_PER_ELEMENT ?? 0);
}

/**
 * Decodes one array. `source` holds its stored bytes. A raw array is returned as a view of
 * `source` (no copy) unless `copy` is set. An encoded array is decoded into `target` when
 * given (which must be large enough), otherwise into a new array. Needs
 * {@link decoderReady}. @internal
 */
export function decodeArray(
  entry: ArrayEntry,
  source: Uint8Array,
  ref: number,
  options: { target?: ArrayBuffer; copy?: boolean } = {},
): TypedArray {
  const Ctor = ARRAY_TYPES[entry.type] as (typeof ARRAY_TYPES)[ArrayTypeName] | undefined;
  if (!Ctor) throw new Error(`Corrupt three-auto-lod data (missing array ${ref}).`);
  if (!entry.codec) {
    const view = new Ctor(source.buffer as ArrayBuffer, source.byteOffset, entry.length);
    return options.copy ? view.slice() : view;
  }
  const target = options.target
    ? new Ctor(options.target, 0, entry.length)
    : new Ctor(entry.length);
  const bytes = new Uint8Array(target.buffer, 0, entry.length * Ctor.BYTES_PER_ELEMENT);
  try {
    if (entry.codec === 'index') {
      MeshoptDecoder.decodeIndexSequence(bytes, entry.length, Ctor.BYTES_PER_ELEMENT, source);
    } else if (entry.codec === 'triangles') {
      MeshoptDecoder.decodeIndexBuffer(bytes, entry.length, Ctor.BYTES_PER_ELEMENT, source);
    } else {
      const stride = entry.stride ?? 0;
      MeshoptDecoder.decodeVertexBuffer(bytes, bytes.byteLength / stride, stride, source);
    }
  } catch (error) {
    throw new Error(`Corrupt three-auto-lod data (array ${ref} cannot be decoded).`, {
      cause: error,
    });
  }
  return target;
}

/** Values of grid coordinates (see {@link GridSpec}). @internal */
export function fromGrid(q: TypedArray, grid: GridSpec): Float32Array {
  const { itemSize, origin, step } = grid;
  if (!(q instanceof Uint32Array) || origin.length !== itemSize) {
    throw new Error('Corrupt three-auto-lod data (bad quantized attribute).');
  }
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

/**
 * Grid coordinates as Int16 around `origin + PACKED_OFFSET`, or `null` when some do not fit.
 * @internal
 */
export function packedFromGrid(q: TypedArray): Int16Array | null {
  if (!(q instanceof Uint32Array)) {
    throw new Error('Corrupt three-auto-lod data (bad quantized attribute).');
  }
  const out = new Int16Array(q.length);
  for (let i = 0; i < q.length; i++) {
    const v = q[i] as number;
    if (v > 2 * PACKED_OFFSET) return null;
    out[i] = v - PACKED_OFFSET;
  }
  return out;
}

/** Decodes grid coordinates as {@link GridSpec} asks. @internal */
export function readGrid(q: TypedArray, grid: GridSpec): Float32Array | Int16Array {
  return (grid.packed === true ? packedFromGrid(q) : null) ?? fromGrid(q, grid);
}

/** One array of a {@link decodeArrays} batch. @internal */
export interface EncodedArray {
  /** Reference of the array in its container (for error messages and results). */
  ref: number;
  entry: ArrayEntry;
  /** Offset of its stored bytes in the batch's buffer. */
  byteOffset: number;
  /** Dequantize the decoded grid coordinates to Float32. */
  grid?: GridSpec;
}

/**
 * Decodes a batch of arrays whose stored bytes are in `data` (in a worker, or on the main
 * thread as a fallback). Every result owns its buffer (none is a view of `data`), so it
 * can be transferred. Needs {@link decoderReady}. @internal
 */
export function decodeArrays(data: ArrayBuffer, arrays: readonly EncodedArray[]): TypedArray[] {
  let scratch = new ArrayBuffer(0);
  return arrays.map(({ ref, entry, byteOffset, grid }) => {
    const source = new Uint8Array(data, byteOffset, storedByteLength(entry));
    if (!grid) return decodeArray(entry, source, ref, { copy: true });
    const byteLength = entry.length * 4;
    if (scratch.byteLength < byteLength) {
      scratch = new ArrayBuffer(Math.max(byteLength, scratch.byteLength * 2));
    }
    const q = decodeArray(entry, source, ref, entry.codec ? { target: scratch } : {});
    return readGrid(q, grid);
  });
}
