import type {
  PreparedRange,
  PrepareOptions,
  RawGeometry,
  WeldedAttribute,
} from '../simplify/prepareCore.js';
import type { CoreSimplifyOptions, RawLevel, SimplifyInput } from '../simplify/simplifyCore.js';

/** Simplify already prepared arrays. */
export interface SimplifyArraysRequest {
  id: number;
  kind: 'simplify';
  input: SimplifyInput;
  /** One level is produced per ratio, in the same order. */
  ratios: number[];
  options: CoreSimplifyOptions;
}

/** Prepare (decode, weld) a raw geometry and simplify it, all inside the worker. */
export interface PrepareAndSimplifyRequest {
  id: number;
  kind: 'prepareAndSimplify';
  geometry: RawGeometry;
  ratios: number[];
  options: CoreSimplifyOptions & PrepareOptions;
}

/** Message sent from the main thread to a simplification worker. */
export type SimplifyRequest = SimplifyArraysRequest | PrepareAndSimplifyRequest;

/** Result of a {@link PrepareAndSimplifyRequest}. */
export interface PreparedLevels {
  /** One level per requested ratio. */
  levels: RawLevel[];
  /** Index ranges (with material index) the levels' `rangeCounts` refer to. */
  ranges: PreparedRange[];
  triangleCount: number;
  vertexCount: number;
  /** Welded attributes when the input was not indexed (see `PreparedArrays.welded`). */
  welded: Record<string, WeldedAttribute> | null;
}

/** Message sent back from a simplification worker. */
export type SimplifyResponse =
  | { id: number; ok: true; result: RawLevel[] | PreparedLevels }
  | { id: number; ok: false; error: string };
