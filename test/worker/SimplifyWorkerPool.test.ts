import { SphereGeometry, TorusKnotGeometry, type BufferGeometry } from 'three';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RawGeometry } from '../../src/simplify/prepareCore.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { toRawGeometry } from '../../src/simplify/simplifyGeometry.js';
import {
  createSimplifyWorker,
  distribute,
  SimplifyWorkerPool,
} from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';

beforeAll(async () => {
  await initSimplifier();
});

beforeEach(() => {
  FakeWorker.reset();
});

const createPool = (size: number): SimplifyWorkerPool =>
  new SimplifyWorkerPool({ size, createWorker: () => new FakeWorker() });

/** A job for one worker (the pool handles every kind of job alike). */
function sphereJob(
  pool: SimplifyWorkerPool,
  widthSegments = 16,
  signal?: AbortSignal,
): Promise<Float32Array> {
  const geometry = new SphereGeometry(1, widthSegments, 8);
  const { raw, transfer } = toRawGeometry(geometry, { forTransfer: true });
  return pool.borderPositions(raw, transfer, signal);
}

describe('createSimplifyWorker', () => {
  it('starts the bundled worker as a named module worker', () => {
    const created: [URL, WorkerOptions][] = [];
    class StubWorker {
      constructor(url: URL, options: WorkerOptions) {
        created.push([url, options]);
      }
    }
    vi.stubGlobal('Worker', StubWorker);
    try {
      expect(createSimplifyWorker()).toBeInstanceOf(StubWorker);
    } finally {
      vi.unstubAllGlobals();
    }
    const [url, options] = created[0]!;
    expect(url.pathname).toMatch(/\/worker\/simplify\.worker\.js$/);
    expect(options).toEqual({ type: 'module', name: 'three-auto-lod-simplify' });
  });
});

