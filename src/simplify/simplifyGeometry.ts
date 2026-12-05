import { BufferAttribute, BufferGeometry, Float16BufferAttribute } from 'three';
import type { InterleavedBufferAttribute } from 'three';
import {
  prepareArrays,
  type PreparedArrays,
  type PreparedRange,
  type PrepareOptions,
  type RawAttribute,
  type RawGeometry,
  type TypedArray,
  type WeldedAttribute,
} from './prepareCore.js';
import { simplifyArrays, type CoreSimplifyOptions, type RawLevel } from './simplifyCore.js';

type AnyAttribute = BufferAttribute | InterleavedBufferAttribute;

/**
 * Options of {@link simplifyGeometry}: the error bound and border handling of the simplifier
 * (`maxError`, `lockBorder`, `prune`) and how it weighs attributes and locks vertices
 * (`normalWeight`, `colorWeight`, `lockPositions`).
 */
export interface SimplifyOptions extends CoreSimplifyOptions, PrepareOptions {}

/** One generated LoD level of a geometry. */
export interface SimplifiedLevel {
  /** Geometry sharing vertex attributes with the source, with a reduced index. */
  geometry: BufferGeometry;
  /** Approximate geometric deviation from the source, in local units. */
  error: number;
  /** Triangle count of this level. */
  triangleCount: number;
}

/**
 * Pre-computed data for repeated simplification of the same geometry.
 * Building this once and simplifying with several ratios avoids redundant work.
 */
export interface PreparedGeometry extends PreparedArrays {
  /** The geometry whose attributes the simplified levels reference (welded if needed). */
  readonly source: BufferGeometry;
}

/** Returns `true` if the geometry can be simplified by {@link prepareGeometry}. */
export function isSimplifiable(geometry: BufferGeometry): boolean {
  const position = geometry.getAttribute('position') as AnyAttribute | undefined;
  if (!position || position.itemSize < 3) return false;
  if (Object.keys(geometry.morphAttributes).length > 0) return false;
  return true;
}

/**
 * Converts a `BufferGeometry` into plain data ({@link RawGeometry}) for the preparation code.
 *
 * With `forTransfer`, typed arrays that are views into a larger buffer (common with
 * GLTFLoader) are copied to their own buffer and listed in `transfer`, so that posting
 * to a worker does not clone the whole underlying buffer. Arrays that own their buffer
 * are left as-is (they are cloned by `postMessage`, the geometry keeps using them),
 * unless `transferOwned` is set: then they are transferred too and the geometry must not
 * be used afterwards (for temporary geometries such as merged HLOD inputs).
 * `only` limits the attributes to the listed names.
 */
export function toRawGeometry(
  geometry: BufferGeometry,
  options: { forTransfer?: boolean; transferOwned?: boolean; only?: readonly string[] } = {},
): { raw: RawGeometry; transfer: ArrayBuffer[] } {
  const transfer: ArrayBuffer[] = [];
  const copies = new Map<TypedArray, TypedArray>();
  const own = <T extends TypedArray>(array: T): T => {
    if (!options.forTransfer) return array;
    if (array.byteOffset === 0 && array.byteLength === array.buffer.byteLength) {
      // Owned buffers are only transferred when the caller gives up the geometry.
      if (options.transferOwned && !transfer.includes(array.buffer as ArrayBuffer)) {
        transfer.push(array.buffer as ArrayBuffer);
      }
      return array;
    }
    let copy = copies.get(array) as T | undefined;
    if (!copy) {
      copy = array.slice() as T;
      copies.set(array, copy);
      transfer.push(copy.buffer as ArrayBuffer);
    }
    return copy;
  };

  const attributes: Record<string, RawAttribute> = {};
  for (const [name, attribute] of Object.entries(geometry.attributes)) {
    if (options.only && !options.only.includes(name)) continue;
    const a = attribute;
    const interleaved = (a as Partial<InterleavedBufferAttribute>).isInterleavedBufferAttribute;
    const array = interleaved
      ? (a as InterleavedBufferAttribute).data.array
      : (a as BufferAttribute).array;
    attributes[name] = {
      array: own(array),
      itemSize: a.itemSize,
      normalized: a.normalized,
      stride: interleaved ? (a as InterleavedBufferAttribute).data.stride : a.itemSize,
      offset: interleaved ? (a as InterleavedBufferAttribute).offset : 0,
      count: a.count,
      float16: (a as { isFloat16BufferAttribute?: boolean }).isFloat16BufferAttribute === true,
    };
  }

  const index = geometry.getIndex();
  return {
    raw: {
      attributes,
      index: index ? own(index.array as Uint8Array | Uint16Array | Uint32Array) : null,
      groups: geometry.groups.map((g) => ({
        start: g.start,
        count: g.count,
        materialIndex: g.materialIndex,
      })),
      drawRange: { start: geometry.drawRange.start, count: geometry.drawRange.count },
    },
    transfer,
  };
}

