import { BufferAttribute, BufferGeometry } from 'three';
import type { InterleavedBufferAttribute } from 'three';
import { morphKey, parseMorphKey } from './morphKey.js';
import {
  compactVertices,
  prepareArrays,
  type PreparedArrays,
  type PrepareOptions,
  type RawAttribute,
  type RawGeometry,
  type TypedArray,
  type WeldedAttribute,
} from './prepareCore.js';
import { attributeArray, halfFloatAttribute } from '../utils/halfFloat.js';
import type { Group } from '../utils/shareGeometry.js';
import { simplifyLevels, type CoreSimplifyOptions, type RawLevel } from './simplifyCore.js';

type AnyAttribute = BufferAttribute | InterleavedBufferAttribute;

/**
 * Options of {@link simplifyGeometry}: the error bound and border handling of the simplifier
 * (`maxError`, `lockBorder`, `prune`) and how it weighs attributes and locks vertices
 * (`normalWeight`, `colorWeight`, `deformationWeight`, `lockPositions`).
 */
export interface SimplifyOptions extends CoreSimplifyOptions, PrepareOptions {}

/** One generated LoD level of a geometry. */
export interface SimplifiedLevel {
  /**
   * Geometry sharing vertex attributes with the source, with a reduced index. With morph
   * targets it has its own attributes with only the vertices it uses instead (three.js uploads
   * the morph targets of each geometry separately).
   */
  geometry: BufferGeometry;
  /** Approximate geometric deviation from the source, in local units. */
  error: number;
  /** Triangle count of this level. */
  triangleCount: number;
}

/** Returns `true` if the geometry can be simplified by {@link simplifyGeometry}. */
export function isSimplifiable(geometry: BufferGeometry): boolean {
  const position = geometry.getAttribute('position') as AnyAttribute | undefined;
  return position !== undefined && position.itemSize >= 3;
}

/**
 * Converts a `BufferGeometry` into plain data ({@link RawGeometry}) for the preparation code.
 *
 * With `forTransfer`, typed arrays that are views into a larger buffer (common with
 * GLTFLoader) are copied to their own buffer and listed in `transfer`, so that posting
 * to a worker does not clone the whole underlying buffer. Arrays that own their buffer
 * are left as-is (they are cloned by `postMessage`, the geometry keeps using them).
 * `only` limits the attributes to the listed names (without morph attributes).
 */
