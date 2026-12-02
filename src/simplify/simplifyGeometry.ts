import { BufferAttribute, BufferGeometry } from 'three';
import type { InterleavedBufferAttribute } from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  simplifyArrays,
  type CoreSimplifyOptions,
  type RawLevel,
  type SimplifyInput,
  type SimplifyRange,
} from './simplifyCore.js';

type AnyAttribute = BufferAttribute | InterleavedBufferAttribute;

export interface SimplifyOptions extends CoreSimplifyOptions {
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
}

/** One generated LoD level of a geometry. */
export interface SimplifiedLevel {
  /** Geometry sharing vertex attributes with the source, with a reduced index. */
  geometry: BufferGeometry;
  /** Approximate geometric deviation from the source, in local units. */
  error: number;
  /** Triangle count of this level. */
  triangleCount: number;
}

/** An index range of the source geometry with its material index. */
export interface PreparedRange extends SimplifyRange {
  materialIndex: number | undefined;
}

/**
 * Pre-computed data for repeated simplification of the same geometry.
 * Building this once and simplifying with several ratios avoids redundant work.
 * The typed arrays (the {@link SimplifyInput} part) may be transferred to a worker.
 */
export interface PreparedGeometry extends SimplifyInput {
  /** The (welded, indexed) geometry whose attributes the simplified levels reference. */
  readonly source: BufferGeometry;
  readonly ranges: readonly PreparedRange[];
  readonly triangleCount: number;
}

const DEFAULT_NORMAL_WEIGHT = 0.5;
const DEFAULT_COLOR_WEIGHT = 1;

/** Returns `true` if the geometry can be simplified by {@link prepareGeometry}. */
export function isSimplifiable(geometry: BufferGeometry): boolean {
  const position = geometry.getAttribute('position') as AnyAttribute | undefined;
  if (!position || position.itemSize < 3) return false;
  if (Object.keys(geometry.morphAttributes).length > 0) return false;
  return true;
}

/**
 * Prepares a triangle geometry for simplification.
 * Non-indexed geometry is welded first, so the returned `source` may differ from the input.
 */
export function prepareGeometry(
  geometry: BufferGeometry,
  options: Pick<SimplifyOptions, 'normalWeight' | 'colorWeight'> = {},
): PreparedGeometry {
  if (!isSimplifiable(geometry)) {
    throw new Error('Geometry is not simplifiable (missing position or has morph targets).');
  }

  const source = geometry.getIndex() ? geometry : mergeVertices(geometry);
  const index = source.getIndex();
  if (!index) throw new Error('Failed to index geometry.');

  const position = source.getAttribute<'position'>('position');
  const vertexCount = position.count;
  const positions = readAttribute(position, 3);

  const drawStart = Math.max(0, source.drawRange.start);
  const drawEnd = Math.min(index.count, drawStart + source.drawRange.count);
  const indices = new Uint32Array(index.count);
  for (let i = 0; i < index.count; i++) indices[i] = index.getX(i);

  // Attribute stream: normals (3) and colors (3) when present and weighted.
  const normalWeight = options.normalWeight ?? DEFAULT_NORMAL_WEIGHT;
  const colorWeight = options.colorWeight ?? DEFAULT_COLOR_WEIGHT;
  const streams: { data: Float32Array; weight: number }[] = [];
  const normal = source.getAttribute('normal') as AnyAttribute | undefined;
  if (normal && normalWeight > 0)
    streams.push({ data: readAttribute(normal, 3), weight: normalWeight });
  const color = source.getAttribute('color') as AnyAttribute | undefined;
  if (color && colorWeight > 0)
    streams.push({ data: readAttribute(color, 3), weight: colorWeight });

  const attributeStride = streams.length * 3;
  const attributes = new Float32Array(vertexCount * attributeStride);
  const attributeWeights: number[] = [];
  streams.forEach((stream, s) => {
    attributeWeights.push(stream.weight, stream.weight, stream.weight);
    for (let v = 0; v < vertexCount; v++) {
      for (let c = 0; c < 3; c++) {
        attributes[v * attributeStride + s * 3 + c] = stream.data[v * 3 + c] ?? 0;
      }
    }
  });

  const ranges = computeRanges(source, drawStart, drawEnd);
  const vertexLock = ranges.length > 1 ? lockSharedVertices(indices, ranges, vertexCount) : null;
  const triangleCount = ranges.reduce((sum, r) => sum + Math.floor(r.count / 3), 0);

  return {
    source,
    indices,
    positions,
    attributes,
    attributeStride,
    attributeWeights,
    vertexLock,
    ranges,
    triangleCount,
  };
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

/**
 * Builds a level geometry from a raw simplification result (e.g. returned by a worker).
 * Only `prepared.source` and `prepared.ranges` are used, so the typed arrays of
 * `prepared` may already have been transferred.
 */
export function levelFromRaw(prepared: PreparedGeometry, raw: RawLevel): SimplifiedLevel {
  const source = prepared.source;
  const geometry = new BufferGeometry();
  geometry.name = source.name;
  for (const [name, attribute] of Object.entries(source.attributes)) {
    geometry.setAttribute(name, attribute);
  }
  const vertexCount = source.getAttribute('position').count;
  const index = vertexCount > 65535 ? raw.indices : Uint16Array.from(raw.indices);
  geometry.setIndex(new BufferAttribute(index, 1));

  if (source.groups.length > 0) {
    let offset = 0;
    prepared.ranges.forEach((range, i) => {
      const count = raw.rangeCounts[i] ?? 0;
      geometry.addGroup(offset, count, range.materialIndex ?? 0);
      offset += count;
    });
  }

  if (source.boundingBox) geometry.boundingBox = source.boundingBox.clone();
  if (source.boundingSphere) geometry.boundingSphere = source.boundingSphere.clone();
  geometry.userData = { ...source.userData };
  return { geometry, error: raw.error, triangleCount: raw.triangleCount };
}

function readAttribute(attribute: AnyAttribute, components: number): Float32Array {
  const out = new Float32Array(attribute.count * components);
  for (let i = 0; i < attribute.count; i++) {
    out[i * components] = attribute.getX(i);
    if (components > 1) out[i * components + 1] = attribute.itemSize > 1 ? attribute.getY(i) : 0;
    if (components > 2) out[i * components + 2] = attribute.itemSize > 2 ? attribute.getZ(i) : 0;
  }
  return out;
}

function computeRanges(
  source: BufferGeometry,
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
  if (source.groups.length === 0) {
    const r = clip(drawStart, drawEnd - drawStart, undefined);
    return r ? [r] : [];
  }
  return source.groups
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
      const v = indices[i] ?? 0;
      const o = owner[v] ?? -1;
      if (o === -1) owner[v] = r;
      else if (o !== r) lock[v] = 1;
    }
  });
  return lock;
}
