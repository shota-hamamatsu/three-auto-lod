// Geometry preparation on plain typed arrays. Must not import three.js:
// this module runs inside the simplification worker.
import { fitIndices } from '../utils/indexArray.js';
import { probePoses, type Deformation } from './deformationCore.js';
import type { SimplifyInput, SimplifyRange } from './simplifyCore.js';

export type TypedArray =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array;

/**
 * A vertex attribute as stored in a three.js `BufferAttribute` / `InterleavedBufferAttribute`,
 * without the three.js classes. Values are read as `array[offset + i * stride + c]`.
 */
export interface RawAttribute {
  array: TypedArray;
  itemSize: number;
  normalized: boolean;
  /** Elements between consecutive vertices (`itemSize` unless interleaved). */
  stride: number;
  /** Element offset of the first component (0 unless interleaved). */
  offset: number;
  /** Number of vertices. */
  count: number;
  /** `true` for `Float16BufferAttribute` (half floats stored in a Uint16Array). */
  float16: boolean;
}

/** A `BufferGeometry` reduced to plain data that can be posted to a worker. */
export interface RawGeometry {
  /** The vertex attributes; morph attributes are listed too, under their `morphKey`. */
  attributes: Record<string, RawAttribute>;
  /** Whether morph positions are displacements (`BufferGeometry.morphTargetsRelative`). */
  morphTargetsRelative?: boolean;
  index: Uint8Array | Uint16Array | Uint32Array | null;
  groups: { start: number; count: number; materialIndex?: number | undefined }[];
  drawRange: { start: number; count: number };
}

/** A welded (de-interleaved) attribute, ready to be wrapped in a `BufferAttribute`. */
export interface WeldedAttribute {
  array: TypedArray;
  itemSize: number;
  normalized: boolean;
  float16: boolean;
}

export interface PrepareOptions {
  /**
   * Weight of vertex normals in the error metric. 0 disables normal-aware simplification.
   * @default 0.5
   */
  normalWeight?: number;
  /**
   * Weight of vertex colors (`color` attribute) in the error metric. 0 disables it.
   * @default 1
   */
  colorWeight?: number;
  /**
   * Weight in the error metric of how skinning and morph targets move the vertices, relative to
   * their positions. Higher values keep more detail around joints and where morph targets act.
   * 0 simplifies the unposed mesh alone, and level errors do not include poses either. No effect
   * on other meshes.
   * @default 0.5
   */
  deformationWeight?: number;
  /**
   * Positions (3 floats each) whose vertices must not move, e.g. where the mesh meets
   * neighbouring meshes that are simplified separately. Matched bit-exactly.
   */
  lockPositions?: Float32Array | null;
}

/** An index range with its material index. */
export interface PreparedRange extends SimplifyRange {
  materialIndex: number | undefined;
}

export interface PreparedArrays extends SimplifyInput {
  ranges: PreparedRange[];
  triangleCount: number;
  /** Vertex count of the geometry the indices refer to (after welding). */
  vertexCount: number;
  /**
   * Set when the input had no index and was welded: the level geometries must use these
   * attributes instead of the original ones.
   */
  welded: Record<string, WeldedAttribute> | null;
}

const DEFAULT_NORMAL_WEIGHT = 0.5;
const DEFAULT_COLOR_WEIGHT = 1;
const DEFAULT_DEFORMATION_WEIGHT = 0.5;

/**
 * Converts a raw geometry into simplifier input: welds non-indexed geometry
 * (vertices with bit-identical attributes are merged), decodes positions / normals / colors
 * into Float32 arrays, adds how vertices are deformed (skinning, morph targets), splits material groups into ranges and locks vertices shared by groups.
 */
