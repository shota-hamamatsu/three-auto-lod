import {
  Color,
  DataUtils,
  MeshBasicMaterial,
  SphereGeometry,
  Texture,
  TorusKnotGeometry,
  type BufferGeometry,
  type Material,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { createMergeJob, MaterialTable } from '../../src/hlod/mergeMeshes.js';
import type { PreparedLevels, MergedProxy } from '../../src/worker/protocol.js';
import type { RawLevel } from '../../src/simplify/simplifyCore.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { toRawGeometry } from '../../src/simplify/simplifyGeometry.js';
import { handleSimplifyRequest } from '../../src/worker/handleSimplifyRequest.js';

beforeAll(async () => {
  await initSimplifier();
});

const knot = (): TorusKnotGeometry => new TorusKnotGeometry(1, 0.3, 64, 8);

/** Result of a successful response. */
async function resultOf<T>(request: Parameters<typeof handleSimplifyRequest>[0]): Promise<{
  result: T;
  transfer: ArrayBuffer[];
}> {
  const { response, transfer } = await handleSimplifyRequest(request);
  if (!response.ok) throw new Error(response.error);
  expect(response.id).toBe(request.id);
  return { result: response.result as T, transfer };
}

describe('handleSimplifyRequest', () => {
  it('returns an error response instead of throwing', async () => {
    const { response, transfer } = await handleSimplifyRequest({
      id: 7,
      kind: 'borders',
      geometry: { attributes: {}, index: null, groups: [], drawRange: { start: 0, count: 0 } },
    });
    expect(response.id).toBe(7);
    expect(response.ok).toBe(false);
    expect(transfer).toEqual([]);
  });

  it('prepares and simplifies, transferring the level indices', async () => {
    const { raw } = toRawGeometry(knot());
    const { result, transfer } = await resultOf<PreparedLevels>({
      id: 1,
      kind: 'prepareAndSimplify',
      geometry: raw,
      ratios: [0.5, 0.25],
      options: {},
      shareWith: [],
    });
    expect(result.levels).toHaveLength(2);
    expect(result.levels[1]!.triangleCount).toBeLessThan(result.levels[0]!.triangleCount);
    expect(result.levels[0]!.triangleCount).toBeLessThan(result.triangleCount);
    // Indexed input is not welded.
    expect(result.welded).toBeNull();
    expect(transfer).toEqual(result.levels.map((l) => l.indices.buffer));
  });

  it('transfers the welded attributes of non-indexed input', async () => {
    const { raw } = toRawGeometry(knot().toNonIndexed());
    const { result, transfer } = await resultOf<PreparedLevels>({
      id: 2,
      kind: 'prepareAndSimplify',
      geometry: raw,
      ratios: [0.5],
      options: {},
      shareWith: [],
    });
    expect(result.welded).not.toBeNull();
    const welded = Object.values(result.welded!).map((a) => a.array.buffer);
    expect(transfer).toEqual([result.levels[0]!.indices.buffer, ...welded]);
  });

  it('shares the prepared input with helpers that simplify the other levels', async () => {
    const { raw } = toRawGeometry(knot());
    const alone = await resultOf<PreparedLevels>({
      id: 3,
      kind: 'prepareAndSimplify',
      geometry: toRawGeometry(knot()).raw,
      ratios: [0.5, 0.25],
      options: {},
      shareWith: [],
    });
    const channel = new MessageChannel();
    const helper = resultOf<RawLevel[]>({
      id: 5,
      kind: 'simplifyFromPort',
      port: channel.port2,
      ratios: [0.25],
      options: {},
    });
    const preparer = await resultOf<PreparedLevels>({
      id: 4,
      kind: 'prepareAndSimplify',
      geometry: raw,
      ratios: [0.5],
      options: {},
      shareWith: [channel.port1],
    });
    const { result: helped } = await helper;
    expect(preparer.result.levels[0]!.triangleCount).toBe(alone.result.levels[0]!.triangleCount);
    expect(helped).toHaveLength(1);
    expect(helped[0]!.triangleCount).toBe(alone.result.levels[1]!.triangleCount);
    expect([...helped[0]!.indices]).toEqual([...alone.result.levels[1]!.indices]);
  });

  it('passes a preparation error on to the helpers', async () => {
    const channel = new MessageChannel();
    const helper = handleSimplifyRequest({
      id: 9,
      kind: 'simplifyFromPort',
      port: channel.port2,
      ratios: [0.25],
      options: {},
    });
    const { response } = await handleSimplifyRequest({
      id: 8,
      kind: 'prepareAndSimplify',
      geometry: { attributes: {}, index: null, groups: [], drawRange: { start: 0, count: 0 } },
      ratios: [0.5],
      options: {},
      shareWith: [channel.port1],
    });
    expect(response.ok).toBe(false);
    const helped = (await helper).response;
    expect(helped).toMatchObject({ id: 9, ok: false });
    expect(helped.ok === false && helped.error).toBe(response.ok === false && response.error);
  });

  describe('mergeAndSimplify', () => {
    const plain = new MeshBasicMaterial();
    const request = (
      quantize: boolean,
      material: Material = plain,
      geometry: BufferGeometry = new SphereGeometry(1, 32, 16),
    ): Parameters<typeof handleSimplifyRequest>[0] => {
      const bake = { material, colorOf: () => new Color(1, 0.5, 0) };
      const job = createMergeJob([{ geometry, matrix: null, material }], new MaterialTable(), {
        bake,
      });
      return {
        id: 10,
        kind: 'mergeAndSimplify',
        geometries: job.geometries,
        inputs: job.inputs,
        bake: true,
        atlas: false,
        ratio: 0.25,
        options: {},
        quantize,
      };
    };

    it('returns a proxy with only the vertices it uses, transferring its buffers', async () => {
      const { result, transfer } = await resultOf<MergedProxy>(request(false));
      const position = result.attributes.position!;
      const used = new Set(result.indices);
      expect(used.size).toBe(position.array.length / 3);
      expect(Math.max(...used)).toBe(used.size - 1);
      expect(result.rangeCounts.reduce((a, b) => a + b, 0)).toBe(result.indices.length);
      expect(result.indices.length / 3).toBeLessThan(32 * 16 * 2 * 0.3);
      expect(result.attributes.normal!.array).toBeInstanceOf(Float32Array);
      expect(transfer).toEqual([
        result.indices.buffer,
        ...Object.values(result.attributes).map((a) => a.array.buffer),
      ]);
    });

    it('quantizes normals to Int8 and colors to Uint8, 4 components each', async () => {
      const { result } = await resultOf<MergedProxy>(request(true));
      const normal = result.attributes.normal!;
      const color = result.attributes.color!;
      expect(normal).toMatchObject({ itemSize: 4, normalized: true });
      expect(normal.array).toBeInstanceOf(Int8Array);
      expect(color).toMatchObject({ itemSize: 4, normalized: true });
      expect(color.array).toBeInstanceOf(Uint8Array);
      expect([...color.array.slice(0, 4)]).toEqual([255, 128, 0, 255]);
      const n = normal.array;
      expect(n[3]).toBe(0);
      expect(Math.hypot(n[0]!, n[1]!, n[2]!) / 127).toBeCloseTo(1, 1);
      expect(result.attributes.position!.array).toBeInstanceOf(Float32Array);
      // The material reads no UVs.
      expect(result.attributes.uv).toBeUndefined();
    });

    it('stores UVs within [-1, 1] as half floats, others as Float32', async () => {
      const textured = new MeshBasicMaterial({ map: new Texture() });
      const { result } = await resultOf<MergedProxy>(request(true, textured));
      const uv = result.attributes.uv!;
      expect(uv).toMatchObject({ itemSize: 2, float16: true });
      expect(uv.array).toBeInstanceOf(Uint16Array);
      const half = uv.array as Uint16Array;
      const position = result.attributes.position!.array;
      // Sphere UVs: u from the angle around y, v from the height.
      for (let i = 0; i < 20; i++) {
        expect(DataUtils.fromHalfFloat(half[i * 2 + 1]!)).toBeCloseTo(
          0.5 + Math.asin(position[i * 3 + 1]!) / Math.PI,
          1,
        );
        expect(DataUtils.fromHalfFloat(half[i * 2]!)).toBeGreaterThanOrEqual(0);
      }

      const tiled = new SphereGeometry(1, 32, 16);
      tiled
        .getAttribute('uv')
        .array.forEach((_, i, a) => ((a as Float32Array)[i] = (a[i] as number) * 4));
      const repeat = (await resultOf<MergedProxy>(request(true, textured, tiled))).result;
      expect(repeat.attributes.uv!.array).toBeInstanceOf(Float32Array);
      expect(repeat.attributes.uv!.float16).toBe(false);
    });
  });
});
