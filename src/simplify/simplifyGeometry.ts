import { MeshoptSimplifier } from 'meshoptimizer/simplifier';
import type { SimplifierFlags } from 'meshoptimizer/simplifier';
import { BufferAttribute, BufferGeometry } from 'three';
import type { InterleavedBufferAttribute } from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

type AnyAttribute = BufferAttribute | InterleavedBufferAttribute;

/**
 * Waits until the meshoptimizer WASM module is ready.
 * Must be awaited once before calling any simplification function.
 */
export function initSimplifier(): Promise<void> {
  return MeshoptSimplifier.ready;
}

export interface SimplifyOptions {
  /**
   * Upper bound of the simplification error, in the geometry's local units.
   * The simplifier stops before reaching the target triangle count when this is exceeded.
   * @default Infinity (only the target ratio limits simplification)
   */
  maxError?: number;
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
   * Keep vertices on the open border of the mesh fixed.
   * Useful when the mesh is a chunk of a larger surface (e.g. terrain tiles).
   * @default false
   */
  lockBorder?: boolean;
  /**
   * Allow the simplifier to remove small disconnected components entirely.
   * @default true
   */
  prune?: boolean;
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

interface Range {
  start: number;
  count: number;
  materialIndex: number | undefined;
}

/**
 * Pre-computed data for repeated simplification of the same geometry.
 * Building this once and simplifying with several ratios avoids redundant work.
 */
export interface PreparedGeometry {
  /** The (welded, indexed) geometry whose attributes the simplified levels reference. */
  readonly source: BufferGeometry;
  readonly indices: Uint32Array;
  readonly positions: Float32Array;
  readonly attributes: Float32Array;
  readonly attributeStride: number;
  readonly attributeWeights: readonly number[];
  readonly vertexLock: Uint8Array | null;
  readonly ranges: readonly Range[];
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
  if (!MeshoptSimplifier.supported) {
    throw new Error('meshoptimizer simplifier is not supported in this environment.');
  }
  const clampedRatio = Math.min(1, Math.max(0, ratio));
  const maxError = options.maxError ?? Number.POSITIVE_INFINITY;
  const multiRange = prepared.ranges.length > 1;

  const flags: SimplifierFlags[] = ['ErrorAbsolute'];
  if (options.prune ?? true) flags.push('Prune');
  if (options.lockBorder) flags.push('LockBorder');
  if (multiRange) flags.push('Sparse');

  const outIndices: Uint32Array[] = [];
  const groups: Range[] = [];
  let offset = 0;
  let error = 0;

  for (const range of prepared.ranges) {
    const rangeIndices = prepared.indices.subarray(range.start, range.start + range.count);
    const target = Math.max(3, Math.floor((range.count / 3) * clampedRatio) * 3);
    const [result, rangeError] =
      prepared.attributeStride > 0
        ? MeshoptSimplifier.simplifyWithAttributes(
            rangeIndices,
            prepared.positions,
            3,
            prepared.attributes,
            prepared.attributeStride,
            [...prepared.attributeWeights],
            prepared.vertexLock,
            target,
            maxError,
            flags,
          )
        : MeshoptSimplifier.simplify(rangeIndices, prepared.positions, 3, target, maxError, flags);

    error = Math.max(error, rangeError);
    outIndices.push(result);
    groups.push({ start: offset, count: result.length, materialIndex: range.materialIndex });
    offset += result.length;
  }

  const geometry = createLevelGeometry(prepared.source, outIndices, offset);
  if (prepared.source.groups.length > 0) {
    for (const g of groups) geometry.addGroup(g.start, g.count, g.materialIndex ?? 0);
  }

  return { geometry, error, triangleCount: offset / 3 };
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

function readAttribute(attribute: AnyAttribute, components: number): Float32Array {
  const out = new Float32Array(attribute.count * components);
  for (let i = 0; i < attribute.count; i++) {
    out[i * components] = attribute.getX(i);
    if (components > 1) out[i * components + 1] = attribute.itemSize > 1 ? attribute.getY(i) : 0;
    if (components > 2) out[i * components + 2] = attribute.itemSize > 2 ? attribute.getZ(i) : 0;
  }
  return out;
}

function computeRanges(source: BufferGeometry, drawStart: number, drawEnd: number): Range[] {
  const clip = (start: number, count: number, materialIndex: number | undefined): Range | null => {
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
    .filter((r): r is Range => r !== null);
}

/** Locks vertices referenced by more than one range so that groups stay stitched together. */
function lockSharedVertices(
  indices: Uint32Array,
  ranges: readonly Range[],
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

function createLevelGeometry(
  source: BufferGeometry,
  parts: readonly Uint32Array[],
  indexCount: number,
): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.name = source.name;
  for (const [name, attribute] of Object.entries(source.attributes)) {
    geometry.setAttribute(name, attribute);
  }
  const vertexCount = source.getAttribute('position').count;
  const array = vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);
  let offset = 0;
  for (const part of parts) {
    array.set(part, offset);
    offset += part.length;
  }
  geometry.setIndex(new BufferAttribute(array, 1));
  if (source.boundingBox) geometry.boundingBox = source.boundingBox.clone();
  if (source.boundingSphere) geometry.boundingSphere = source.boundingSphere.clone();
  geometry.userData = { ...source.userData };
  return geometry;
}
