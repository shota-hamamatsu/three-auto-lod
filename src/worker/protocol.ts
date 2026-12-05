import type {
  PreparedRange,
  PrepareOptions,
  RawGeometry,
  WeldedAttribute,
} from '../simplify/prepareCore.js';
import type { EncodedArray } from '../io/decodeCore.js';
import type { MergeInput } from '../simplify/mergeCore.js';
import type { TypedArray } from '../simplify/prepareCore.js';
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
  /** Ratios simplified by this worker (may be empty when all levels go to helpers). */
  ratios: number[];
  options: CoreSimplifyOptions & PrepareOptions;
  /**
   * Ports to helper workers. After preparing, the worker posts a {@link SharedInputMessage}
   * to each port so that helpers can simplify other levels in parallel.
   */
  shareWith: MessagePort[];
  /**
   * Return each level with its own compacted vertex buffers (only referenced vertices)
   * instead of indices into the input. Requires all ratios on this worker (no helpers).
   */
  compact: boolean;
}

/** Simplify input that another worker prepares and sends through `port`. */
export interface SimplifyFromPortRequest {
  id: number;
  kind: 'simplifyFromPort';
  port: MessagePort;
  ratios: number[];
  options: CoreSimplifyOptions;
}

/**
 * Merge meshes (`mergeArrays`), then prepare, simplify and compact the result once
 * (HLOD proxies). The result is a {@link PreparedLevels} with `levelAttributes`.
 */
export interface MergeAndSimplifyRequest {
  id: number;
  kind: 'mergeAndSimplify';
  geometries: RawGeometry[];
  inputs: MergeInput[];
  /** Write baked vertex colors (see `MergeArraysOptions.bake`). */
  bake: boolean;
  /** Write the atlas tile attribute (see `MergeArraysOptions.atlas`). */
  atlas: boolean;
  ratio: number;
  options: CoreSimplifyOptions & PrepareOptions;
  /**
   * Store normals as normalized Int8 and colors as normalized Uint8 (4 components each,
   * for alignment) instead of Float32.
   */
  quantize: boolean;
}

/** Find the open-border positions of a geometry (`borderPositions`); result: Float32Array. */
export interface BorderPositionsRequest {
  id: number;
  kind: 'borders';
  geometry: RawGeometry;
}

/**
 * Decode arrays of saved data (`decodeArrays`); result: the decoded arrays in the same
 * order (each with its own buffer).
 */
export interface DecodeArraysRequest {
  id: number;
  kind: 'decode';
  /** Stored bytes of the arrays (transferred). */
  data: ArrayBuffer;
  arrays: EncodedArray[];
}

/** Message sent worker-to-worker through a `shareWith` port. */
export type SharedInputMessage =
  { ok: true; input: SimplifyInput; vertexCount: number } | { ok: false; error: string };

/** Message sent from the main thread to a simplification worker. */
export type SimplifyRequest =
  | SimplifyArraysRequest
  | PrepareAndSimplifyRequest
  | SimplifyFromPortRequest
  | MergeAndSimplifyRequest
  | BorderPositionsRequest
  | DecodeArraysRequest;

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
  /**
   * With `compact`: the vertex attributes of each level (same order as `levels`); the level
   * indices then refer to these. `welded` is null in that case.
   */
  levelAttributes: Record<string, WeldedAttribute>[] | null;
}

/** Message sent back from a simplification worker. */
export type SimplifyResponse =
  | { id: number; ok: true; result: RawLevel[] | PreparedLevels | Float32Array | TypedArray[] }
  | { id: number; ok: false; error: string };
