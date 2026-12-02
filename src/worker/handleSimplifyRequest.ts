import { initSimplifier, simplifyArrays } from '../simplify/simplifyCore.js';
import type { SimplifyRequest, SimplifyResponse } from './protocol.js';

/**
 * Processes one {@link SimplifyRequest}. Runs inside the worker, but is kept free of
 * worker globals so that it can be tested (and used as an in-process fallback).
 */
export async function handleSimplifyRequest(
  request: SimplifyRequest,
): Promise<{ response: SimplifyResponse; transfer: ArrayBuffer[] }> {
  try {
    await initSimplifier();
    const levels = request.ratios.map((ratio) =>
      simplifyArrays(request.input, ratio, request.options),
    );
    return {
      response: { id: request.id, ok: true, levels },
      transfer: levels.map((l) => l.indices.buffer as ArrayBuffer),
    };
  } catch (error) {
    return {
      response: {
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      },
      transfer: [],
    };
  }
}