export function prepareArrays(geometry: RawGeometry, options: PrepareOptions = {}): PreparedArrays {
  const position = geometry.attributes.position;
  if (!position || position.itemSize < 3) throw new Error('Geometry has no 3D position.');

  let attributes = geometry.attributes;
  let indices: Uint32Array;
  let welded: Record<string, WeldedAttribute> | null = null;
  let indexCount: number;

  if (geometry.index) {
    indices = Uint32Array.from(geometry.index);
    indexCount = indices.length;
  } else {
    const result = weld(geometry.attributes);
    indices = result.remap;
    indexCount = indices.length;
    welded = result.attributes;
    attributes = Object.fromEntries(
      Object.entries(welded).map(([name, a]) => [name, rawFromWelded(a)]),
    );
  }

  const weldedPosition = attributes.position as RawAttribute;
  const vertexCount = weldedPosition.count;
  const positions = decode(weldedPosition, 3);

  const normalWeight = options.normalWeight ?? DEFAULT_NORMAL_WEIGHT;
  const colorWeight = options.colorWeight ?? DEFAULT_COLOR_WEIGHT;
  const deformationWeight = options.deformationWeight ?? DEFAULT_DEFORMATION_WEIGHT;
  const streams: { data: Float32Array; components: number; weight: number }[] = [];
  if (attributes.normal && normalWeight > 0) {
    streams.push({ data: decode(attributes.normal, 3), components: 3, weight: normalWeight });
  }
  if (attributes.color && colorWeight > 0) {
    streams.push({ data: decode(attributes.color, 3), components: 3, weight: colorWeight });
  }
  const deformation: Deformation | null =
    deformationWeight > 0
      ? probePoses(attributes, positions, geometry.morphTargetsRelative === true, decode)
      : null;
  if (deformation) {
    // The simplifier measures positions relative to the size of the mesh.
    const weight = deformationWeight / (extentOf(positions) || 1);
    for (const data of deformation.streams) {
      streams.push({ data, components: 3, weight });
    }
  }
  const attributeStride = streams.reduce((sum, s) => sum + s.components, 0);
  const attributeData = new Float32Array(vertexCount * attributeStride);
  const attributeWeights: number[] = [];
  for (const { data, components, weight } of streams) {
    const offset = attributeWeights.length;
    for (let c = 0; c < components; c++) {
      attributeWeights.push(weight);
      for (let v = 0; v < vertexCount; v++) {
        attributeData[v * attributeStride + offset + c] = data[v * components + c] as number;
      }
    }
  }

  const drawStart = Math.max(0, geometry.drawRange.start);
  const drawEnd = Math.min(indexCount, drawStart + geometry.drawRange.count);
  const ranges = computeRanges(geometry.groups, drawStart, drawEnd);
  let vertexLock = ranges.length > 1 ? lockSharedVertices(indices, ranges, vertexCount) : null;
  if (options.lockPositions && options.lockPositions.length > 0) {
    const matching = lockMatchingVertices(positions, options.lockPositions);
    if (vertexLock) {
      for (let v = 0; v < vertexCount; v++) if (matching[v]) vertexLock[v] = 1;
    } else vertexLock = matching;
  }
  const triangleCount = ranges.reduce((sum, r) => sum + Math.floor(r.count / 3), 0);

  return {
    indices,
    positions,
    attributes: attributeData,
    attributeStride,
    attributeWeights,
    poses: deformation?.poses ?? [],
    vertexLock,
    ranges,
    triangleCount,
    vertexCount,
    welded,
  };
}

/** The longest side of the bounding box of `positions`. */
function extentOf(positions: Float32Array): number {
  let extent = 0;
  for (let c = 0; c < 3; c++) {
    let min = Infinity;
    let max = -Infinity;
    for (let i = c; i < positions.length; i += 3) {
      const value = positions[i] as number;
      if (value < min) min = value;
      if (value > max) max = value;
    }
    extent = Math.max(extent, max - min);
  }
  return extent;
}

/** Reads `components` values per vertex as Float32 (decoding normalized / half-float data). */
export function decode(attribute: RawAttribute, components: number): Float32Array {
  const { array, count, stride, offset, itemSize } = attribute;
  const out = new Float32Array(count * components);
  const n = Math.min(components, itemSize);
  const scale = attribute.normalized ? normalizationScale(array) : 0;
  const signed =
    array instanceof Int8Array || array instanceof Int16Array || array instanceof Int32Array;
  for (let i = 0; i < count; i++) {
    const base = offset + i * stride;
    for (let c = 0; c < n; c++) {
      let value = array[base + c] as number;
      if (attribute.float16) value = halfToFloat(value);
      else if (scale) value = signed ? Math.max(value / scale, -1) : value / scale;
      out[i * components + c] = value;
    }
  }
  return out;
}

function normalizationScale(array: TypedArray): number {
  if (array instanceof Uint8Array || array instanceof Uint8ClampedArray) return 255;
  if (array instanceof Int8Array) return 127;
  if (array instanceof Uint16Array) return 65535;
  if (array instanceof Int16Array) return 32767;
  if (array instanceof Uint32Array) return 4294967295;
  if (array instanceof Int32Array) return 2147483647;
  return 0;
}

const floatBits = new Float32Array(1);
const floatWords = new Uint32Array(floatBits.buffer);

