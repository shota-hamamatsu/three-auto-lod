import { compactVertices, prepareArrays, rawAttributesOf } from '../simplify/prepareCore.js';
import {
  compactIndices,
  initSimplifier,
  simplifyArrays,
  type CoreSimplifyOptions,
  type RawLevel,
  type SimplifyInput,
} from '../simplify/simplifyCore.js';
import type { CompactedMesh } from '../simplify/prepareCore.js';
import type {
  PreparedLevels,
  SharedInputMessage,
  SimplifyRequest,
  SimplifyResponse,
} from './protocol.js';

type Handled = { response: SimplifyResponse; transfer: ArrayBuffer[] };

/**
 * Processes one {@link SimplifyRequest}. Runs inside the worker, but is kept free of
 * worker globals so that it can be tested (and used as an in-process fallback).
 */
export async function handleSimplifyRequest(request: SimplifyRequest): Promise<Handled> {
  try {
    await initSimplifier();
    switch (request.kind) {
      case 'simplify':
        return levelsResponse(
          request.id,
          simplifyAll(
            request.input,
            request.input.positions.length / 3,
            request.ratios,
            request.options,
          ),
        );
      case 'simplifyFromPort': {
        const message = await receive(request.port);
        if (!message.ok) throw new Error(message.error);
        return levelsResponse(
          request.id,
          simplifyAll(message.input, message.vertexCount, request.ratios, request.options),
        );
      }
      case 'prepareAndSimplify':
        return prepareAndSimplify(request);
    }
  } catch (error) {
    if (request.kind === 'prepareAndSimplify') {
      // Unblock helpers waiting for the prepared input.
      broadcast(request.shareWith, { ok: false, error: messageOf(error) });
    }
    return {
      response: { id: request.id, ok: false, error: messageOf(error) },
      transfer: [],
    };
  }
}

function prepareAndSimplify(
  request: Extract<SimplifyRequest, { kind: 'prepareAndSimplify' }>,
): Handled {
  const prepared = prepareArrays(request.geometry, request.options);
  const input: SimplifyInput = {
    indices: prepared.indices,
    positions: prepared.positions,
    attributes: prepared.attributes,
    attributeStride: prepared.attributeStride,
    attributeWeights: prepared.attributeWeights,
    vertexLock: prepared.vertexLock,
    ranges: prepared.ranges.map(({ start, count }) => ({ start, count })),
  };
  // Cloning for helpers happens here, on this worker thread (not on the main thread).
  broadcast(request.shareWith, { ok: true, input, vertexCount: prepared.vertexCount });

  let levels = simplifyAll(input, prepared.vertexCount, request.ratios, request.options);
  let levelAttributes: PreparedLevels['levelAttributes'] = null;
  if (request.compact) {
    const source = prepared.welded ? rawAttributesOf(prepared.welded) : request.geometry.attributes;
    const compacted = levels.map((level) => compactVertices(level.indices, source));
    levels = levels.map((level, i) => ({
      ...level,
      indices: (compacted[i] as CompactedMesh).indices,
    }));
    levelAttributes = compacted.map((c) => c.attributes);
  }
  const welded = request.compact ? null : prepared.welded;
  const result: PreparedLevels = {
    levels,
    ranges: prepared.ranges,
    triangleCount: prepared.triangleCount,
    vertexCount: prepared.vertexCount,
    welded,
    levelAttributes,
  };
  const transfer = levels.map((l) => l.indices.buffer as ArrayBuffer);
  for (const set of [welded, ...(levelAttributes ?? [])]) {
    if (!set) continue;
    for (const a of Object.values(set)) transfer.push(a.array.buffer as ArrayBuffer);
  }
  return { response: { id: request.id, ok: true, result }, transfer };
}

function simplifyAll(
  input: SimplifyInput,
  vertexCount: number,
  ratios: readonly number[],
  options: CoreSimplifyOptions,
): RawLevel[] {
  return ratios.map((ratio) => compactIndices(simplifyArrays(input, ratio, options), vertexCount));
}

function levelsResponse(id: number, levels: RawLevel[]): Handled {
  return {
    response: { id, ok: true, result: levels },
    transfer: levels.map((l) => l.indices.buffer as ArrayBuffer),
  };
}

function broadcast(ports: readonly MessagePort[], message: SharedInputMessage): void {
  for (const port of ports) {
    port.postMessage(message);
    port.close();
  }
}

function receive(port: MessagePort): Promise<SharedInputMessage> {
  return new Promise((resolve) => {
    port.onmessage = (event: MessageEvent<SharedInputMessage>) => {
      port.close();
      resolve(event.data);
    };
    port.start();
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
