import {
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  SphereGeometry,
  TorusKnotGeometry,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildLod, buildLodAsync } from '../../src/lod/buildLod.js';
import { exportLod, importLod } from '../../src/lod/lodData.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';

beforeAll(async () => {
  await initSimplifier();
});

/** A knot (indexed, two material groups), a non-indexed sphere, a shared geometry and a small box. */
function createScene(): Group {
  const root = new Group();
  const knotGeometry = new TorusKnotGeometry(1, 0.3, 256, 32);
  const half = Math.floor(knotGeometry.getIndex()!.count / 6) * 3;
  knotGeometry.addGroup(0, half, 0);
  knotGeometry.addGroup(half, Infinity, 1);
  const materials = [new MeshBasicMaterial(), new MeshBasicMaterial()];
  const knot = new Mesh(knotGeometry, materials);
  knot.name = 'knot';
  const sphere = new Mesh(new SphereGeometry(1, 64, 32).toNonIndexed());
  sphere.name = 'sphere';
  sphere.position.x = 5;
  const shared = new Mesh(knotGeometry, materials);
  shared.position.x = -5;
  root.add(knot, sphere, shared, new Mesh(new BoxGeometry()));
  return root;
}

const indexOf = (mesh: Mesh): number[] => Array.from(mesh.geometry.getIndex()!.array);

describe('exportLod / importLod', () => {
  it('restores the same levels without simplifying', () => {
    const root = createScene();
    const built = buildLod(root, { ratios: [0.5, 0.1] });
    const data = exportLod(built);
    const imported = importLod(root, data);

    expect(imported.root).not.toBe(root);
    expect(imported.stats.levelTriangles).toEqual(built.stats.levelTriangles);
    expect(imported.stats.skipped).toEqual(built.stats.skipped);
    expect(imported.stats.simplifiedGeometries).toBe(built.stats.simplifiedGeometries);
    expect(imported.lods.map((l) => l.name)).toEqual(built.lods.map((l) => l.name));
    imported.lods.forEach((lod, i) => {
      const reference = built.lods[i]!;
      expect(lod.levelErrors).toEqual(reference.levelErrors);
      expect(lod.levels.map((l) => l.hysteresis)).toEqual(
        reference.levels.map((l) => l.hysteresis),
      );
      lod.levels.slice(1).forEach((level, j) => {
        const mesh = level.object as Mesh;
        const expected = reference.levels[j + 1]!.object as Mesh;
        expect(indexOf(mesh)).toEqual(indexOf(expected));
        expect(mesh.geometry.groups).toEqual(expected.geometry.groups);
        expect(mesh.material).toBe((lod.levels[0]!.object as Mesh).material);
      });
    });
  });

  it('shares the original attributes of indexed geometry and the welded ones otherwise', () => {
    const root = createScene();
    const imported = importLod(root, exportLod(buildLod(root, { ratios: [0.5] })));
    const knot = imported.lods.find((l) => l.name === 'knot')!;
    const original = (root.getObjectByName('knot') as Mesh).geometry;
    const level = (knot.levels[1]!.object as Mesh).geometry;
    expect(level.getAttribute('position')).toBe(original.getAttribute('position'));

    const sphere = imported.lods.find((l) => l.name === 'sphere')!;
    const sphereOriginal = (root.getObjectByName('sphere') as Mesh).geometry;
    const sphereLevel = (sphere.levels[1]!.object as Mesh).geometry;
    expect(sphereLevel.getAttribute('position').count).toBeLessThan(
      sphereOriginal.getAttribute('position').count,
    );
    // Shared geometries keep sharing their levels.
    const levelGeometries = new Set(
      imported.lods
        .filter((l) => l.name !== 'sphere')
        .map((l) => (l.levels[1]!.object as Mesh).geometry),
    );
    expect(levelGeometries.size).toBe(1);
  });

  it('matches the worker build and exports the same bytes again', async () => {
    const root = createScene();
    const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
    const built = await buildLodAsync(root, { pool, ratios: [0.5, 0.1] });
    pool.dispose();
    const data = exportLod(built);
    expect(new Uint8Array(exportLod(buildLod(root, { ratios: [0.5, 0.1] })))).toEqual(
      new Uint8Array(data),
    );
    // Accepts a view (e.g. a Uint8Array read from a file) and can be exported again.
    const imported = importLod(root, new Uint8Array(data));
    expect(new Uint8Array(exportLod(imported))).toEqual(new Uint8Array(data));
  });

  it('works in place and accepts another hysteresis', () => {
    const root = createScene();
    const data = exportLod(buildLod(root, { ratios: [0.5] }));
    const imported = importLod(root, data, { inPlace: true, hysteresis: 0.3 });
    expect(imported.root).toBe(root);
    expect(imported.lods[0]!.levels[1]!.hysteresis).toBe(0.3);
  });

  it('rejects data of another model or another kind', () => {
    const data = exportLod(buildLod(createScene(), { ratios: [0.5] }));
    const other = new Group().add(new Mesh(new TorusKnotGeometry(1, 0.3, 128, 16)));
    expect(() => importLod(other, data)).toThrow('does not match');
    const changed = createScene();
    (changed.getObjectByName('sphere') as Mesh).geometry = new SphereGeometry(1, 63, 32);
    expect(() => importLod(changed, data)).toThrow('geometry #1');
    expect(() => importLod(createScene(), new ArrayBuffer(16))).toThrow('Not three-auto-lod data');
    expect(() =>
      exportLod({ root: new Group(), lods: [], stats: buildLod(new Group()).stats }),
    ).toThrow('exportLod expects');
  });
});

describe('buildLodAsync abort', () => {
  it('rejects with the abort reason and leaves the input untouched', async () => {
    const root = createScene();
    const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
    const controller = new AbortController();
    const promise = buildLodAsync(root, { pool, signal: controller.signal, inPlace: true });
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(root.getObjectByName('knot')).toBeInstanceOf(Mesh);
    // The pool stays usable.
    await expect(buildLodAsync(root, { pool, ratios: [0.5] })).resolves.toBeDefined();
    pool.dispose();
  });

  it('rejects immediately when already aborted', async () => {
    await expect(
      buildLodAsync(createScene(), { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
