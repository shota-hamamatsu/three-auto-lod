import { SphereGeometry, TorusKnotGeometry } from 'three';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initSimplifier, simplifyArrays } from '../../src/simplify/simplifyCore.js';
import { prepareGeometry } from '../../src/simplify/simplifyGeometry.js';
import { handleSimplifyRequest } from '../../src/worker/handleSimplifyRequest.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';

beforeAll(async () => {
  await initSimplifier();
});

beforeEach(() => {
  FakeWorker.reset();
});

const createPool = (size: number): SimplifyWorkerPool =>
  new SimplifyWorkerPool({ size, createWorker: () => new FakeWorker() });

describe('handleSimplifyRequest', () => {
  it('returns an error response instead of throwing', async () => {
    const prepared = prepareGeometry(new SphereGeometry(1, 16, 8));
    const { response, transfer } = await handleSimplifyRequest({
      id: 7,
      kind: 'simplify',
      input: { ...prepared, positions: new Float32Array(0) },
      ratios: [0.5],
      options: {},
    });
    expect(response.id).toBe(7);
    expect(response.ok).toBe(false);
    expect(transfer).toEqual([]);
  });
});

describe('SimplifyWorkerPool', () => {
  it('produces the same result as the synchronous path', async () => {
    const geometry = new TorusKnotGeometry(1, 0.3, 256, 32);
    const expected = [0.5, 0.1].map((r) => simplifyArrays(prepareGeometry(geometry), r));

    const pool = createPool(2);
    const levels = await pool.simplify(prepareGeometry(geometry), [0.5, 0.1]);
    pool.dispose();

    expect(levels.map((l) => l.triangleCount)).toEqual(expected.map((l) => l.triangleCount));
    expect(levels.map((l) => l.error)).toEqual(expected.map((l) => l.error));
    expect(Array.from(levels[0]!.indices)).toEqual(Array.from(expected[0]!.indices));
  });

  it('transfers input buffers to the worker', async () => {
    const prepared = prepareGeometry(new SphereGeometry(1, 32, 16));
    const pool = createPool(1);
    const promise = pool.simplify(prepared, [0.5]);
    expect(prepared.indices.byteLength).toBe(0);
    expect(prepared.positions.byteLength).toBe(0);
    await promise;
    pool.dispose();
  });

  it('never creates more workers than its size and processes the whole queue', async () => {
    const pool = createPool(2);
    const jobs = Array.from({ length: 5 }, (_, i) =>
      pool.simplify(prepareGeometry(new SphereGeometry(1, 32 + i, 16)), [0.5]),
    );
    expect(FakeWorker.instances).toHaveLength(2);
    expect(pool.pending).toBe(3);
    const results = await Promise.all(jobs);
    expect(results).toHaveLength(5);
    expect(FakeWorker.instances.reduce((n, w) => n + w.received, 0)).toBe(5);
    pool.dispose();
  });

  it('rejects the task of a crashed worker and replaces the worker', async () => {
    const pool = createPool(1);
    const first = pool.simplify(prepareGeometry(new SphereGeometry(1, 16, 8)), [0.5]);
    FakeWorker.instances[0]!.crashNext = true;
    const second = pool.simplify(prepareGeometry(new SphereGeometry(1, 16, 8)), [0.5]);

    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toHaveLength(1);
    expect(FakeWorker.instances).toHaveLength(2);
    expect(FakeWorker.instances[0]!.terminated).toBe(true);
    pool.dispose();
  });

  it('rejects running and queued tasks on dispose and terminates workers', async () => {
    const pool = createPool(1);
    const running = pool.simplify(prepareGeometry(new SphereGeometry(1, 16, 8)), [0.5]);
    const queued = pool.simplify(prepareGeometry(new SphereGeometry(1, 16, 8)), [0.5]);
    pool.dispose();
    await expect(running).rejects.toThrow('disposed');
    await expect(queued).rejects.toThrow('disposed');
    expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true);
    await expect(pool.simplify(prepareGeometry(new SphereGeometry()), [0.5])).rejects.toThrow();
  });
});
