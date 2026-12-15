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
 * (HLOD proxies). The result is a {@link MergedProxy}.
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
}

/**
 * Result of a {@link MergeAndSimplifyRequest}: the simplified proxy with its own vertex
 * buffers (only the vertices it uses).
 */
export interface MergedProxy {
  /** Indices into {@link attributes}, all ranges concatenated in range order. */
  indices: Uint16Array | Uint32Array;
  /** Index count per range (same order as `ranges`). */
  rangeCounts: number[];
  /** Index ranges of the merged input, with their material index. */
  ranges: PreparedRange[];
  /** Approximate geometric deviation from the merged input, in local units. */
  error: number;
  attributes: Record<string, WeldedAttribute>;
}

/** Message sent back from a simplification worker. */
/**
 * Response id of a request the worker could not read (its `messageerror`): it fails the request the
 * worker is running (a worker runs one at a time).
 */
export const UNREADABLE_REQUEST_ID = 0;

export type SimplifyResponse =
  | {
      id: number;
      ok: true;
      result: RawLevel[] | PreparedLevels | MergedProxy | Float32Array | TypedArray[];
    }
  | { id: number; ok: false; error: string };
