import {
  Group,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Raycaster,
  SphereGeometry,
  Vector3,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildHlod } from '../../src/hlod/buildHlod.js';
import { exportHlod, importHlod } from '../../src/hlod/hlodData.js';
import type { Hlod } from '../../src/hlod/Hlod.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';
import { proxyOf } from '../helpers/hlodProxy.js';

beforeAll(async () => {
  await initSimplifier();
});

describe('Hlod cross-fade', () => {
  async function buildScene(castShadow = false): Promise<Hlod> {
    const root = new Group();
    const material = new MeshStandardMaterial();
    const geometry = new SphereGeometry(1, 24, 12);
    for (let i = 0; i < 4; i++) {
      const mesh = new Mesh(geometry, material);
      mesh.position.set(i * 4, 0, 0);
      mesh.castShadow = castShadow && i === 0;
      root.add(mesh);
    }
    const pool = new SimplifyWorkerPool({ size: 1, createWorker: () => new FakeWorker() });
    const { hlod } = await buildHlod(root, { pool, maxMeshesPerLeaf: 4 }); // a single leaf
    pool.dispose();
    return hlod;
  }

  const camera = new PerspectiveCamera(50, 1, 0.01, 1e6);
  const look = (distance: number): void => {
    camera.position.set(6, 0, distance);
    camera.lookAt(6, 0, 0);
    camera.updateMatrixWorld();
  };
  const isFaded = (mesh: Mesh): boolean => {
    const material = mesh.material;
    return (Array.isArray(material) ? material : [material]).some((m) => m.name.endsWith('(fade)'));
  };

  it('switches instantly on the first update, then cross-fades over fadeDuration', async () => {
    const hlod = await buildScene();
    hlod.fadeDuration = 1;
    const proxy = proxyOf(hlod.root)!;
    const originals = hlod.root.originals;

    look(100000); // far: proxy
    hlod.update(camera, 800, 10);
    expect(proxy.visible).toBe(true);
    expect(isFaded(proxy)).toBe(false);
    expect(originals.every((m) => !m.visible)).toBe(true);

    look(3); // near: originals
    hlod.update(camera, 800, 10.5);
    expect(hlod.selection.fading).toBe(5);
    expect(proxy.visible).toBe(true);
    expect(isFaded(proxy)).toBe(true);
    expect(originals.every((m) => m.visible && isFaded(m))).toBe(true);

    hlod.update(camera, 800, 11.1);
    expect(proxy.visible).toBe(false);
    expect(isFaded(proxy)).toBe(false);
    expect(originals.every((m) => m.visible && !isFaded(m))).toBe(true);
    expect(hlod.selection.fading).toBe(0);
  });

  it('keeps settled meshes visible over repeated updates', async () => {
    for (const fadeDuration of [0, 1]) {
      const hlod = await buildScene();
      hlod.fadeDuration = fadeDuration;
      const proxy = proxyOf(hlod.root)!;
      look(100000);
      for (const time of [0, 0.5, 5, 10, 10.01]) {
        hlod.update(camera, 800, time);
        expect(proxy.visible).toBe(true);
        expect(isFaded(proxy)).toBe(false);
        expect(hlod.selection.fading).toBe(0);
      }
      look(3);
      for (const time of [20, 21.5, 30, 30.01]) hlod.update(camera, 800, time);
      expect(hlod.root.originals.every((m) => m.visible && !isFaded(m))).toBe(true);
      expect(proxy.visible).toBe(false);
    }
  });

  it('skips the selection while the view is unchanged, but keeps the fade clock', async () => {
    const hlod = await buildScene();
    hlod.fadeDuration = 1;
    look(100000);
    hlod.update(camera, 800, 0);
    hlod.selection.originals = -1; // only a new selection resets it
    hlod.update(camera, 800, 50);
    expect(hlod.selection.originals).toBe(-1);

    // A change of the view or of the settings selects again; the fade starts at t = 50.
    hlod.pixelError = 3;
    hlod.update(camera, 800, 50.5);
    expect(hlod.selection.originals).toBe(0);
    look(3);
    hlod.update(camera, 800, 50.75);
    expect(hlod.selection.fading).toBe(5);
  });

  it('selects again when anything the selection depends on changes', async () => {
    const hlod = await buildScene();
    look(100000);
    hlod.update(camera, 800, 0);
    const reselects = (change: () => void): boolean => {
      hlod.selection.originals = -1; // only a new selection resets it
      change();
      hlod.update(camera, 800, 0);
      return hlod.selection.originals !== -1;
    };
    expect(reselects(() => {})).toBe(false);
    expect(reselects(() => (hlod.enabled = false))).toBe(true);
    expect(reselects(() => (hlod.enabled = true))).toBe(true);
    expect(reselects(() => (hlod.frustumCulling = true))).toBe(true);
    expect(reselects(() => hlod.position.set(1, 0, 0))).toBe(true);
    expect(reselects(() => camera.updateProjectionMatrix())).toBe(false);
    expect(
      reselects(() => {
        camera.fov = 30;
        camera.updateProjectionMatrix();
      }),
    ).toBe(true);
    camera.fov = 50;
    camera.updateProjectionMatrix();
    hlod.update(camera, 800, 0);
    // The zoom, even before updateProjectionMatrix().
    expect(reselects(() => (camera.zoom = 2))).toBe(true);
    camera.zoom = 1;
    hlod.update(camera, 800, 0);
    // Another viewport height, or another camera with the same matrices.
    hlod.selection.originals = -1;
    hlod.update(camera, 600, 0);
    expect(hlod.selection.originals).not.toBe(-1);
    hlod.selection.originals = -1;
    hlod.update(camera.clone(), 600, 0);
    expect(hlod.selection.originals).not.toBe(-1);
  });

  it('shows and hides nodes entering or leaving the view at once (frustumCulling)', async () => {
    const hlod = await buildScene();
    hlod.fadeDuration = 1;
    hlod.frustumCulling = true;
    const proxy = proxyOf(hlod.root)!;
    const away = (): void => {
      camera.position.set(6, 0, 100000);
      camera.lookAt(6, 0, 200000);
      camera.updateMatrixWorld();
    };

    look(100000);
    hlod.update(camera, 800, 0);
    expect(proxy.visible).toBe(true);
    away();
    hlod.update(camera, 800, 0.1);
    expect(hlod.selection.culledNodes).toBe(1);
    expect(proxy.visible).toBe(false);
    expect(hlod.selection.fading).toBe(0);
    look(100000);
    hlod.update(camera, 800, 0.2);
    expect(proxy.visible).toBe(true);
    expect(isFaded(proxy)).toBe(false);
    // A switch inside the view still fades.
    look(3);
    hlod.update(camera, 800, 0.3);
    expect(hlod.selection.fading).toBe(5);
  });

  it('reverses a fade from its current opacity', async () => {
    const hlod = await buildScene();
    hlod.fadeDuration = 1;
    const proxy = proxyOf(hlod.root)!;
    look(100000);
    hlod.update(camera, 800, 0);
    look(3);
    hlod.update(camera, 800, 0.25); // proxy at 0.75, originals at 0.25
    look(100000);
    hlod.update(camera, 800, 0.5); // back: proxy 1.0, originals 0.0
    expect(proxy.visible).toBe(true);
    expect(isFaded(proxy)).toBe(false);
    expect(hlod.root.originals.every((m) => !m.visible)).toBe(true);
  });

  it('switches instantly with fadeDuration 0 and restores materials on dispose', async () => {
    const hlod = await buildScene();
    hlod.fadeDuration = 0;
    look(100000);
    hlod.update(camera, 800, 0);
    look(3);
    hlod.update(camera, 800, 0.01);
    expect(proxyOf(hlod.root)!.visible).toBe(false);
    expect(hlod.selection.fading).toBe(0);

    hlod.fadeDuration = 1;
    look(100000);
    hlod.update(camera, 800, 0.02);
    expect(hlod.root.originals.some(isFaded)).toBe(true);
    hlod.dispose();
    expect(hlod.root.originals.some(isFaded)).toBe(false);
  });
  it('lets proxies cast shadows when an original below them does', async () => {
    expect(proxyOf((await buildScene(true)).root)!.castShadow).toBe(true);
    expect(proxyOf((await buildScene(false)).root)!.castShadow).toBe(false);
  });

  it('lists proxies and originals as fade objects', async () => {
    const hlod = await buildScene();
    const objects = new Set(hlod.fadeObjects());
    expect(objects.has(proxyOf(hlod.root)!)).toBe(true);
    expect(hlod.root.originals.every((m) => objects.has(m))).toBe(true);
  });
});

