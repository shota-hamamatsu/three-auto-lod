import { Box3, Matrix4, Mesh, PlaneGeometry, Vector3 } from 'three';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { nodeBorderLocks } from '../../src/hlod/borderLocks.js';
import type { HlodNode } from '../../src/hlod/Hlod.js';
import type { Item } from '../../src/hlod/hlodInputs.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { failFast } from '../../src/utils/failFast.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';

beforeAll(async () => {
  await initSimplifier();
});

afterEach(() => {
  FakeWorker.reset();
});

const node = (children: HlodNode[] = []): HlodNode => ({ children }) as unknown as HlodNode;

/** A 1 x 1 tile (one quad) of `geometry` centered at (x, 0, 0). */
function tile(geometry: PlaneGeometry, x: number): Item {
  const matrix = new Matrix4().makeTranslation(x, 0, 0);
  return { mesh: new Mesh(geometry), matrix, box: new Box3(), center: new Vector3(x, 0, 0) };
}

/** The locked positions of `node`, as sorted "x,y" strings. */
function lockedOf(locks: Map<HlodNode, Float32Array>, of: HlodNode): string[] {
  const array = locks.get(of) ?? new Float32Array();
  const out: string[] = [];
  for (let i = 0; i < array.length; i += 3) {
    expect(array[i + 2]).toBe(0);
    out.push(`${array[i]},${array[i + 1]}`);
  }
  return out.sort();
}

describe('nodeBorderLocks', () => {
  it('locks shared edges in every node that holds only one side of them', async () => {
    // Four tiles in a row (edges at x = 0.5, 1.5, 2.5): root -> a (0, 1), b (2, 3).
    const geometry = new PlaneGeometry(1, 1);
    const leaves = [node(), node(), node(), node()];
    const [l0, l1, l2, l3] = leaves as [HlodNode, HlodNode, HlodNode, HlodNode];
    const a = node([l0, l1]);
    const b = node([l2, l3]);
    const root = node([a, b]);
    const items = new Map<HlodNode, Item[]>(leaves.map((leaf, i) => [leaf, [tile(geometry, i)]]));

    const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
    const locks = await nodeBorderLocks(root, items, pool, failFast(undefined), () =>
      Promise.resolve(),
    );
    pool.dispose();

    const edge = (x: number): string[] => [`${x},-0.5`, `${x},0.5`];
    expect(lockedOf(locks, l0)).toEqual(edge(0.5));
    expect(lockedOf(locks, l1)).toEqual([...edge(0.5), ...edge(1.5)]);
    expect(lockedOf(locks, l2)).toEqual([...edge(1.5), ...edge(2.5)]);
    expect(lockedOf(locks, l3)).toEqual(edge(2.5));
    // The edge between the subtrees (not siblings), but not the edges inside them.
    expect(lockedOf(locks, a)).toEqual(edge(1.5));
    expect(lockedOf(locks, b)).toEqual(edge(1.5));
    expect(locks.has(root)).toBe(false);
    // The shared geometry's border is computed once.
    const jobs = FakeWorker.instances.flatMap((w) => w.kinds).filter((k) => k === 'borders');
    expect(jobs).toHaveLength(1);
  });

  it('locks nothing where tiles do not meet, and rejects when aborted', async () => {
    const geometry = new PlaneGeometry(1, 1);
    const leaves = [node(), node()];
    const root = node(leaves);
    const items = new Map<HlodNode, Item[]>([
      [leaves[0]!, [tile(geometry, 0)]],
      [leaves[1]!, [tile(geometry, 5)]],
    ]);
    const pool = new SimplifyWorkerPool({ size: 1, createWorker: () => new FakeWorker() });
    try {
      const noop = (): Promise<void> => Promise.resolve();
      expect((await nodeBorderLocks(root, items, pool, failFast(undefined), noop)).size).toBe(0);
      const controller = new AbortController();
      controller.abort(new Error('stop'));
      await expect(
        nodeBorderLocks(root, items, pool, failFast(controller.signal), noop),
      ).rejects.toThrow('stop');
    } finally {
      pool.dispose();
    }
  });
});