export function toRawGeometry(
  geometry: BufferGeometry,
  options: { forTransfer?: boolean; only?: readonly string[] } = {},
): { raw: RawGeometry; transfer: ArrayBuffer[] } {
  const transfer: ArrayBuffer[] = [];
  const copies = new Map<TypedArray, TypedArray>();
  const own = <T extends TypedArray>(array: T): T => {
    if (!options.forTransfer) return array;
    if (array.byteOffset === 0 && array.byteLength === array.buffer.byteLength) return array;
    let copy = copies.get(array) as T | undefined;
    if (!copy) {
      copy = array.slice() as T;
      copies.set(array, copy);
      transfer.push(copy.buffer as ArrayBuffer);
    }
    return copy;
  };

  const attributes: Record<string, RawAttribute> = {};
  const list: [string, AnyAttribute][] = Object.entries(geometry.attributes).filter(
    ([name]) => !options.only || options.only.includes(name),
  );
  if (!options.only) {
    for (const [name, targets] of Object.entries(geometry.morphAttributes)) {
      targets?.forEach((target, i) => list.push([morphKey(name, i), target]));
    }
  }
  for (const [name, attribute] of list) {
    const a = attribute;
    const interleaved = (a as Partial<InterleavedBufferAttribute>).isInterleavedBufferAttribute;
    const { array, float16 } = interleaved
      ? { array: (a as InterleavedBufferAttribute).data.array, float16: false }
      : attributeArray(a as BufferAttribute);
    attributes[name] = {
      array: own(array),
      itemSize: a.itemSize,
      normalized: a.normalized,
      stride: interleaved ? (a as InterleavedBufferAttribute).data.stride : a.itemSize,
      offset: interleaved ? (a as InterleavedBufferAttribute).offset : 0,
      count: a.count,
      float16,
    };
  }

  const index = geometry.getIndex();
  return {
    raw: {
      attributes,
      morphTargetsRelative: geometry.morphTargetsRelative,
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
 * Generates one simplified level per entry of `ratios`, on the calling thread.
 * `initSimplifier()` must have resolved before calling this.
 */
export function simplifyGeometry(
  geometry: BufferGeometry,
  ratios: readonly number[],
  options: SimplifyOptions = {},
): SimplifiedLevel[] {
  const { prepared, levels } = simplifyOnThisThread(geometry, ratios, options);
  return createLevels(geometry, prepared, levels);
}

/**
 * Prepares and simplifies `geometry` on the calling thread, like the worker does for
 * `SimplifyWorkerPool.prepareAndSimplify` (same functions, same results).
 */
export function simplifyOnThisThread(
  geometry: BufferGeometry,
  ratios: readonly number[],
  options: SimplifyOptions = {},
): { prepared: PreparedArrays; levels: RawLevel[] } {
  if (!isSimplifiable(geometry)) {
    throw new Error('Geometry is not simplifiable (missing position).');
  }
  const prepared = prepareArrays(toRawGeometry(geometry).raw, options);
  return { prepared, levels: simplifyLevels(prepared, prepared.vertexCount, ratios, options) };
}

/**
 * Builds the level geometries of `geometry` from simplification results (of this thread or of
 * a worker): they share the vertex attributes of `geometry`, or of its welded copy when
 * `prepared.welded` is set, and use the indices of `levels`.
 */
export function createLevels(
  geometry: BufferGeometry,
  prepared: Pick<PreparedArrays, 'ranges' | 'welded'>,
  levels: readonly RawLevel[],
): SimplifiedLevel[] {
  const source = prepared.welded ? createWeldedSource(geometry, prepared.welded) : geometry;
  return levels.map((level) => {
    const groups: Group[] = [];
    if (source.groups.length > 0) {
      let offset = 0;
      prepared.ranges.forEach((range, i) => {
        const count = level.rangeCounts[i] ?? 0;
        groups.push({ start: offset, count, materialIndex: range.materialIndex ?? 0 });
        offset += count;
      });
    }
    return {
      geometry: levelGeometry(source, level.indices, groups),
      error: level.error,
      triangleCount: level.triangleCount,
    };
  });
}

/** What each level geometry was made of, for `exportLod`. */
const levelSources = new WeakMap<
  BufferGeometry,
  { source: BufferGeometry; index: Uint16Array | Uint32Array }
>();

/**
 * The geometry whose vertices a level geometry was made of (the input or its welded copy) and
 * its index into them.
 */
export function levelSourceOf(
  level: BufferGeometry,
): { source: BufferGeometry; index: Uint16Array | Uint32Array } | undefined {
  return levelSources.get(level);
}

/**
 * Builds a geometry that shares the vertex attributes (and bounds, user data) of `source`
 * with its own index and groups. With morph targets the used vertices are copied instead: the
 * renderers keep a texture with every morph target of every vertex per geometry.
 */
export function levelGeometry(
  source: BufferGeometry,
  index: Uint16Array | Uint32Array,
  groups: readonly Group[],
): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.name = source.name;
  levelSources.set(geometry, { source, index });
  if (Object.keys(source.morphAttributes).length > 0) {
    const compacted = compactVertices(index, toRawGeometry(source).raw.attributes);
    setAttributes(geometry, source, compacted.attributes);
    geometry.setIndex(new BufferAttribute(compacted.indices, 1));
  } else {
    for (const [name, attribute] of Object.entries(source.attributes)) {
      geometry.setAttribute(name, attribute);
    }
    geometry.setIndex(new BufferAttribute(index, 1));
  }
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
  setAttributes(source, original, welded);
  for (const g of original.groups) source.addGroup(g.start, g.count, g.materialIndex);
  if (original.boundingBox) source.boundingBox = original.boundingBox.clone();
  if (original.boundingSphere) source.boundingSphere = original.boundingSphere.clone();
  source.userData = { ...original.userData };
  return source;
}

/** Sets plain attributes, those with a `morphKey` as morph targets like the ones of `original`. */
function setAttributes(
  geometry: BufferGeometry,
  original: BufferGeometry,
  attributes: Record<string, WeldedAttribute>,
): void {
  geometry.morphTargetsRelative = original.morphTargetsRelative;
  for (const [key, a] of Object.entries(attributes)) {
    const attribute = toBufferAttribute(a);
    const morph = parseMorphKey(key);
    if (!morph) {
      geometry.setAttribute(key, attribute);
      continue;
    }
    const name = morph.name as keyof BufferGeometry['morphAttributes'];
    attribute.name = original.morphAttributes[name]?.[morph.target]?.name ?? '';
    (geometry.morphAttributes[name] ??= [])[morph.target] = attribute;
  }
}

/**
 * A geometry with the morph attributes of `geometry` as plain attributes under their
 * `morphKey` (the form of `RawGeometry`), to save them like the others.
 */
export function withPlainMorphs(geometry: BufferGeometry): BufferGeometry {
  const plain = new BufferGeometry();
  for (const [name, a] of Object.entries(geometry.attributes)) plain.setAttribute(name, a);
  for (const [name, targets] of Object.entries(geometry.morphAttributes)) {
    targets?.forEach((target, i) => plain.setAttribute(morphKey(name, i), target));
  }
  return plain;
}

/** Wraps a plain attribute in a `BufferAttribute` (no copy). */
export function toBufferAttribute(a: WeldedAttribute): BufferAttribute {
  return a.float16
    ? halfFloatAttribute(a.array as Uint16Array, a.itemSize, a.normalized)
    : new BufferAttribute(a.array, a.itemSize, a.normalized);
}
