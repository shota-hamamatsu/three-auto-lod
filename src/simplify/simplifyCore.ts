// Simplification on plain typed arrays. Must not import three.js:
// this module is shared by the main thread and the simplification worker.
import { MeshoptSimplifier } from 'meshoptimizer/simplifier';
import type { SimplifierFlags } from 'meshoptimizer/simplifier';
import { deformedError } from './deformedError.js';
import { fitIndices } from '../utils/indexArray.js';

/** A contiguous range of the index buffer (e.g. one material group). */
export interface SimplifyRange {
  start: number;
  count: number;
}

/** Plain-array input to the simplifier. Every array may be transferred to a worker. */
export interface SimplifyInput {
  /** Triangle indices of the whole geometry. */
  indices: Uint32Array;
  /** Vertex positions, 3 floats per vertex. */
  positions: Float32Array;
  /** Interleaved extra attributes (normals, colors) used in the error metric. */
  attributes: Float32Array;
  /** Floats per vertex in `attributes` (0 when no attribute is used). */
  attributeStride: number;
  /** Weight per float of `attributes` (length `attributeStride`). */
  attributeWeights: readonly number[];
  /**
   * Displacements of the vertices (3 floats each) in poses that count in the error of the result
   * (see `probePoses`); empty for a mesh that does not deform.
   */
  poses: readonly Float32Array[];
  /** 1 = vertex may not move. Used to stitch material groups together. */
  vertexLock: Uint8Array | null;
  /** Index ranges simplified independently (one per material group). */
  ranges: readonly SimplifyRange[];
}

/** Options that affect the meshoptimizer call itself. */
export interface CoreSimplifyOptions {
  /**
   * Upper bound of the simplification error, in the geometry's local units.
   * The simplifier stops before reaching the target triangle count when this is exceeded.
   * @default Infinity (only the target ratio limits simplification)
   */
  maxError?: number;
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

/** Simplification result on plain arrays. */
export interface RawLevel {
  /** New indices of all ranges, concatenated in range order. */
  indices: Uint16Array | Uint32Array;
  /** Index count per input range (same order as `SimplifyInput.ranges`). */
  rangeCounts: number[];
  /** Approximate geometric deviation (also when posed), in local units. */
  error: number;
  triangleCount: number;
}

/**
 * Waits until the meshoptimizer WASM module is ready.
 * Must be awaited once before calling any synchronous simplification function.
 */
export function initSimplifier(): Promise<void> {
  return MeshoptSimplifier.ready;
}

/** Simplifies `input` towards `ratio` of its triangle count. */
export function simplifyArrays(
  input: SimplifyInput,
  ratio: number,
  options: CoreSimplifyOptions = {},
): RawLevel {
  if (!MeshoptSimplifier.supported) {
    throw new Error('meshoptimizer simplifier is not supported in this environment.');
  }
  const clampedRatio = Math.min(1, Math.max(0, ratio));
  const maxError = options.maxError ?? Number.POSITIVE_INFINITY;

  const flags: SimplifierFlags[] = ['ErrorAbsolute'];
  if (options.prune ?? true) flags.push('Prune');
  if (options.lockBorder) flags.push('LockBorder');
  if (input.ranges.length > 1) flags.push('Sparse');

  const parts: Uint32Array[] = [];
  let total = 0;
  let error = 0;

  for (const range of input.ranges) {
    const rangeIndices = input.indices.subarray(range.start, range.start + range.count);
    const target = Math.max(3, Math.floor((range.count / 3) * clampedRatio) * 3);
    const [result, rangeError] =
      // The plain variant ignores locks; use the attribute variant whenever vertices are locked.
      input.attributeStride > 0 || input.vertexLock
        ? MeshoptSimplifier.simplifyWithAttributes(
            rangeIndices,
            input.positions,
            3,
            input.attributes,
            input.attributeStride,
            [...input.attributeWeights],
            input.vertexLock,
            target,
            maxError,
            flags,
          )
        : MeshoptSimplifier.simplify(rangeIndices, input.positions, 3, target, maxError, flags);
    error = Math.max(error, rangeError);
    parts.push(result);
    total += result.length;
  }

  const indices = new Uint32Array(total);
  let offset = 0;
  for (const part of parts) {
    indices.set(part, offset);
    offset += part.length;
  }
  if (input.poses.length > 0) {
    // The simplifier only knows the unposed shape: e.g. a flat but waving flag has no error there.
    error = Math.max(error, deformedError(input.indices, indices, input.positions, input.poses));
  }

  return { indices, rangeCounts: parts.map((p) => p.length), error, triangleCount: total / 3 };
}

/**
 * Simplifies `input` once per ratio. Indices are 16 bit when every vertex index fits
 * (`vertexCount` vertices).
 */
export function simplifyLevels(
  input: SimplifyInput,
  vertexCount: number,
  ratios: readonly number[],
  options: CoreSimplifyOptions = {},
): RawLevel[] {
  return ratios.map((ratio) => compactIndices(simplifyArrays(input, ratio, options), vertexCount));
}

/** Converts the indices of `level` to 16 bit when every vertex index fits. */
function compactIndices(level: RawLevel, vertexCount: number): RawLevel {
  return { ...level, indices: fitIndices(level.indices, vertexCount) };
}
