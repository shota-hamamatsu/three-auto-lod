import { decodeArrays, decoderReady } from '../io/decodeCore.js';
import { borderPositions, mergeArrays } from '../simplify/mergeCore.js';
import {
  compactVertices,
  floatToHalf,
  prepareArrays,
  type PrepareOptions,
  type RawGeometry,
  type WeldedAttribute,
} from '../simplify/prepareCore.js';
import {
  initSimplifier,
  simplifyLevels,
  type CoreSimplifyOptions,
  type RawLevel,
  type SimplifyInput,
} from '../simplify/simplifyCore.js';
import type {
  MergeAndSimplifyRequest,
  MergedProxy,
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
      case 'simplifyFromPort': {
        const message = await receive(request.port);
        if (!message.ok) throw new Error(message.error);
        return levelsResponse(
          request.id,
          simplifyLevels(message.input, message.vertexCount, request.ratios, request.options),
        );
      }
      case 'prepareAndSimplify':
        return prepareAndSimplify(
          request.id,
          request.geometry,
          request.ratios,
          request.options,
          request.shareWith,
        );
      case 'mergeAndSimplify':
        return mergeAndSimplify(request);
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
): Handled {
  const prepared = prepareArrays(geometry, options);
  const input: SimplifyInput = {
    indices: prepared.indices,
    positions: prepared.positions,
    attributes: prepared.attributes,
    attributeStride: prepared.attributeStride,
    attributeWeights: prepared.attributeWeights,
    poses: prepared.poses,
    vertexLock: prepared.vertexLock,
    ranges: prepared.ranges.map(({ start, count }) => ({ start, count })),
  };
  // Cloning for helpers happens here, on this worker thread (not on the main thread).
  broadcast(shareWith, { ok: true, input, vertexCount: prepared.vertexCount });

  const levels = simplifyLevels(input, prepared.vertexCount, ratios, options);
  const result: PreparedLevels = {
    levels,
    ranges: prepared.ranges,
    triangleCount: prepared.triangleCount,
    vertexCount: prepared.vertexCount,
    welded: prepared.welded,
  };
  const transfer = levels.map((l) => l.indices.buffer as ArrayBuffer);
  for (const a of Object.values(prepared.welded ?? {}))
    transfer.push(a.array.buffer as ArrayBuffer);
  return { response: { id, ok: true, result }, transfer };
}

/**
 * Merges the meshes, simplifies the result once and gives it its own vertex buffers with only
 * the vertices it uses (HLOD proxies must not keep the merged input alive).
 */
function mergeAndSimplify(request: MergeAndSimplifyRequest): Handled {
  // Merged geometries are indexed, so preparing does not weld: the indices refer to `merged`.
  const merged = mergeArrays(request.geometries, request.inputs, {
    bake: request.bake,
    atlas: request.atlas,
  });
  const prepared = prepareArrays(merged, request.options);
  const level = simplifyLevels(prepared, prepared.vertexCount, [request.ratio], request.options)[0];
  if (!level) throw new Error('No simplified level.');
  const compacted = compactVertices(level.indices, merged.attributes);
  const attributes = request.quantize
    ? quantizeAttributes(compacted.attributes)
    : compacted.attributes;
  const result: MergedProxy = {
    indices: compacted.indices,
    rangeCounts: level.rangeCounts,
    ranges: prepared.ranges,
    error: level.error,
    attributes,
  };
  const transfer = [result.indices.buffer as ArrayBuffer];
  for (const a of Object.values(attributes)) transfer.push(a.array.buffer as ArrayBuffer);
  return { response: { id: request.id, ok: true, result }, transfer };
}

/**
 * Stores Float32 normals as normalized Int8 and colors as normalized Uint8, with 4
 * components each (4-byte aligned vertex formats; the 4th normal component is 0, alpha 1),
 * and UVs within [-1, 1] as half floats (steps of 2^-11 at most, a fraction of a texel).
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
  for (const name of ['uv', 'uv1']) {
    const uv = halfUv(attributes[name]);
    if (uv) out[name] = uv;
  }
  return out;
}

/** `a` as half floats, if it is a Float32 attribute within [-1, 1]. */
function halfUv(a: WeldedAttribute | undefined): WeldedAttribute | undefined {
  if (!a || !(a.array instanceof Float32Array) || a.float16) return undefined;
  const source = a.array;
  for (let i = 0; i < source.length; i++)
    if (!(Math.abs(source[i] as number) <= 1)) return undefined;
  const array = new Uint16Array(source.length);
  for (let i = 0; i < source.length; i++) array[i] = floatToHalf(source[i] as number);
  return { array, itemSize: a.itemSize, normalized: false, float16: true };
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
