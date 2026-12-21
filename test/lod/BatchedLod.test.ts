import {
  BatchedMesh,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  Float16BufferAttribute,
  Group,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Matrix4,
  MeshDepthMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Raycaster,
  Quaternion,
  Scene,
  SphereGeometry,
  TorusKnotGeometry,
  Vector3,
  type Intersection,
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

  it('keeps half-float attributes', () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(9), 3));
    const mesh = new BatchedMesh(1, 3, 0, new MeshStandardMaterial());
    mesh.addGeometry(geometry);
    // BatchedMesh copies attributes into plain BufferAttributes; a half-float one set afterwards.
    const uv = new Float16BufferAttribute(new Uint16Array(6), 2);
    for (let i = 0; i < 3; i++) uv.setXY(i, 1, 0.5);
    mesh.geometry.setAttribute('uv', uv);
    const extracted = extractBatchedGeometries(mesh)![0]!.getAttribute('uv');
    expect([extracted.getX(0), extracted.getY(2)]).toEqual([1, 0.5]);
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
    const uv = new Float16BufferAttribute(new Uint16Array(8), 2);
    for (let i = 0; i < 4; i++) uv.setXY(i, 1, 0.5);
    geometry.setAttribute('uv', uv);
    geometry.setIndex([2, 0, 1]);
    const compact = compactGeometry(geometry);
    expect(compact.getAttribute('position').count).toBe(3);
    expect(compact.getAttribute('position').getY(compact.getIndex()!.getX(0))).toBe(1);
    expect(compact.getAttribute('position').getX(compact.getIndex()!.getX(0))).toBe(0);
    expect(compact.getAttribute('position').getX(compact.getIndex()!.getX(1))).toBe(0);
    expect(compact.getAttribute('position').getX(compact.getIndex()!.getX(2))).toBe(1);
    // Half floats on every three.js version (r188 stores them as Float32 where Float16Array is missing).
    expect(compact.getAttribute('uv').getX(0)).toBe(1);
    expect(compact.getAttribute('uv').getY(2)).toBe(0.5);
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

  it('takes the instance scale into account', () => {
    const { lod } = build();
    const id = lod.mesh.addInstance(0);
    lod.mesh.setMatrixAt(
      id,
      new Matrix4().compose(new Vector3(40, 0, 0), new Quaternion(), new Vector3(2, 2, 2)),
    );
    lod.update(createCamera(0));
    // Same distance as instance 4, but the doubled switch distances are 30 and 70.
    expect(lod.getLevelAt(4)).toBe(2);
    expect(lod.getLevelAt(id)).toBe(1);
  });

  it('applies hysteresis to the level being shown, like THREE.LOD', () => {
    const { lod } = build();
    // Instance 0 at the given distance from the camera (switch distance 15, -10 % at level 1).
    const levelAt = (distance: number): number => {
      lod.update(createCamera(Math.sqrt(distance ** 2 - 25)));
      return lod.getLevelAt(0);
    };
    expect(levelAt(14.5)).toBe(0);
    expect(levelAt(16)).toBe(1);
    expect(levelAt(14.5)).toBe(1);
    expect(levelAt(13)).toBe(0);
  });

  it('clones its batched mesh and levels into an independent LoD', () => {
    const { lod } = build();
    lod.update(createCamera(0));
    lod.mesh.customDepthMaterial = new MeshDepthMaterial();
    lod.add(new Group());
    lod.hysteresis = 0.3;
    const copy = lod.clone();

    expect(copy.children).toHaveLength(2);
    expect(copy.children[0]).toBe(copy.mesh);
    expect(copy.mesh).not.toBe(lod.mesh);
    expect(copy.mesh.customDepthMaterial).toBe(lod.mesh.customDepthMaterial);
    expect(copy.mesh.instanceCount).toBe(lod.mesh.instanceCount);
    const color = new Color();
    copy.mesh.getColorAt(4, color);
    expect(color.r).toBeCloseTo(0.8);
    copy.mesh.setColorAt(4, new Color(0, 0, 1));
    lod.mesh.getColorAt(4, color);
    expect(color.r).toBeCloseTo(0.8);
    copy.mesh.setMatrixAt(4, new Matrix4());
    const matrix = new Matrix4();
    lod.mesh.getMatrixAt(4, matrix);
    expect(matrix.elements[12]).toBe(40);
    // The deleted instance id is free in the copy too.
    expect(copy.mesh.addInstance(0)).toBe(2);
    expect(copy.mesh.instanceCount).toBe(lod.mesh.instanceCount + 1);
    expect(copy.geometries).toEqual(lod.geometries);
    expect(copy.geometries[0]).not.toBe(lod.geometries[0]);
    expect(copy.hysteresis).toBe(0.3);
    expect([0, 1, 3, 4].map((i) => copy.getLevelAt(i))).toEqual([0, 0, 1, 2]);

    // Switching the copy leaves the original alone.
    copy.update(createCamera(-200));
    expect([0, 1, 3, 4].map((i) => copy.getLevelAt(i))).toEqual([2, 2, 2, 2]);
    expect([0, 1, 3, 4].map((i) => lod.getLevelAt(i))).toEqual([0, 0, 1, 2]);
  });

  it('raycasts the original geometry of each instance, whatever level it shows', () => {
    const { lod } = build();
    lod.update(createCamera(-200));
    expect(lod.getLevelAt(4)).toBe(2);
    const ids = [0, 1, 3, 4, 5].map((i) => lod.mesh.getGeometryIdAt(i));
    // Down the z axis onto the sphere at x = 40 (radius 1, front at z = 1).
    const raycaster = new Raycaster(new Vector3(40, 0, 5), new Vector3(0, 0, -1));
    const cast = (object: Object3D): Intersection[] => {
      object.updateMatrixWorld(true);
      return raycaster.intersectObject(object, true);
    };

    for (const object of [lod, lod.mesh, lod.clone()]) {
      const hits = cast(object);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]!.distance).toBeCloseTo(4, 2);
      expect(hits[0]!.batchId).toBe(4);
      expect(hits.every((h) => h.object.parent === object || h.object === object)).toBe(true);
    }
    // The levels shown are restored.
    expect([0, 1, 3, 4, 5].map((i) => lod.mesh.getGeometryIdAt(i))).toEqual(ids);
  });

  it('disposes its batched mesh and fires dispose', () => {
    const { lod } = build();
    let meshDisposed = 0;
    let disposed = 0;
    const dispose = lod.mesh.dispose.bind(lod.mesh);
    lod.mesh.dispose = () => {
      meshDisposed++;
      return dispose();
    };
    lod.addEventListener('dispose' as never, () => disposed++);
    lod.dispose();
    expect([meshDisposed, disposed]).toEqual([1, 1]);
  });

  it('divides the camera distance by camera.zoom', () => {
    const { lod } = build();
    const camera = createCamera(0);
    // Distances 5, 11, 30, 40 become 10, 22, 60, 80.
    camera.zoom = 0.5;
    lod.update(camera);
    expect([0, 1, 3, 4].map((i) => lod.getLevelAt(i))).toEqual([0, 1, 2, 2]);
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
