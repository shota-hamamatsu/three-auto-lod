import {
  BoxGeometry,
  Group,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  MeshDepthMaterial,
  SphereGeometry,
  TorusKnotGeometry,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { AutoLod, isAutoLod } from '../../src/lod/AutoLod.js';
import { buildLod, buildLodAsync } from '../../src/lod/buildLod.js';
import { toRawGeometry } from '../../src/simplify/simplifyGeometry.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { countGeometryTriangles } from '../../src/utils/countTriangles.js';

beforeAll(async () => {
  await initSimplifier();
});

function createScene(): { root: Group; knot: Mesh } {
  const root = new Group();
  const parent = new Group();
  parent.name = 'parent';
  const knot = new Mesh(new TorusKnotGeometry(1, 0.3, 256, 32), new MeshBasicMaterial());
  knot.name = 'knot';
  knot.position.set(1, 2, 3);
  knot.scale.setScalar(2);
  const child = new Group();
  child.name = 'knotChild';
  knot.add(child);
  const small = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
  small.name = 'small';
  parent.add(small, knot);
  root.add(parent);
  return { root, knot };
}

describe('buildLod', () => {
  it('does not modify the input by default', () => {
    const { root, knot } = createScene();
    const result = buildLod(root);
    expect(result.root).not.toBe(root);
    expect(knot.parent?.name).toBe('parent');
    expect(root.getObjectByName('knot')).toBe(knot);
  });

  it('replaces large meshes with AutoLod, keeping transform, order and children', () => {
    const { root } = createScene();
    const { root: out, lods } = buildLod(root, { ratios: [0.5, 0.1] });

    expect(lods).toHaveLength(1);
    const lod = lods[0]!;
    expect(lod).toBeInstanceOf(AutoLod);
    expect(lod.name).toBe('knot');
    expect(lod.position.toArray()).toEqual([1, 2, 3]);
    expect(lod.scale.x).toBe(2);

    const parent = out.getObjectByName('parent')!;
    expect(parent.children.map((c) => c.name)).toEqual(['small', 'knot']);
    expect(lod.children.some((c) => c.name === 'knotChild')).toBe(true);

    expect(lod.levels).toHaveLength(3);
    const level0 = lod.levels[0]!.object as Mesh;
    expect(level0.position.toArray()).toEqual([0, 0, 0]);
    expect(level0.scale.x).toBe(1);
    const level1 = lod.levels[1]!.object as Mesh;
    expect(level1.material).toBe(level0.material);
    expect(lod.levelErrors[1]).toBeLessThanOrEqual(lod.levelErrors[2]!);
  });

  it('draws every level like the original (shadows, order, layers, shadow materials)', () => {
    const { root, knot } = createScene();
    knot.castShadow = true;
    knot.renderOrder = 3;
    knot.layers.set(2);
    knot.customDepthMaterial = new MeshDepthMaterial({ alphaTest: 0.5 });
    const { lods } = buildLod(root, { ratios: [0.5, 0.1] });
    for (const { object } of lods[0]!.levels) {
      expect(object.castShadow).toBe(true);
      expect(object.renderOrder).toBe(3);
      expect(object.layers.mask).toBe(knot.layers.mask);
      expect(object.customDepthMaterial).toBe(knot.customDepthMaterial);
    }
  });

  it('skips small meshes, and instanced and morphed ones when told so', () => {
    const root = new Group();
    root.add(new Mesh(new BoxGeometry()));
    root.add(new InstancedMesh(new SphereGeometry(1, 64, 32), new MeshBasicMaterial(), 4));
    const morphed = new Mesh(new SphereGeometry(1, 64, 32));
    morphed.geometry.morphAttributes.position = [morphed.geometry.getAttribute('position').clone()];
    root.add(morphed);

    const { lods, instancedLods, stats } = buildLod(root, {
      convertInstances: false,
      convertDeformed: false,
    });
    expect(lods).toHaveLength(0);
    expect(instancedLods).toHaveLength(0);
    expect(stats.skipped).toMatchObject({ small: 1, instanced: 1, morph: 1 });
  });

  it('converts meshes with at least minTriangles triangles', () => {
    const geometry = new SphereGeometry(1, 32, 16);
    const triangles = countGeometryTriangles(geometry);
    const build = (minTriangles: number): ReturnType<typeof buildLod> =>
      buildLod(new Group().add(new Mesh(geometry)), { minTriangles, ratios: [0.5] });

    expect(build(triangles).lods).toHaveLength(1);
    const above = build(triangles + 1);
    expect(above.lods).toHaveLength(0);
    expect(above.stats.skipped.small).toBe(1);
  });

  it('drops levels that reduce less than minReduction, and skips meshes left without levels', () => {
    const root = (): Group => new Group().add(new Mesh(new TorusKnotGeometry(1, 0.3, 256, 32)));
    // 0.45 is 90 % of 0.5: kept only when minReduction allows it.
    const levelsOf = (minReduction: number): number[] =>
      buildLod(root(), { ratios: [0.5, 0.45], minReduction }).lods.map((l) => l.levels.length);
    expect(levelsOf(0.95)).toEqual([3]);
    expect(levelsOf(0.8)).toEqual([2]);

    // No level reaches 10 % of the original.
    const { lods, stats } = buildLod(root(), { ratios: [0.5, 0.25], minReduction: 0.1 });
    expect(lods).toHaveLength(0);
    expect(stats.skipped.noReduction).toBe(1);
  });

  it('simplifies shared geometry once', () => {
    const geometry = new SphereGeometry(1, 128, 64);
    const root = new Group();
    for (let i = 0; i < 5; i++) root.add(new Mesh(geometry));
    const { lods, stats } = buildLod(root, { ratios: [0.25] });
    expect(lods).toHaveLength(5);
    expect(stats.simplifiedGeometries).toBe(1);
    const levelGeometries = new Set(lods.map((l) => (l.levels[1]!.object as Mesh).geometry));
    expect(levelGeometries.size).toBe(1);
  });

  it('reports triangle statistics per level', () => {
    const { root } = createScene();
    const { stats } = buildLod(root, { ratios: [0.5, 0.1] });
    expect(stats.meshes).toBe(2);
    expect(stats.lodMeshes).toBe(1);
    expect(stats.levels[0]!.triangles).toBe(stats.originalTriangles);
    expect(stats.levels[1]!.triangles).toBeLessThan(stats.levels[0]!.triangles);
    expect(stats.levels[2]!.triangles).toBeLessThan(stats.levels[1]!.triangles);
  });

  it('buildLodAsync matches buildLod using a worker pool', async () => {
    const { root } = createScene();
    const sync = buildLod(root, { ratios: [0.5, 0.1] });

    const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
    const progress: [number, number][] = [];
    const result = await buildLodAsync(root, {
      ratios: [0.5, 0.1],
      pool,
      onProgress: (done, total) => progress.push([done, total]),
    });

    expect(result.stats.levels).toEqual(sync.stats.levels);
    expect(result.lods[0]!.levelErrors).toEqual(sync.lods[0]!.levelErrors);
    expect(result.root.getObjectByName('parent')!.children.map((c) => c.name)).toEqual([
      'small',
      'knot',
    ]);
    expect(progress).toEqual([
      [0, 1],
      [1, 1],
    ]);
    // A pool passed by the caller stays usable.
    const { raw, transfer } = toRawGeometry(new SphereGeometry(1, 16, 8), { forTransfer: true });
    await expect(pool.borderPositions(raw, transfer)).resolves.toBeInstanceOf(Float32Array);
    pool.dispose();
  });

  it('buildLodAsync matches buildLod with level parallelism', async () => {
    const { root } = createScene();
    const sync = buildLod(root);
    FakeWorker.reset();
    const pool = new SimplifyWorkerPool({
      size: 3,
      createWorker: () => new FakeWorker(),
      parallelLevelsMinTriangles: 0,
    });
    const result = await buildLodAsync(root, { pool });
    pool.dispose();
    expect(FakeWorker.instances.some((w) => w.kinds.includes('simplifyFromPort'))).toBe(true);
    expect(result.stats.levels).toEqual(sync.stats.levels);
    expect(result.lods[0]!.levelErrors).toEqual(sync.lods[0]!.levelErrors);
  });

  it('buildLodAsync disposes its own pool and propagates worker errors', async () => {
    FakeWorker.reset();
    const crashing = (): FakeWorker => {
      const worker = new FakeWorker();
      worker.crashNext = true;
      return worker;
    };
    const pool = new SimplifyWorkerPool({ size: 1, createWorker: crashing });
    await expect(buildLodAsync(createScene().root, { pool })).rejects.toThrow('boom');
    pool.dispose();
  });

  it('works in place', () => {
    const { root } = createScene();
    const { root: out } = buildLod(root, { inPlace: true });
    expect(out).toBe(root);
    let count = 0;
    root.traverse((o) => {
      if (isAutoLod(o)) count++;
    });
    expect(count).toBe(1);
  });
});

describe('buildLod userData', () => {
  it('keeps userData that JSON cannot copy (circular) by sharing it with the clone', () => {
    const { root, knot } = createScene();
    const userData: Record<string, unknown> = { id: 1 };
    userData.self = userData;
    knot.userData = userData;
    root.userData = { plain: [1, 2] };
    const result = buildLod(root);
    expect(knot.userData).toBe(userData);
    const lod = result.lods.find((l) => l.name === 'knot')!;
    expect(lod.userData).toBe(userData);
    // Copyable userData is still copied, as by three.js.
    expect(result.root.userData).toEqual({ plain: [1, 2] });
    expect(result.root.userData).not.toBe(root.userData);
  });
});

describe('buildLodAsync failures', () => {
  it('cancels the other geometries when one fails', async () => {
    const root = new Group();
    for (let i = 0; i < 3; i++) {
      root.add(new Mesh(new TorusKnotGeometry(1, 0.3, 64 + i * 16, 16), new MeshBasicMaterial()));
    }
    const workers: FakeWorker[] = [];
    const pool = new SimplifyWorkerPool({
      size: 1,
      createWorker: () => {
        const worker = new FakeWorker();
        worker.crashNext = workers.length === 0;
        workers.push(worker);
        return worker;
      },
    });
    await expect(buildLodAsync(root, { pool })).rejects.toThrow('boom');
    // Let anything still queued run, if it was not cancelled.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(workers.reduce((n, w) => n + w.received, 0)).toBe(1);
    pool.dispose();
  });
});