/** The half float (bits) nearest to `value` (round half to even, like a GPU conversion). */
export function floatToHalf(value: number): number {
  floatBits[0] = value;
  const x = floatWords[0] as number;
  const sign = (x >>> 16) & 0x8000;
  const exponent = (x >>> 23) & 0xff;
  const mantissa = x & 0x7fffff;
  if (exponent === 0xff) return sign | 0x7c00 | (mantissa ? 0x200 : 0);
  const e = exponent - 112; // rebias 127 -> 15
  if (e >= 31) return sign | 0x7c00;
  // Subnormal halves keep (mantissa with its implicit 1) >> (14 - e); `shift` bits are rounded.
  const shift = e <= 0 ? 14 - e : 13;
  if (shift > 24) return sign;
  const bits = e <= 0 ? mantissa | 0x800000 : mantissa;
  let h = (e <= 0 ? 0 : e << 10) | (bits >> shift);
  const rest = bits & ((1 << shift) - 1);
  const half = 1 << (shift - 1);
  // A carry into the exponent is the correct rounding.
  if (rest > half || (rest === half && (h & 1) === 1)) h++;
  return sign | h;
}

const halfBuffer = new DataView(new ArrayBuffer(4));
function halfToFloat(h: number): number {
  const sign = (h & 0x8000) << 16;
  const exponent = (h >> 10) & 0x1f;
  const mantissa = h & 0x3ff;
  if (exponent === 0) return (sign ? -1 : 1) * mantissa * 2 ** -24;
  if (exponent === 31) return mantissa ? NaN : sign ? -Infinity : Infinity;
  halfBuffer.setUint32(0, sign | ((exponent + 112) << 23) | (mantissa << 13));
  return halfBuffer.getFloat32(0);
}

function rawFromWelded(a: WeldedAttribute): RawAttribute {
  return {
    array: a.array,
    itemSize: a.itemSize,
    normalized: a.normalized,
    stride: a.itemSize,
    offset: 0,
    count: a.array.length / a.itemSize,
    float16: a.float16,
  };
}

const hashScratch = new Float64Array(1);
const hashBits = new Uint32Array(hashScratch.buffer);

/**
 * Merges vertices whose attribute values are all identical.
 * Returns the remap (original vertex -> welded vertex, usable as index buffer)
 * and de-interleaved attributes of the welded vertices, keeping each array type.
 */
export function weld(attributes: Record<string, RawAttribute>): {
  remap: Uint32Array;
  attributes: Record<string, WeldedAttribute>;
} {
  const list = Object.entries(attributes);
  const count = (attributes.position as RawAttribute).count;

  const hashOf = (v: number): number => {
    let h = 2166136261;
    for (const [, a] of list) {
      const base = a.offset + v * a.stride;
      for (let c = 0; c < a.itemSize; c++) {
        const value = a.array[base + c] as number;
        hashScratch[0] = value === 0 ? 0 : value; // treat -0 as 0
        h = Math.imul(h ^ (hashBits[0] as number), 16777619);
        h = Math.imul(h ^ (hashBits[1] as number), 16777619);
      }
    }
    return h >>> 0;
  };
  const equal = (v: number, w: number): boolean => {
    for (const [, a] of list) {
      const bv = a.offset + v * a.stride;
      const bw = a.offset + w * a.stride;
      for (let c = 0; c < a.itemSize; c++) {
        if (a.array[bv + c] !== a.array[bw + c]) return false;
      }
    }
    return true;
  };

  let size = 1;
  while (size < count * 2) size <<= 1;
  const mask = size - 1;
  const table = new Int32Array(size).fill(-1);
  const remap = new Uint32Array(count);
  const unique: number[] = [];

  for (let v = 0; v < count; v++) {
    let slot = hashOf(v) & mask;
    for (;;) {
      const entry = table[slot] as number;
      if (entry === -1) {
        table[slot] = v;
        remap[v] = unique.length;
        unique.push(v);
        break;
      }
      if (equal(v, entry)) {
        remap[v] = remap[entry] as number;
        break;
      }
      slot = (slot + 1) & mask;
    }
  }

  const welded: Record<string, WeldedAttribute> = {};
  for (const [name, a] of list) welded[name] = gather(a, unique);
  return { remap, attributes: welded };
}

function computeRanges(
  groups: RawGeometry['groups'],
  drawStart: number,
  drawEnd: number,
): PreparedRange[] {
  const clip = (
    start: number,
    count: number,
    materialIndex: number | undefined,
  ): PreparedRange | null => {
    const s = Math.max(start, drawStart);
    const e = Math.min(start + count, drawEnd);
    const c = Math.floor(Math.max(0, e - s) / 3) * 3;
    return c > 0 ? { start: s, count: c, materialIndex } : null;
  };
  if (groups.length === 0) {
    const r = clip(drawStart, drawEnd - drawStart, undefined);
    return r ? [r] : [];
  }
  return groups
    .map((g) => clip(g.start, g.count, g.materialIndex))
    .filter((r): r is PreparedRange => r !== null);
}

