import { prepareArrays } from '../simplify/prepareCore.js';
import {
  compactIndices,
  initSimplifier,
  simplifyArrays,
  type RawLevel,
} from '../simplify/simplifyCore.js';
import type { PreparedLevels, SimplifyRequest, SimplifyResponse } from './protocol.js';

/**
 * Processes one {@link SimplifyRequest}. Runs inside the worker, but is kept free of
 * worker globals so that it can be tested (and used as an in-process fallback).
 */
export async function handleSimplifyRequest(
  request: SimplifyRequest,
): Promise<{ response: SimplifyResponse; transfer: ArrayBuffer[] }> {
  try {
    await initSimplifier();
    if (request.kind === 'simplify') {
      const vertexCount = request.input.positions.length / 3;
      const levels = request.ratios.map((ratio) =>
        compactIndices(simplifyArrays(request.input, ratio, request.options), vertexCount),
      );
      return {
        response: { id: request.id, ok: true, result: levels },
        transfer: levelBuffers(levels),
      };
    }

    const prepared = prepareArrays(request.geometry, request.options);
    const levels = request.ratios.map((ratio) =>
      compactIndices(simplifyArrays(prepared, ratio, request.options), prepared.vertexCount),
    );
    const result: PreparedLevels = {
      levels,
      ranges: prepared.ranges,
      triangleCount: prepared.triangleCount,
      vertexCount: prepared.vertexCount,
      welded: prepared.welded,
    };
    const transfer = levelBuffers(levels);
    if (prepared.welded) {
      for (const a of Object.values(prepared.welded)) transfer.push(a.array.buffer as ArrayBuffer);
    }
    return { response: { id: request.id, ok: true, result }, transfer };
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

function levelBuffers(levels: readonly RawLevel[]): ArrayBuffer[] {
  return levels.map((l) => l.indices.buffer as ArrayBuffer);
}
