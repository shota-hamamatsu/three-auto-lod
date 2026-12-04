// Binary container for exported LoD / HLOD data: a JSON header plus typed arrays.
//
// Layout (little endian):
//   magic "TALD" | u32 format version | u32 JSON byte length | JSON (UTF-8, padded to 8 bytes)
//   | array data (in order; each array starts at a multiple of 8 bytes from the start of the data)
// The JSON refers to arrays by their position in `arrays` (see ArrayRef). Since version 3,
// arrays may be compressed with the meshoptimizer vertex / index codecs (see ArrayEntry).

import { MeshoptDecoder } from 'meshoptimizer/decoder';
import { MeshoptEncoder } from 'meshoptimizer/encoder';
import type { TypedArray } from '../simplify/prepareCore.js';

const MAGIC = 0x444c4154; // "TALD"
/** Bumped on incompatible changes; older data is rejected with a clear error. */
export const FORMAT_VERSION = 3;

const ARRAY_TYPES = {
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
type ArrayTypeName = keyof typeof ARRAY_TYPES;

/** Index of an array in the container. */
export type ArrayRef = number;

/**
 * How an array is stored:
 * - `'raw'`: as is.
 * - `{ vertex: n }`: meshoptimizer vertex codec with `n`-byte elements (lossless; `n` must
 *   be a multiple of 4 up to 256, otherwise the array is stored raw).
 * - `'index'`: meshoptimizer index sequence codec (Uint16 / Uint32 indices, exact).
 * - `'triangles'`: meshoptimizer index buffer codec (a triangle list of Uint16 / Uint32
 *   indices). Compresses better than `'index'`, but may rotate the vertices of a triangle
 *   (keeping its winding), which changes the provoking vertex of `flat` varyings.
 *
 * An encoded array that would not be smaller is stored raw.
 */
export type ArrayEncoding = 'raw' | 'index' | 'triangles' | { vertex: number };

type Codec = 'vertex' | 'index' | 'triangles';

interface ArrayEntry {
  type: ArrayTypeName;
  /** Element count of the (decoded) array. */
  length: number;
  /** Stored byte length (absent for raw arrays: `length` times the element size). */
  byteLength?: number;
  codec?: Codec;
  /** Element size in bytes of the vertex codec. */
  stride?: number;
}

interface Header<T> {
  kind: string;
  arrays: ArrayEntry[];
  body: T;
}

/** Collects typed arrays while the JSON body is being built. */
export class ContainerWriter {
  private readonly arrays: { array: TypedArray; encoding: ArrayEncoding }[] = [];
  private readonly refs = new Map<TypedArray, ArrayRef>();

  /** Adds an array (once per array object) and returns its reference. */
  add(array: TypedArray, encoding: ArrayEncoding = 'raw'): ArrayRef {
    let ref = this.refs.get(array);
    if (ref === undefined) {
      ref = this.arrays.length;
      this.arrays.push({ array, encoding });
      this.refs.set(array, ref);
    }
    return ref;
  }

  /**
   * Encodes the arrays and writes the container. `slice` is awaited between arrays (to
   * yield to the event loop and check for an abort).
   */
  async finish<T>(kind: string, body: T, slice?: () => Promise<void>): Promise<ArrayBuffer> {
    await MeshoptEncoder.ready;
    const entries: ArrayEntry[] = [];
    const chunks: Uint8Array[] = [];
    const offsets: number[] = [];
    let dataLength = 0;
    for (const { array, encoding } of this.arrays) {
      const { bytes, codec, stride } = encode(array, encoding);
      const entry: ArrayEntry = { type: typeName(array), length: array.length };
      offsets.push(dataLength);
      if (codec) {
        entry.codec = codec;
        entry.byteLength = bytes.byteLength;
        if (stride) entry.stride = stride;
      }
      entries.push(entry);
      chunks.push(bytes);
      dataLength = align8(dataLength + bytes.byteLength);
      await slice?.();
    }
    const header: Header<T> = { kind, arrays: entries, body };
    const json = new TextEncoder().encode(JSON.stringify(header));
    await slice?.();
    const headerLength = align8(12 + json.byteLength);

    const buffer = new ArrayBuffer(headerLength + dataLength);
    const view = new DataView(buffer);
    view.setUint32(0, MAGIC, true);
    view.setUint32(4, FORMAT_VERSION, true);
    view.setUint32(8, json.byteLength, true);
    const bytes = new Uint8Array(buffer);
    bytes.set(json, 12);
    for (const [i, chunk] of chunks.entries()) {
      bytes.set(chunk, headerLength + (offsets[i] as number));
      await slice?.();
    }
    return buffer;
  }
}

/**
 * Reads a container written by {@link ContainerWriter}. Raw arrays are views into the data;
 * encoded arrays are decoded into new arrays on each {@link get}.
 */
export class ContainerReader<T> {
  readonly body: T;
  private readonly buffer: ArrayBuffer;
  private readonly dataStart: number;
  private readonly entries: ArrayEntry[];
  /** Byte offset of each array from the start of the array data. */
  private readonly offsets: number[];
  /** Reused by temporary {@link get}s. */
  private scratch = new ArrayBuffer(0);

  /** Reads the header of `data` (after the meshoptimizer decoder is ready). */
  static async open<T>(
    data: ArrayBuffer | ArrayBufferView,
    kind: string,
  ): Promise<ContainerReader<T>> {
    const reader = new ContainerReader<T>(data, kind);
    await MeshoptDecoder.ready;
    return reader;
  }

  private constructor(data: ArrayBuffer | ArrayBufferView, kind: string) {
    const buffer =
      data instanceof ArrayBuffer
        ? data
        : (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
    if (buffer.byteLength < 12) throw new Error('Not three-auto-lod data (too short).');
    const view = new DataView(buffer);
    if (view.getUint32(0, true) !== MAGIC) throw new Error('Not three-auto-lod data.');
    const version = view.getUint32(4, true);
    if (version !== FORMAT_VERSION) {
      throw new Error(
        `Unsupported three-auto-lod data version ${version} (expected ${FORMAT_VERSION}). ` +
          'Build the LoD again and re-export it.',
      );
    }
    const jsonLength = view.getUint32(8, true);
    const json = new TextDecoder().decode(new Uint8Array(buffer, 12, jsonLength));
    const header = JSON.parse(json) as Header<T>;
    if (header.kind !== kind) {
      throw new Error(`Expected three-auto-lod ${kind} data, got ${header.kind}.`);
    }
    this.buffer = buffer;
    this.dataStart = align8(12 + jsonLength);
    this.entries = header.arrays;
    this.offsets = [];
    let offset = 0;
    for (const entry of this.entries) {
      this.offsets.push(offset);
      const Ctor = ARRAY_TYPES[entry.type] as (typeof ARRAY_TYPES)[ArrayTypeName] | undefined;
      offset = align8(offset + (entry.byteLength ?? entry.length * (Ctor?.BYTES_PER_ELEMENT ?? 0)));
    }
    if (this.dataStart + offset > buffer.byteLength) {
      throw new Error('Corrupt three-auto-lod data (truncated).');
    }
    this.body = header.body;
  }

  /**
   * The array `ref`. With `temporary`, an encoded array is decoded into a buffer that this
   * reader reuses: the result is only valid until the next temporary `get`.
   */
  get(ref: ArrayRef, temporary = false): TypedArray {
    const entry = this.entries[ref];
    const Ctor = entry && ARRAY_TYPES[entry.type];
    if (!entry || !Ctor) throw new Error(`Corrupt three-auto-lod data (missing array ${ref}).`);
    const start = this.dataStart + (this.offsets[ref] as number);
    if (!entry.codec) return new Ctor(this.buffer, start, entry.length);

    const byteLength = entry.length * Ctor.BYTES_PER_ELEMENT;
    let target: TypedArray;
    if (temporary) {
      if (this.scratch.byteLength < byteLength) {
        this.scratch = new ArrayBuffer(Math.max(byteLength, this.scratch.byteLength * 2));
      }
      target = new Ctor(this.scratch, 0, entry.length);
    } else {
      target = new Ctor(entry.length);
    }
    const bytes = new Uint8Array(target.buffer, 0, byteLength);
    const source = new Uint8Array(this.buffer, start, entry.byteLength ?? 0);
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
}

function encode(
  array: TypedArray,
  encoding: ArrayEncoding,
): { bytes: Uint8Array; codec?: Codec; stride?: number } {
  const raw = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
  let encoded: Uint8Array | null = null;
  if (array.length === 0 || encoding === 'raw') {
    // Stored as is.
  } else if (encoding === 'index' || encoding === 'triangles') {
    const size = array.BYTES_PER_ELEMENT;
    const integer = array instanceof Uint16Array || array instanceof Uint32Array;
    if (integer && encoding === 'triangles' && array.length % 3 === 0) {
      encoded = MeshoptEncoder.encodeIndexBuffer(raw, array.length, size);
      if (encoded.byteLength < raw.byteLength) return { bytes: encoded, codec: 'triangles' };
    } else if (integer) {
      encoded = MeshoptEncoder.encodeIndexSequence(raw, array.length, size);
    }
  } else {
    const stride = encoding.vertex;
    if (stride % 4 === 0 && stride > 0 && stride <= 256 && raw.byteLength % stride === 0) {
      encoded = MeshoptEncoder.encodeVertexBuffer(raw, raw.byteLength / stride, stride);
      if (encoded.byteLength < raw.byteLength) return { bytes: encoded, codec: 'vertex', stride };
    }
    return { bytes: raw };
  }
  if (encoded && encoded.byteLength < raw.byteLength) return { bytes: encoded, codec: 'index' };
  return { bytes: raw };
}

function typeName(array: TypedArray): ArrayTypeName {
  const name = array.constructor.name;
  if (!(name in ARRAY_TYPES)) throw new Error(`Cannot export ${name}.`);
  return name as ArrayTypeName;
}

function align8(n: number): number {
  return Math.ceil(n / 8) * 8;
}
