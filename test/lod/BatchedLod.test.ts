import {
  BatchedMesh,
  BoxGeometry,
  BufferGeometry,
  Color,
  Float16BufferAttribute,
  Group,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Matrix4,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  SphereGeometry,
  TorusKnotGeometry,
  type Object3D,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { distanceFactor, updateLodThresholds } from '../../src/lod/screenSpaceError.js';
import type { BatchedLod } from '../../src/lod/BatchedLod.js';
import {
  compactGeometry,
  extractBatchedGeometries,
  isBatchedLod,
} from '../../src/lod/BatchedLod.js';
import { buildLod, buildLodAsync } from '../../src/lod/buildLod.js';
import { exportLod, importLod } from '../../src/lod/lodData.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { countGeometryTriangles } from '../../src/utils/countTriangles.js';
import { FakeWorker } from '../helpers/FakeWorker.js';
import { shadowPassMaterial } from '../helpers/shadowPassMaterial.js';

beforeAll(async () => {
  await initSimplifier();
});

const sphere = new SphereGeometry(1, 64, 32);
const knot = new TorusKnotGeometry(1, 0.3, 128, 16);
const box = new BoxGeometry();

/** Spheres at x = 0, 10, .., knots at y = 10, and a (small) box; instance 2 deleted. */
function createBatched(): BatchedMesh {
  const mesh = new BatchedMesh(10, 20000, 60000, new MeshStandardMaterial());
  mesh.name = 'batch';
  const ids = [sphere, knot, box].map((g) => mesh.addGeometry(g));
  for (let i = 0; i < 5; i++) {
    const id = mesh.addInstance(ids[0]!);
    mesh.setMatrixAt(id, new Matrix4().makeTranslation(i * 10, 0, 0));
    mesh.setColorAt(id, new Color(i / 5, 0, 0));
  }
  mesh.setMatrixAt(mesh.addInstance(ids[1]!), new Matrix4().makeTranslation(0, 10, 0));
  mesh.addInstance(ids[2]!);
  mesh.deleteInstance(2);
  mesh.setVisibleAt(3, false);
  return mesh;
}

function createCamera(x: number): PerspectiveCamera {
  const camera = new PerspectiveCamera(50, 1, 0.1, 1000);
  camera.position.set(x, 0, 5);
  camera.updateMatrixWorld();
  return camera;
}

describe('extractBatchedGeometries', () => {
  it('returns the geometries added to a BatchedMesh', () => {
    const geometries = extractBatchedGeometries(createBatched())!;
    expect(geometries).toHaveLength(3);
    expect(geometries[1]!.getAttribute('position').count).toBe(knot.getAttribute('position').count);
    expect([...geometries[1]!.getIndex()!.array]).toEqual([...knot.getIndex()!.array]);
    expect([...geometries[1]!.getAttribute('normal').array]).toEqual([
      ...knot.getAttribute('normal').array,
    ]);
  });
});

describe('compactGeometry', () => {
  it('keeps only the vertices the index uses', () => {
    const geometry = sphere.clone();
    geometry.setIndex([...sphere.getIndex()!.array].slice(0, 30));
    const compact = compactGeometry(geometry);
    expect(compact.getAttribute('position').count).toBeLessThanOrEqual(30);
    expect(countGeometryTriangles(compact)).toBe(10);
    const a = compact.getIndex()!.getX(5);
    const b = geometry.getIndex()!.getX(5);
    expect(compact.getAttribute('position').getX(a)).toBe(
      geometry.getAttribute('position').getX(b),
    );
  });

  it('keeps half-float and interleaved attributes', () => {
    const geometry = new BufferGeometry();
    const interleaved = new InterleavedBuffer(
      new Float32Array([0, 0, 0, 1, 1, 0, 0, 2, 0, 1, 0, 3, 9, 9, 9, 4]),
      4,
    );
    geometry.setAttribute('position', new InterleavedBufferAttribute(interleaved, 3, 0));
    geometry.setAttribute('uv', new Float16BufferAttribute(new Uint16Array(8).fill(15360), 2));
    geometry.setIndex([2, 0, 1]);
    const compact = compactGeometry(geometry);
    expect(compact.getAttribute('position').count).toBe(3);
    expect(compact.getAttribute('position').getY(compact.getIndex()!.getX(0))).toBe(1);
    expect(compact.getAttribute('position').getX(compact.getIndex()!.getX(0))).toBe(0);
    expect(compact.getAttribute('position').getX(compact.getIndex()!.getX(1))).toBe(0);
    expect(compact.getAttribute('position').getX(compact.getIndex()!.getX(2))).toBe(1);
    expect(
      (compact.getAttribute('uv') as { isFloat16BufferAttribute?: boolean })
        .isFloat16BufferAttribute,
    ).toBe(true);
    expect(compact.getIndex()!.array).toBeInstanceOf(Uint16Array);
  });
});

describe('BatchedLod', () => {
  const build = (): { root: Object3D; lod: BatchedLod } => {
    const root = new Group().add(createBatched());
    const result = buildLod(root, { ratios: [0.25, 0.05] });
    expect(result.batchedLods).toHaveLength(1);
    expect(result.stats.lodMeshes).toBe(1);
    const lod = result.batchedLods[0]!;
    updateLodThresholds(result.root, createCamera(0), 800, 2);
    // Fixed distances for the spheres: 5, 11, 21, 30, 40 from the camera -> 0, 0, 1, 1, 2.
    lod.geometries[0]!.distances = [0, 15, 35];
    return { root: result.root, lod };
  };

  it('replaces a BatchedMesh, keeping instance ids, matrices, colors and visibility', () => {
    const { root, lod } = build();
    expect(isBatchedLod(lod)).toBe(true);
    expect(lod.parent).toBe(root);
    const mesh = lod.mesh;
    expect(mesh.instanceCount).toBe(6);
    // Instance 2 was deleted (`getGeometryIdAt` throws for it only in newer three).
    expect(
      (mesh as unknown as { _instanceInfo: { active: boolean }[] })._instanceInfo[2]!.active,
    ).toBe(false);
    expect(mesh.getGeometryIdAt(5)).toBe(1);
    expect(mesh.getVisibleAt(3)).toBe(false);
    const matrix = new Matrix4();
    mesh.getMatrixAt(4, matrix);
    expect(matrix.elements[12]).toBe(40);
    const color = new Color();
    mesh.getColorAt(4, color);
    expect(color.r).toBeCloseTo(0.8);
    // Spheres and knots got levels, the small box did not.
    expect(lod.geometries.map((g) => g.ids.length)).toEqual([3, 3, 1]);
    expect(lod.geometries[0]!.ids[0]).toBe(0);
  });

  it('uses default thresholds and hysteresis before updateLodThresholds', () => {
    const lod = buildLod(new Group().add(createBatched()), { ratios: [0.25, 0.05] })
      .batchedLods[0]!;
    const k = distanceFactor({ fov: 50, viewportHeight: 1080, pixelError: 2 });
    const g = lod.geometries[0]!;
    expect(g.distances).toEqual(g.errors.map((e) => e * k));
    expect(lod.hysteresis).toBe(0.1);
  });

  it('switches the geometry of each instance by distance', () => {
    const { lod } = build();
    lod.update(createCamera(0));
    expect([0, 1, 3, 4].map((i) => lod.getLevelAt(i))).toEqual([0, 0, 1, 2]);
    expect(lod.mesh.getGeometryIdAt(4)).toBe(lod.geometries[0]!.ids[2]);
    lod.update(createCamera(-200));
    expect([0, 1, 3, 4].map((i) => lod.getLevelAt(i))).toEqual([2, 2, 2, 2]);
  });

  it('ignores updates from the shadow pass of WebGPURenderer', () => {
    const { root, lod } = build();
    const scene = new Scene().add(root);
    lod.update(createCamera(0));
    scene.overrideMaterial = shadowPassMaterial();
    lod.update(createCamera(-200));
    expect([0, 1, 3, 4].map((i) => lod.getLevelAt(i))).toEqual([0, 0, 1, 2]);
  });

  it('handles instances added later with an original geometry id', () => {
    const { lod } = build();
    const id = lod.mesh.addInstance(0);
    lod.mesh.setMatrixAt(id, new Matrix4().makeTranslation(500, 0, 0));
    lod.update(createCamera(0));
    expect(lod.getLevelAt(id)).toBe(2);
  });

  it('gives the same result with buildLodAsync and through saved data', async () => {
    const createRoot = (): Group => new Group().add(createBatched());
    const sync = buildLod(createRoot(), { ratios: [0.25] });
    const pool = new SimplifyWorkerPool({ createWorker: () => new FakeWorker(), size: 2 });
    const async = await buildLodAsync(createRoot(), { ratios: [0.25], pool });
    pool.dispose();
    const imported = await importLod(createRoot(), await exportLod(sync));
    const indexOf = (lod: BatchedLod): number[] => [...lod.mesh.geometry.getIndex()!.array];
    expect(indexOf(async.batchedLods[0]!)).toEqual(indexOf(sync.batchedLods[0]!));
    expect(indexOf(imported.batchedLods[0]!)).toEqual(indexOf(sync.batchedLods[0]!));
    // 4 spheres, 1 knot, 1 box (instance 2 was deleted).
    const original =
      4 * countGeometryTriangles(sphere) +
      countGeometryTriangles(knot) +
      countGeometryTriangles(box);
    expect(sync.stats.originalTriangles).toBe(original);
    expect(sync.stats.levels[1]!.triangles).toBeLessThan(original);
  });
});
