import { decodeArrays, decoderReady } from '../io/decodeCore.js';
import { borderPositions, mergeArrays } from '../simplify/mergeCore.js';
import {
  compactVertices,
  prepareArrays,
  rawAttributesOf,
  type PrepareOptions,
  type RawGeometry,
  type WeldedAttribute,
} from '../simplify/prepareCore.js';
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
    if (request.kind === 'decode') {
      await decoderReady();
      const result = decodeArrays(request.data, request.arrays);
      return {
        response: { id: request.id, ok: true, result },
        transfer: result.map((a) => a.buffer as ArrayBuffer),
      };
    }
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
        return prepareAndSimplify(
          request.id,
          request.geometry,
          request.ratios,
          request.options,
          request.shareWith,
          request.compact,
          false,
        );
      case 'mergeAndSimplify': {
        const merged = mergeArrays(request.geometries, request.inputs, {
          bake: request.bake,
          atlas: request.atlas,
        });
        return prepareAndSimplify(
          request.id,
          merged,
          [request.ratio],
          request.options,
          [],
          true,
          request.quantize,
        );
      }
      case 'borders': {
        const result = borderPositions(request.geometry);
        return {
          response: { id: request.id, ok: true, result },
          transfer: [result.buffer as ArrayBuffer],
        };
      }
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
  id: number,
  geometry: RawGeometry,
  ratios: readonly number[],
  options: CoreSimplifyOptions & PrepareOptions,
  shareWith: readonly MessagePort[],
  compact: boolean,
  quantize: boolean,
): Handled {
  const prepared = prepareArrays(geometry, options);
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
  broadcast(shareWith, { ok: true, input, vertexCount: prepared.vertexCount });

  let levels = simplifyAll(input, prepared.vertexCount, ratios, options);
  let levelAttributes: PreparedLevels['levelAttributes'] = null;
  if (compact) {
    const source = prepared.welded ? rawAttributesOf(prepared.welded) : geometry.attributes;
    const compacted = levels.map((level) => compactVertices(level.indices, source));
    levels = levels.map((level, i) => ({
      ...level,
      indices: (compacted[i] as CompactedMesh).indices,
    }));
    levelAttributes = compacted.map((c) =>
      quantize ? quantizeAttributes(c.attributes) : c.attributes,
    );
  }
  const welded = compact ? null : prepared.welded;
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
  return { response: { id, ok: true, result }, transfer };
}

/**
 * Stores Float32 normals as normalized Int8 and colors as normalized Uint8, with 4
 * components each (4-byte aligned vertex formats; the 4th normal component is 0, alpha 1).
 */
function quantizeAttributes(
  attributes: Record<string, WeldedAttribute>,
): Record<string, WeldedAttribute> {
  const out = { ...attributes };
  const pack = (
    a: WeldedAttribute | undefined,
    Ctor: Int8ArrayConstructor | Uint8ArrayConstructor,
    scale: number,
    fourth: number,
  ): WeldedAttribute | undefined => {
    if (!a || !(a.array instanceof Float32Array) || a.itemSize !== 3) return a;
    const count = a.array.length / 3;
    const array = new Ctor(count * 4);
    for (let v = 0; v < count; v++) {
      for (let c = 0; c < 3; c++) {
        const value = Math.min(
          1,
          Math.max(Ctor === Int8Array ? -1 : 0, a.array[v * 3 + c] as number),
        );
        array[v * 4 + c] = Math.round(value * scale);
      }
      array[v * 4 + 3] = fourth;
    }
    return { array, itemSize: 4, normalized: true, float16: false };
  };
  const normal = pack(attributes.normal, Int8Array, 127, 0);
  const color = pack(attributes.color, Uint8Array, 255, 255);
  if (normal) out.normal = normal;
  if (color) out.color = color;
  return out;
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