/**
 * Prepares a triangle geometry for simplification on the calling thread.
 * Non-indexed geometry is welded first, so the returned `source` may differ from the input.
 */
export function prepareGeometry(
  geometry: BufferGeometry,
  options: PrepareOptions = {},
): PreparedGeometry {
  if (!isSimplifiable(geometry)) {
    throw new Error('Geometry is not simplifiable (missing position or has morph targets).');
  }
  const arrays = prepareArrays(toRawGeometry(geometry).raw, options);
  const source = arrays.welded ? createWeldedSource(geometry, arrays.welded) : geometry;
  return { ...arrays, source };
}

/**
 * Simplifies a prepared geometry towards `ratio` of its original triangle count.
 * The result references the same vertex attributes as `prepared.source`; only the index is new.
 */
export function simplifyPrepared(
  prepared: PreparedGeometry,
  ratio: number,
  options: SimplifyOptions = {},
): SimplifiedLevel {
  return levelFromRaw(prepared, simplifyArrays(prepared, ratio, options));
}

/**
 * Generates one simplified level per entry of `ratios`.
 * Convenience wrapper around {@link prepareGeometry} and {@link simplifyPrepared}.
 */
export function simplifyGeometry(
  geometry: BufferGeometry,
  ratios: readonly number[],
  options: SimplifyOptions = {},
): SimplifiedLevel[] {
  const prepared = prepareGeometry(geometry, options);
  return ratios.map((ratio) => simplifyPrepared(prepared, ratio, options));
}

/** Builds a level geometry from a raw simplification result of `prepared`. */
export function levelFromRaw(prepared: PreparedGeometry, raw: RawLevel): SimplifiedLevel {
  return createLevelGeometry(prepared.source, prepared.ranges, raw);
}

/**
 * Builds a level geometry that shares the vertex attributes of `source` and uses the
 * indices of `raw`. `ranges` gives the material index of each part of `raw.indices`.
 */
export function createLevelGeometry(
  source: BufferGeometry,
  ranges: readonly PreparedRange[],
  raw: RawLevel,
): SimplifiedLevel {
  const vertexCount = source.getAttribute('position').count;
  const index =
    raw.indices instanceof Uint32Array && vertexCount <= 65535
      ? Uint16Array.from(raw.indices)
      : raw.indices;
  const groups: LevelGroup[] = [];
  if (source.groups.length > 0) {
    let offset = 0;
    ranges.forEach((range, i) => {
      const count = raw.rangeCounts[i] ?? 0;
      groups.push({ start: offset, count, materialIndex: range.materialIndex ?? 0 });
      offset += count;
    });
  }
  return {
    geometry: levelGeometry(source, index, groups),
    error: raw.error,
    triangleCount: raw.triangleCount,
  };
}

/** A draw group of a level geometry. */
export interface LevelGroup {
  start: number;
  count: number;
  materialIndex: number;
}

/**
 * Builds a geometry that shares the vertex attributes (and bounds, user data) of `source`
 * with its own index and groups.
 */
export function levelGeometry(
  source: BufferGeometry,
  index: Uint16Array | Uint32Array,
  groups: readonly LevelGroup[],
): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.name = source.name;
  for (const [name, attribute] of Object.entries(source.attributes)) {
    geometry.setAttribute(name, attribute);
  }
  geometry.setIndex(new BufferAttribute(index, 1));
  for (const g of groups) geometry.addGroup(g.start, g.count, g.materialIndex);
  if (source.boundingBox) geometry.boundingBox = source.boundingBox.clone();
  if (source.boundingSphere) geometry.boundingSphere = source.boundingSphere.clone();
  geometry.userData = { ...source.userData };
  return geometry;
}

/**
 * Creates the geometry that level geometries of a welded (originally non-indexed) geometry
 * reference. Attribute arrays are wrapped, not copied.
 */
export function createWeldedSource(
  original: BufferGeometry,
  welded: Record<string, WeldedAttribute>,
): BufferGeometry {
  const source = new BufferGeometry();
  source.name = original.name;
  for (const [name, a] of Object.entries(welded)) {
    const attribute = a.float16
      ? new Float16BufferAttribute(a.array as Uint16Array, a.itemSize, a.normalized)
      : new BufferAttribute(a.array, a.itemSize, a.normalized);
    source.setAttribute(name, attribute);
  }
  for (const g of original.groups) source.addGroup(g.start, g.count, g.materialIndex);
  if (original.boundingBox) source.boundingBox = original.boundingBox.clone();
  if (original.boundingSphere) source.boundingSphere = original.boundingSphere.clone();
  source.userData = { ...original.userData };
  return source;
}
