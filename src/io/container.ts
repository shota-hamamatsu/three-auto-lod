// Binary container for exported LoD / HLOD data: a JSON header plus typed arrays.
//
// Layout (little endian):
//   magic "TALD" | u32 format version | u32 JSON byte length | JSON (UTF-8, padded to 8 bytes)
//   | array data (each array starts at a multiple of 8 bytes from the start of the data)
// The JSON refers to arrays by their position in `arrays` (see ArrayRef).

import type { TypedArray } from '../simplify/prepareCore.js';

const MAGIC = 0x444c4154; // "TALD"
/** Bumped on incompatible changes; older data is rejected with a clear error. */
export const FORMAT_VERSION = 1;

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

interface ArrayEntry {
  type: ArrayTypeName;
  /** Byte offset from the start of the array data. */
  offset: number;
  length: number;
}

interface Header<T> {
  kind: string;
  arrays: ArrayEntry[];
  body: T;
}

/** Collects typed arrays while the JSON body is being built. */
export class ContainerWriter {
  private readonly arrays: TypedArray[] = [];
  private readonly refs = new Map<TypedArray, ArrayRef>();

  /** Adds an array (once per array object) and returns its reference. */
  add(array: TypedArray): ArrayRef {
    let ref = this.refs.get(array);
    if (ref === undefined) {
      ref = this.arrays.length;
      this.arrays.push(array);
      this.refs.set(array, ref);
    }
    return ref;
  }

  finish<T>(kind: string, body: T): ArrayBuffer {
    const entries: ArrayEntry[] = [];
    let dataLength = 0;
    for (const array of this.arrays) {
      entries.push({ type: typeName(array), offset: dataLength, length: array.length });
      dataLength = align8(dataLength + array.byteLength);
    }
    const header: Header<T> = { kind, arrays: entries, body };
    const json = new TextEncoder().encode(JSON.stringify(header));
    const headerLength = align8(12 + json.byteLength);

    const buffer = new ArrayBuffer(headerLength + dataLength);
    const view = new DataView(buffer);
    view.setUint32(0, MAGIC, true);
    view.setUint32(4, FORMAT_VERSION, true);
    view.setUint32(8, json.byteLength, true);
    const bytes = new Uint8Array(buffer);
    bytes.set(json, 12);
    this.arrays.forEach((array, i) => {
      const source = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      bytes.set(source, headerLength + (entries[i] as ArrayEntry).offset);
    });
    return buffer;
  }
}

/** Reads a container written by {@link ContainerWriter}. Arrays are views into `data`. */
export class ContainerReader<T> {
  readonly body: T;
  private readonly arrays: TypedArray[];

  constructor(data: ArrayBuffer | ArrayBufferView, kind: string) {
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
    const dataStart = align8(12 + jsonLength);
    this.arrays = header.arrays.map(({ type, offset, length }) => {
      const Ctor = ARRAY_TYPES[type];
      return new Ctor(buffer, dataStart + offset, length);
    });
    this.body = header.body;
  }

  get(ref: ArrayRef): TypedArray {
    const array = this.arrays[ref];
    if (!array) throw new Error(`Corrupt three-auto-lod data (missing array ${ref}).`);
    return array;
  }
}

function typeName(array: TypedArray): ArrayTypeName {
  const name = array.constructor.name;
  if (!(name in ARRAY_TYPES)) throw new Error(`Cannot export ${name}.`);
  return name as ArrayTypeName;
}

function align8(n: number): number {
  return Math.ceil(n / 8) * 8;
}