describe('Hlod raycast', () => {
  it('hits each original mesh once and never a proxy, whatever is shown', async () => {
    const root = new Group();
    const material = new MeshStandardMaterial();
    for (let i = 0; i < 16; i++) {
      const mesh = new Mesh(new SphereGeometry(1, 16, 8), material);
      mesh.position.set((i % 4) * 3, Math.floor(i / 4) * 3, 0);
      mesh.name = `m${i}`;
      root.add(mesh);
    }
    const pool = new SimplifyWorkerPool({ size: 1, createWorker: () => new FakeWorker() });
    const { hlod } = await buildHlod(root, { pool, maxMeshesPerLeaf: 4 });
    pool.dispose();
    hlod.updateMatrixWorld(true);

    const camera = new PerspectiveCamera(50, 1, 0.01, 1e6);
    for (const distance of [1e5, 5]) {
      camera.position.set(3, 3, distance);
      camera.updateMatrixWorld();
      hlod.update(camera, 800, 0);
      const raycaster = new Raycaster(new Vector3(3.1, 3.2, 100), new Vector3(0, 0, -1));
      const hits = raycaster.intersectObject(hlod, true);
      expect(hits).toHaveLength(1);
      expect(hits[0]!.object.name).toBe('m5');
    }
  });

  it('maps a hit original mesh back to the input mesh (built or imported)', async () => {
    const root = new Group();
    const material = new MeshStandardMaterial();
    const inputs: Mesh[] = [];
    for (let i = 0; i < 8; i++) {
      const mesh = new Mesh(new SphereGeometry(1, 16, 8), material);
      mesh.position.set(i * 3, 0, 0);
      // userData that JSON cannot copy (circular) is shared instead of throwing.
      mesh.userData = { id: i };
      mesh.userData.self = mesh.userData;
      root.add(mesh);
      inputs.push(mesh);
    }
    const pool = new SimplifyWorkerPool({ size: 1, createWorker: () => new FakeWorker() });
    const built = (await buildHlod(root, { pool, maxMeshesPerLeaf: 2 })).hlod;
    const imported = (await importHlod(root, await exportHlod(built), { pool })).hlod;
    pool.dispose();
    for (const hlod of [built, imported]) {
      hlod.updateMatrixWorld(true);
      const hit = new Raycaster(new Vector3(6, 0.1, 100), new Vector3(0, 0, -1)).intersectObject(
        hlod,
        true,
      )[0]!;
      const source = hlod.sourceOf(hit.object as Mesh);
      expect(source).toBe(inputs[2]);
      expect(hit.object.userData).toBe(inputs[2]!.userData);
      expect(hlod.sourceOf(proxyOf(hlod.root)!)).toBeNull();
    }
    expect(inputs[2]!.userData.id).toBe(2); // the input is given back its userData
  });
});

