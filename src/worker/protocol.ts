import type { CoreSimplifyOptions, RawLevel, SimplifyInput } from '../simplify/simplifyCore.js';

/** Message sent from the main thread to a simplification worker. */
export interface SimplifyRequest {
  id: number;
  input: SimplifyInput;
  /** One level is produced per ratio, in the same order. */
  ratios: number[];
  options: CoreSimplifyOptions;
}

/** Message sent back from a simplification worker. */
export type SimplifyResponse =
  { id: number; ok: true; levels: RawLevel[] } | { id: number; ok: false; error: string };
