// Binary container for exported LoD / HLOD data: a JSON header plus typed arrays.
//
// Layout (little endian):
//   magic "TALD" | u32 format version | u32 JSON byte length | u32 array count
//   | array table (3 x u32 per array, see TABLE_WORDS) | JSON (UTF-8) | padding to 8 bytes
//   | array data (in order; each array starts at a multiple of 8 bytes from the start of the data)
// The JSON refers to arrays by their position in the table (see ArrayRef). Since version 3,
// arrays may be compressed with the meshoptimizer vertex / index codecs (see ArrayEntry).
// Since version 5 the table is binary (as JSON it took a third of the header and of its parsing).
// Since version 6 long lists (HLOD nodes) are JSON chunks stored as arrays (see jsonChunks.ts).

import { MeshoptEncoder } from 'meshoptimizer/encoder';
import type { TypedArray } from '../simplify/prepareCore.js';
import {
  ARRAY_TYPES,
  decodeArray,
  decoderReady,
  type ArrayEntry,
  type ArrayTypeName,
  type Codec,
} from './decodeCore.js';

const MAGIC = 0x444c4154; // "TALD"
/** Bumped on incompatible changes; older data is rejected with a clear error. */
export const FORMAT_VERSION = 6;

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

interface Header<T> {
  kind: string;
  body: T;
}

/** Bytes before the array table. */
const PREFIX_BYTES = 16;
/**
 * u32 words per array in the table: type and codec (`type | codec << 8 | stride << 16`, see
 * TYPE_NAMES / CODECS), element count, stored byte length.
 */
const TABLE_WORDS = 3;
const TYPE_NAMES = Object.keys(ARRAY_TYPES) as ArrayTypeName[];
const CODECS: (Codec | undefined)[] = [undefined, 'vertex', 'index', 'triangles'];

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
    const count = this.arrays.length;
    const table = new DataView(new ArrayBuffer(count * TABLE_WORDS * 4));
    const chunks: Uint8Array[] = [];
    const offsets: number[] = [];
    let dataLength = 0;
    for (const [i, { array, encoding }] of this.arrays.entries()) {
      const { bytes, codec, stride } = encode(array, encoding);
      const at = i * TABLE_WORDS * 4;
      const word =
        TYPE_NAMES.indexOf(typeName(array)) | (CODECS.indexOf(codec) << 8) | ((stride ?? 0) << 16);
      table.setUint32(at, word, true);
      table.setUint32(at + 4, array.length, true);
      table.setUint32(at + 8, bytes.byteLength, true);
      offsets.push(dataLength);
      chunks.push(bytes);
      dataLength = align8(dataLength + bytes.byteLength);
      await slice?.();
    }
    const header: Header<T> = { kind, body };
    const json = new TextEncoder().encode(JSON.stringify(header));
    await slice?.();
    const jsonStart = PREFIX_BYTES + table.byteLength;
    const headerLength = align8(jsonStart + json.byteLength);

    const buffer = new ArrayBuffer(headerLength + dataLength);
    const view = new DataView(buffer);
    view.setUint32(0, MAGIC, true);
    view.setUint32(4, FORMAT_VERSION, true);
    view.setUint32(8, json.byteLength, true);
    view.setUint32(12, count, true);
    const bytes = new Uint8Array(buffer);
    bytes.set(new Uint8Array(table.buffer), PREFIX_BYTES);
    bytes.set(json, jsonStart);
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
  /** The whole container (do not modify). */
  readonly buffer: ArrayBuffer;
  private readonly dataStart: number;
  /** The array table (TABLE_WORDS per array). */
  private readonly table: Uint32Array;
  /** Byte offset of each array from the start of the array data. */
  private readonly offsets: Float64Array;
  /** Reused by temporary {@link get}s. */
  private scratch = new ArrayBuffer(0);

  /** Reads the header of `data` (after the meshoptimizer decoder is ready). */
  static async open<T>(
    data: ArrayBuffer | ArrayBufferView,
    kind: string,
  ): Promise<ContainerReader<T>> {
    const reader = new ContainerReader<T>(data, kind);
    await decoderReady();
    return reader;
  }

  private constructor(data: ArrayBuffer | ArrayBufferView, kind: string) {
    const buffer =
      data instanceof ArrayBuffer
        ? data
        : (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
    if (buffer.byteLength < PREFIX_BYTES) throw new Error('Not three-auto-lod data (too short).');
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
    const count = view.getUint32(12, true);
    const jsonStart = PREFIX_BYTES + count * TABLE_WORDS * 4;
    if (jsonStart + jsonLength > buffer.byteLength) {
      throw new Error('Corrupt three-auto-lod data (truncated).');
    }
    const json = new TextDecoder().decode(new Uint8Array(buffer, jsonStart, jsonLength));
    const header = JSON.parse(json) as Header<T>;
    if (header.kind !== kind) {
      throw new Error(`Expected three-auto-lod ${kind} data, got ${header.kind}.`);
    }
    this.buffer = buffer;
    this.dataStart = align8(jsonStart + jsonLength);
    this.table = new Uint32Array(count * TABLE_WORDS);
    this.offsets = new Float64Array(count);
    let offset = 0;
    for (let i = 0; i < this.table.length; i++) {
      this.table[i] = view.getUint32(PREFIX_BYTES + i * 4, true);
      if (i % TABLE_WORDS !== TABLE_WORDS - 1) continue;
      const ref = (i - TABLE_WORDS + 1) / TABLE_WORDS;
      this.offsets[ref] = offset;
      offset = align8(offset + (this.table[i] as number));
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
    const { entry, byteOffset, byteLength } = this.stored(ref);
    const source = new Uint8Array(this.buffer, byteOffset, byteLength);
    if (!temporary || !entry.codec) return decodeArray(entry, source, ref);
    const size = entry.length * ARRAY_TYPES[entry.type].BYTES_PER_ELEMENT;
    if (this.scratch.byteLength < size) {
      this.scratch = new ArrayBuffer(Math.max(size, this.scratch.byteLength * 2));
    }
    return decodeArray(entry, source, ref, { target: this.scratch });
  }

  /** How the array `ref` is stored, and where (byte offset in {@link buffer}). */
  stored(ref: ArrayRef): { entry: ArrayEntry; byteOffset: number; byteLength: number } {
    const at = ref * TABLE_WORDS;
    const word = Number.isInteger(ref) && ref >= 0 ? this.table[at] : undefined;
    const type = word === undefined ? undefined : TYPE_NAMES[word & 0xff];
    const codecIndex = ((word ?? 0) >> 8) & 0xff;
    const length = this.table[at + 1] as number;
    const byteLength = this.table[at + 2] as number;
    const codec = CODECS[codecIndex];
    if (
      word === undefined ||
      !type ||
      codecIndex >= CODECS.length ||
      (!codec && byteLength !== length * ARRAY_TYPES[type].BYTES_PER_ELEMENT)
    ) {
      throw new Error(`Corrupt three-auto-lod data (missing array ${ref}).`);
    }
    const entry: ArrayEntry = { type, length };
    if (codec) {
      entry.codec = codec;
      entry.byteLength = byteLength;
      if (word >>> 16) entry.stride = word >>> 16;
    }
    return { entry, byteOffset: this.dataStart + (this.offsets[ref] as number), byteLength };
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