describe('Hlod world matrices', () => {
  async function buildRow(): Promise<Hlod> {
    const root = new Group();
    const material = new MeshStandardMaterial();
    for (let i = 0; i < 8; i++) {
      const mesh = new Mesh(new SphereGeometry(1, 8, 4), material);
      mesh.position.set(i * 3, 0, 0);
      root.add(mesh);
    }
    const pool = new SimplifyWorkerPool({ size: 1, createWorker: () => new FakeWorker() });
    const { hlod } = await buildHlod(root, { pool, maxMeshesPerLeaf: 2 });
    pool.dispose();
    return hlod;
  }

  const worldX = (mesh: Mesh): number => new Vector3().setFromMatrixPosition(mesh.matrixWorld).x;

  it('updates the meshes when the Hlod moves, and only then', async () => {
    const hlod = await buildRow();
    const scene = new Group();
    scene.add(hlod);
    const original = hlod.nodes.find((n) => n.originals.length > 0)!.originals[0]!;
    const proxy = proxyOf(hlod.root)!;
    const x = original.position.x;

    scene.updateMatrixWorld();
    expect(worldX(original)).toBeCloseTo(x);

    // Nothing moved: the meshes are not visited (three.js would recompute all of them).
    let calls = 0;
    const update = original.updateMatrixWorld.bind(original);
    original.updateMatrixWorld = (force?: boolean): void => {
      calls++;
      update(force);
    };
    scene.updateMatrixWorld();
    hlod.updateMatrixWorld(true);
    expect(calls).toBe(0);

    hlod.position.x = 100;
    scene.updateMatrixWorld();
    expect(calls).toBe(1);
    expect(worldX(original)).toBeCloseTo(x + 100);
    expect(worldX(proxy)).toBeCloseTo(100);

    scene.position.x = 10; // a moving ancestor too
    scene.updateMatrixWorld();
    expect(worldX(original)).toBeCloseTo(x + 110);
  });

  it('still updates a mesh flagged with matrixWorldNeedsUpdate', async () => {
    const hlod = await buildRow();
    hlod.updateMatrixWorld();
    const original = hlod.nodes.find((n) => n.originals.length > 0)!.originals[0]!;
    original.matrix.makeTranslation(-50, 0, 0);
    original.matrixWorldNeedsUpdate = true;
    hlod.updateMatrixWorld();
    expect(worldX(original)).toBeCloseTo(-50);
  });
});