describe('SimplifyWorkerPool', () => {
  it('transfers input buffers to the worker', async () => {
    const { raw } = toRawGeometry(new SphereGeometry(1, 32, 16));
    const transfer = [
      raw.attributes.position!.array.buffer as ArrayBuffer,
      raw.index!.buffer as ArrayBuffer,
    ];
    const pool = createPool(1);
    const promise = pool.borderPositions(raw, transfer);
    expect(raw.attributes.position!.array.byteLength).toBe(0);
    expect(raw.index!.byteLength).toBe(0);
    await promise;
    pool.dispose();
  });

  it('never creates more workers than its size and processes the whole queue', async () => {
    const pool = createPool(2);
    const jobs = Array.from({ length: 5 }, (_, i) => sphereJob(pool, 32 + i));
    expect(FakeWorker.instances).toHaveLength(2);
    expect(pool.pending).toBe(3);
    const results = await Promise.all(jobs);
    expect(results).toHaveLength(5);
    expect(FakeWorker.instances.reduce((n, w) => n + w.received, 0)).toBe(5);
    pool.dispose();
  });

  it('rejects the task of a crashed worker and replaces the worker', async () => {
    const pool = createPool(1);
    const first = sphereJob(pool);
    FakeWorker.instances[0]!.crashNext = true;
    const second = sphereJob(pool);

    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toBeInstanceOf(Float32Array);
    expect(FakeWorker.instances).toHaveLength(2);
    expect(FakeWorker.instances[0]!.terminated).toBe(true);
    pool.dispose();
  });

  it('rejects the task whose request or response cannot be read and stays usable', async () => {
    const pool = createPool(1);
    const first = sphereJob(pool);
    FakeWorker.instances[0]!.unreadableRequestNext = true;
    await expect(first).rejects.toThrow('unreadable request');
    const second = sphereJob(pool);
    FakeWorker.instances[0]!.unreadableResponseNext = true;
    await expect(second).rejects.toThrow('Could not read');
    await expect(sphereJob(pool)).resolves.toBeInstanceOf(Float32Array);
    expect(FakeWorker.instances).toHaveLength(1); // the worker itself is fine
    pool.dispose();
  });

  it('rejects a job that cannot be split instead of losing it', async () => {
    const pool = new SimplifyWorkerPool({
      size: 2,
      createWorker: () => new FakeWorker(),
      parallelLevelsMinTriangles: 0,
    });
    vi.stubGlobal(
      'MessageChannel',
      class {
        constructor() {
          throw new Error('no channels');
        }
      },
    );
    try {
      const { raw, transfer } = toRawGeometry(new SphereGeometry(1, 16, 8), { forTransfer: true });
      await expect(pool.prepareAndSimplify(raw, [0.5, 0.25], {}, transfer)).rejects.toThrow(
        'no channels',
      );
    } finally {
      vi.unstubAllGlobals();
    }
    await expect(sphereJob(pool)).resolves.toBeInstanceOf(Float32Array);
    pool.dispose();
  });

  it('rejects running and queued tasks on dispose and terminates workers', async () => {
    await disposeTest();
  });

  it('cancels a queued task on abort without touching the running one', async () => {
    const pool = createPool(1);
    const running = sphereJob(pool);
    const controller = new AbortController();
    const queued = sphereJob(pool, 16, controller.signal);
    expect(pool.pending).toBe(1);
    controller.abort();
    expect(pool.pending).toBe(0);
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    await expect(running).resolves.toBeInstanceOf(Float32Array);
    expect(FakeWorker.instances[0]!.terminated).toBe(false);
    pool.dispose();
  });

  it('terminates the worker of a running task on abort and stays usable', async () => {
    const pool = createPool(1);
    const controller = new AbortController();
    const running = sphereJob(pool, 16, controller.signal);
    const next = sphereJob(pool);
    controller.abort(new Error('stop'));
    await expect(running).rejects.toThrow('stop');
    await expect(next).resolves.toBeInstanceOf(Float32Array);
    expect(FakeWorker.instances[0]!.terminated).toBe(true);
    expect(FakeWorker.instances).toHaveLength(2);
    // Already aborted signals reject without dispatching.
    await expect(sphereJob(pool, 16, AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(FakeWorker.instances).toHaveLength(2);
    pool.dispose();
  });
});

const ratios = [0.5, 0.25, 0.1, 0.03];
const rawOf = (geometry: BufferGeometry) => toRawGeometry(geometry, { forTransfer: true });
const createParallelPool = (size: number, createWorker = () => new FakeWorker()) =>
  new SimplifyWorkerPool({ size, createWorker, parallelLevelsMinTriangles: 0 });

describe('distribute', () => {
  it('spreads ratios round-robin and gives the preparing worker the smallest share', () => {
    expect(distribute(4, 4)).toEqual([[3], [0], [1], [2]]);
    expect(distribute(4, 1)).toEqual([[0, 1, 2, 3]]);
    const groups = distribute(5, 3);
    expect(groups.flat().sort()).toEqual([0, 1, 2, 3, 4]);
    expect(groups[0]!.length).toBe(Math.min(...groups.map((g) => g.length)));
  });
});

describe('SimplifyWorkerPool level parallelism', () => {
  it('splits the levels of a large geometry over idle workers with the same result', async () => {
    const geometry = new TorusKnotGeometry(1, 0.3, 256, 32);
    const single = new SimplifyWorkerPool({ size: 1, createWorker: () => new FakeWorker() });
    const { raw: r1, transfer: t1 } = rawOf(geometry);
    const expected = await single.prepareAndSimplify(r1, ratios, {}, t1);
    single.dispose();
    FakeWorker.reset();

    const pool = createParallelPool(4);
    const { raw, transfer } = rawOf(geometry);
    const result = await pool.prepareAndSimplify(raw, ratios, {}, transfer);
    pool.dispose();

    expect(FakeWorker.instances).toHaveLength(4);
    expect(FakeWorker.instances.map((w) => w.kinds)).toEqual([
      ['prepareAndSimplify'],
      ['simplifyFromPort'],
      ['simplifyFromPort'],
      ['simplifyFromPort'],
    ]);
    expect(result.levels.map((l) => l.triangleCount)).toEqual(
      expected.levels.map((l) => l.triangleCount),
    );
    expect(result.levels.map((l) => l.error)).toEqual(expected.levels.map((l) => l.error));
    expect(Array.from(result.levels[3]!.indices)).toEqual(Array.from(expected.levels[3]!.indices));
    expect(result.ranges).toEqual(expected.ranges);
  });

  it('only takes the workers that are idle and never waits for busy ones', async () => {
    const pool = createParallelPool(4);
    const busy = sphereJob(pool, 64);
    const { raw, transfer } = rawOf(new TorusKnotGeometry(1, 0.3, 128, 16));
    const parallel = pool.prepareAndSimplify(raw, ratios, {}, transfer);
    // 1 worker for `busy`, the 3 remaining ones for `parallel`.
    expect(FakeWorker.instances.reduce((n, w) => n + w.received, 0)).toBe(4);
    const [, result] = await Promise.all([busy, parallel]);
    expect(result.levels).toHaveLength(4);
    expect(result.levels.every((l) => l.triangleCount > 0)).toBe(true);
    pool.dispose();
  });

  it('keeps small geometries on a single worker', async () => {
    const pool = new SimplifyWorkerPool({ size: 4, createWorker: () => new FakeWorker() });
    const { raw, transfer } = rawOf(new SphereGeometry(1, 32, 16)); // < 100k triangles
    await pool.prepareAndSimplify(raw, ratios, {}, transfer);
    expect(FakeWorker.instances).toHaveLength(1);
    pool.dispose();
  });

  it('propagates a preparation error to helpers and keeps the pool usable', async () => {
    const pool = createParallelPool(3);
    const broken: RawGeometry = {
      attributes: {},
      index: null,
      groups: [],
      drawRange: { start: 0, count: Infinity },
    };
    await expect(pool.prepareAndSimplify(broken, ratios)).rejects.toThrow('no 3D position');
    const { raw, transfer } = rawOf(new SphereGeometry(1, 32, 16));
    await expect(pool.prepareAndSimplify(raw, ratios, {}, transfer)).resolves.toBeDefined();
    pool.dispose();
  });

  it('terminates waiting helpers when the preparing worker crashes', async () => {
    let created = 0;
    const pool = createParallelPool(3, () => {
      const worker = new FakeWorker();
      worker.crashNext = created++ === 0; // the first worker prepares
      return worker;
    });
    const { raw, transfer } = rawOf(new SphereGeometry(1, 32, 16));
    await expect(pool.prepareAndSimplify(raw, ratios, {}, transfer)).rejects.toThrow('boom');
    expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true);
    expect(pool.workerCount).toBe(0);

    const again = rawOf(new SphereGeometry(1, 32, 16));
    await expect(
      pool.prepareAndSimplify(again.raw, ratios, {}, again.transfer),
    ).resolves.toBeDefined();
    pool.dispose();
  });
});

async function disposeTest(): Promise<void> {
  const pool = createPool(1);
  const running = sphereJob(pool);
  const queued = sphereJob(pool);
  pool.dispose();
  await expect(running).rejects.toThrow('disposed');
  await expect(queued).rejects.toThrow('disposed');
  expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true);
  await expect(sphereJob(pool)).rejects.toThrow();
}