/** Locks vertices referenced by more than one range so that groups stay stitched together. */
function lockSharedVertices(
  indices: Uint32Array,
  ranges: readonly SimplifyRange[],
  vertexCount: number,
): Uint8Array {
  const owner = new Int32Array(vertexCount).fill(-1);
  const lock = new Uint8Array(vertexCount);
  ranges.forEach((range, r) => {
    for (let i = range.start; i < range.start + range.count; i++) {
      const v = indices[i] as number;
      const o = owner[v] as number;
      if (o === -1) owner[v] = r;
      else if (o !== r) lock[v] = 1;
    }
  });
  return lock;
}

/** Result of {@link compactVertices}. */
export interface CompactedMesh {
  /** Indices into the compacted vertices (16 bit when possible). */
  indices: Uint16Array | Uint32Array;
  /** Only the vertices referenced by the indices, in first-use order. */
  attributes: Record<string, WeldedAttribute>;
  vertexCount: number;
}

/**
 * Keeps only the vertices referenced by `indices` (in first-use order, which is also
 * cache-friendly) and copies their attributes into new, de-interleaved arrays.
 * Used for proxies, which must not keep the vertex data of the merged input alive.
 */
export function compactVertices(
  indices: Uint8Array | Uint16Array | Uint32Array,
  attributes: Record<string, RawAttribute>,
): CompactedMesh {
  const count = (attributes.position as RawAttribute).count;
  const remap = new Int32Array(count).fill(-1);
  const order: number[] = [];
  const remapped = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i] as number;
    let n = remap[v] as number;
    if (n === -1) {
      n = order.length;
      remap[v] = n;
      order.push(v);
    }
    remapped[i] = n;
  }
  const compacted: Record<string, WeldedAttribute> = {};
  for (const [name, a] of Object.entries(attributes)) compacted[name] = gather(a, order);
  return {
    indices: fitIndices(remapped, order.length),
    attributes: compacted,
    vertexCount: order.length,
  };
}

/** Copies the given vertices of `a` into a new de-interleaved array of the same type. */
function gather(a: RawAttribute, vertices: readonly number[]): WeldedAttribute {
  const Ctor = a.array.constructor as new (length: number) => TypedArray;
  const out = new Ctor(vertices.length * a.itemSize);
  vertices.forEach((v, u) => {
    const base = a.offset + v * a.stride;
    for (let c = 0; c < a.itemSize; c++) out[u * a.itemSize + c] = a.array[base + c] as number;
  });
  return { array: out, itemSize: a.itemSize, normalized: a.normalized, float16: a.float16 };
}

/**
 * Maps every vertex to the first vertex with a bit-identical position (-0 equals 0).
 */
export function positionRemap(positions: Float32Array): Uint32Array {
  const count = positions.length / 3;
  const bits = new Uint32Array(positions.buffer, positions.byteOffset, positions.length);
  let size = 1;
  while (size < count * 2) size <<= 1;
  const mask = size - 1;
  const table = new Int32Array(size).fill(-1);
  const remap = new Uint32Array(count);
  const key = (v: number, c: number): number => {
    const b = bits[v * 3 + c] as number;
    return b === 0x80000000 ? 0 : b;
  };
  for (let v = 0; v < count; v++) {
    const x = key(v, 0);
    const y = key(v, 1);
    const z = key(v, 2);
    let slot = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask;
    for (;;) {
      const entry = table[slot] as number;
      if (entry === -1) {
        table[slot] = v;
        remap[v] = v;
        break;
      }
      if (key(entry, 0) === x && key(entry, 1) === y && key(entry, 2) === z) {
        remap[v] = entry;
        break;
      }
      slot = (slot + 1) & mask;
    }
  }
  return remap;
}

/**
 * Lock flags (1 = locked) for the vertices whose position is bit-identical (-0 equals 0) to
 * one of `locked` (3 floats per position).
 */
export function lockMatchingVertices(positions: Float32Array, locked: Float32Array): Uint8Array {
  const count = positions.length / 3;
  const lock = new Uint8Array(count);
  if (locked.length === 0) return lock;
  // Remap the concatenation: a vertex matches when it maps to a locked position.
  const all = new Float32Array(locked.length + positions.length);
  all.set(locked);
  all.set(positions, locked.length);
  const remap = positionRemap(all);
  const lockedCount = locked.length / 3;
  for (let v = 0; v < count; v++) {
    if ((remap[lockedCount + v] as number) < lockedCount) lock[v] = 1;
  }
  return lock;
}
