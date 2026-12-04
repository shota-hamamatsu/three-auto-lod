import {
  Color,
  Group,
  InstancedMesh,
  Matrix4,
  MeshStandardMaterial,
  PerspectiveCamera,
  Raycaster,
  SphereGeometry,
  Vector3,
  type Object3D,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { updateLodThresholds } from '../../src/lod/AutoLod.js';
import { buildLod, buildLodAsync } from '../../src/lod/buildLod.js';
import { InstancedLod, isInstancedLod } from '../../src/lod/InstancedLod.js';
import { exportLod, importLod } from '../../src/lod/lodData.js';
import { fadeMaterialCache, INSTANCED_FADE_ATTRIBUTE } from '../../src/render/crossFade.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';

beforeAll(async () => {
  await initSimplifier();
});

/** A row of `count` spheres along x, 10 units apart, colored. */
function createInstanced(count = 5): InstancedMesh {
  const mesh = new InstancedMesh(new SphereGeometry(1, 64, 32), new MeshStandardMaterial(), count);
  mesh.name = 'spheres';
  for (let i = 0; i < count; i++) {
    mesh.setMatrixAt(i, new Matrix4().makeTranslation(i * 10, 0, 0));
    mesh.setColorAt(i, new Color(i / count, 0, 0));
  }
  return mesh;
}

function createCamera(x: number): PerspectiveCamera {
  const camera = new PerspectiveCamera(50, 1, 0.1, 1000);
  camera.position.set(x, 0, 5);
  camera.updateMatrixWorld();
  return camera;
}

function build(count = 5): { root: Object3D; lod: InstancedLod } {
  const root = new Group().add(createInstanced(count));
  const result = buildLod(root, { ratios: [0.25, 0.05] });
  expect(result.instancedLods).toHaveLength(1);
  const lod = result.instancedLods[0]!;
  updateLodThresholds(result.root, createCamera(0), 800, 2);
  expect(lod.levels[1]!.distance).toBeGreaterThan(0);
  // Fixed distances: from (0, 0, 5) the instances are at 5, 11, 21, 30, 40 -> 0, 0, 1, 1, 2.
  lod.levels[1]!.distance = 15;
  lod.levels[2]!.distance = 35;
  return { root: result.root, lod };
}

const levelCounts = (lod: InstancedLod): number[] =>
  lod.levels.map((l) => (l.object.visible ? l.object.count : 0));

describe('InstancedLod', () => {
  it('replaces an InstancedMesh, keeping it as the source', () => {
    const { root, lod } = build();
    expect(isInstancedLod(lod)).toBe(true);
    expect(lod.parent).toBe(root);
    expect(lod.name).toBe('spheres');
    expect(lod.source.isInstancedMesh).toBe(true);
    expect(lod.instanceCount).toBe(5);
    expect(lod.levels.length).toBe(3);
    expect(lod.levelErrors[0]).toBe(0);
    expect(lod.levels[0]!.object.geometry.getAttribute('position')).toBe(
      lod.source.geometry.getAttribute('position'),
    );
    // Each level has its own fade attribute; the source geometry is not modified.
    expect(lod.source.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE)).toBeUndefined();
    expect(lod.levels[1]!.object.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE)).toBeDefined();
  });

  it('does not modify the input', () => {
    const input = createInstanced();
    const root = new Group().add(input);
    buildLod(root, { ratios: [0.25] });
    expect(input.parent).toBe(root);
    expect(input.count).toBe(5);
  });

  it('chooses the level per instance by distance', () => {
    const { lod } = build();
    const camera = createCamera(0);
    lod.update(camera, 0);
    const levels = [0, 1, 2, 3, 4].map((i) => lod.getLevelAt(i));
    // Nearer instances are at least as detailed as farther ones.
    for (let i = 1; i < levels.length; i++)
      expect(levels[i]).toBeGreaterThanOrEqual(levels[i - 1]!);
    expect(levels[0]).toBe(0);
    expect(levels[4]).toBeGreaterThan(0);
    // Every instance is drawn once.
    expect(levelCounts(lod).reduce((a, b) => a + b, 0)).toBe(5);
  });

  it('copies matrices and colors of the instances of each level', () => {
    const { lod } = build();
    lod.update(createCamera(0), 0);
    const far = lod.getLevelAt(4);
    const mesh = lod.levels[far]!.object;
    const matrix = new Matrix4();
    const color = new Color();
    let found = false;
    for (let j = 0; j < mesh.count; j++) {
      mesh.getMatrixAt(j, matrix);
      if (new Vector3().setFromMatrixPosition(matrix).x === 40) {
        mesh.getColorAt(j, color);
        expect(color.r).toBeCloseTo(4 / 5);
        found = true;
      }
    }
    expect(found).toBe(true);
  });

  it('cross-fades instances that switch, with complementary opacities', () => {
    const { lod } = build();
    lod.fadeDuration = 1;
    lod.update(createCamera(0), 0);
    lod.update(createCamera(0), 10);
    const before = [0, 1, 2, 3, 4].map((i) => lod.getLevelAt(i));
    expect(before).toEqual([0, 0, 1, 1, 2]);
    // Move far away: instances switch to coarser levels.
    lod.update(createCamera(-200), 10);
    lod.update(createCamera(-200), 10.5);
    expect(lod.isFading).toBe(true);
    expect(lod.fadingCount).toBe(4);
    const total = levelCounts(lod).reduce((a, b) => a + b, 0);
    expect(total).toBe(5 + lod.fadingCount);

    for (const level of lod.levels) {
      const mesh = level.object;
      if (!mesh.visible) continue;
      const fade = mesh.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE);
      let fading = false;
      for (let j = 0; j < mesh.count; j++) {
        const opacity = fade.getX(j);
        if (opacity < 1) {
          fading = true;
          expect(opacity).toBeCloseTo(0.5);
        }
      }
      // Levels with fading instances show the instanced fade clone.
      const material = mesh.material as MeshStandardMaterial;
      expect(material === fadeMaterialCache.instanced(lod.source.material as never)).toBe(fading);
    }

    lod.update(createCamera(-200), 11.1);
    expect(lod.isFading).toBe(false);
    expect(levelCounts(lod).reduce((a, b) => a + b, 0)).toBe(5);
    const after = [0, 1, 2, 3, 4].map((i) => lod.getLevelAt(i));
    expect(after).not.toEqual(before);
    // Settled: the source material is back.
    for (const level of lod.levels) expect(level.object.material).toBe(lod.source.material);
    // Level materials can be replaced.
    const red = new MeshStandardMaterial({ color: 'red' });
    lod.levels[2]!.material = red;
    lod.update(createCamera(-200), 12);
    expect(lod.levels[2]!.object.material).toBe(red);
  });

  it('switches instantly with fadeDuration 0', () => {
    const { lod } = build();
    lod.fadeDuration = 0;
    lod.update(createCamera(0), 0);
    lod.update(createCamera(-200), 1);
    expect(lod.isFading).toBe(false);
    expect(levelCounts(lod).reduce((a, b) => a + b, 0)).toBe(5);
  });

  it('follows instance matrix changes', () => {
    const { lod } = build();
    lod.update(createCamera(0), 0);
    expect(lod.getLevelAt(4)).toBeGreaterThan(0);
    lod.fadeDuration = 0;
    lod.setMatrixAt(4, new Matrix4().makeTranslation(0, 0, 0));
    lod.update(createCamera(0), 1);
    expect(lod.getLevelAt(4)).toBe(0);
  });

  it('takes the instance scale into account', () => {
    const { lod } = build(1);
    lod.fadeDuration = 0;
    const camera = createCamera(0);
    camera.position.set(0, 0, 60);
    camera.updateMatrixWorld();
    lod.update(camera, 0);
    const small = lod.getLevelAt(0);
    lod.setMatrixAt(0, new Matrix4().makeScale(20, 20, 20));
    lod.update(camera, 1);
    expect(lod.getLevelAt(0)).toBeLessThan(small);
  });

  it('raycasts the source instances', () => {
    const { root, lod } = build();
    root.updateMatrixWorld();
    const raycaster = new Raycaster(new Vector3(40, 0, 10), new Vector3(0, 0, -1));
    const hits = raycaster.intersectObject(root, true);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.object).toBe(lod);
    expect(hits[0]!.instanceId).toBe(4);
  });

  it('clones', () => {
    const { lod } = build();
    const copy = lod.clone();
    expect(copy).toBeInstanceOf(InstancedLod);
    expect(copy.levels).toHaveLength(3);
    expect(copy.levelErrors).toEqual(lod.levelErrors);
    expect(copy.source).not.toBe(lod.source);
    copy.update(createCamera(0), 0);
    expect(levelCounts(copy).reduce((a, b) => a + b, 0)).toBe(5);
  });

  it('gives the same result with buildLodAsync and through saved data', async () => {
    const createRoot = (): Group => new Group().add(createInstanced());
    const sync = buildLod(createRoot(), { ratios: [0.25] });
    const pool = new SimplifyWorkerPool({ createWorker: () => new FakeWorker(), size: 2 });
    const async = await buildLodAsync(createRoot(), { ratios: [0.25], pool });
    pool.dispose();
    const imported = importLod(createRoot(), exportLod(sync));
    const indexOf = (lod: InstancedLod): number[] => [
      ...(lod.levels[1]!.object.geometry.getIndex()!.array as Uint16Array),
    ];
    expect(indexOf(async.instancedLods[0]!)).toEqual(indexOf(sync.instancedLods[0]!));
    expect(indexOf(imported.instancedLods[0]!)).toEqual(indexOf(sync.instancedLods[0]!));
    expect(sync.stats.originalTriangles).toBe(5 * 64 * 32 * 2 - 2 * 64 * 5);
  });
});
