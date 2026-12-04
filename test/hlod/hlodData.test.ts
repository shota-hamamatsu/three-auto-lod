import {
  DataTexture,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  SphereGeometry,
  SRGBColorSpace,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildHlod, type HlodBuildResult } from '../../src/hlod/buildHlod.js';
import { exportHlod, importHlod } from '../../src/hlod/hlodData.js';
import type { Hlod } from '../../src/hlod/Hlod.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';

function checker(): DataTexture {
  const data = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) data.fill(((i + (i >> 3)) & 1) * 255, i * 4, i * 4 + 4);
  const texture = new DataTexture(data, 8, 8);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

/**
 * 8 x 8 spheres: plain standard, textured standard (baked as average color) and basic
 * (not bakeable) materials, one invisible mesh (skipped).
 */
function createCity(): Group {
  const root = new Group();
  root.name = 'city';
  root.position.set(100, 0, 0);
  const materials = [
    new MeshStandardMaterial({ color: 'red', roughness: 0.4 }),
    new MeshStandardMaterial({ map: checker(), roughness: 0.8 }),
    new MeshBasicMaterial({ color: 'blue' }),
  ];
  const geometry = new SphereGeometry(1, 24, 12);
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 8; j++) {
      const mesh = new Mesh(geometry, materials[(i + j) % 3]);
      mesh.position.set(i * 10, 0, j * 10);
      mesh.name = `s${i}-${j}`;
      mesh.castShadow = i === 0;
      root.add(mesh);
    }
  }
  const hidden = new Mesh(geometry, materials[0]);
  hidden.visible = false;
  root.add(hidden);
  return root;
}

async function build(root: Group, signal?: AbortSignal): Promise<HlodBuildResult> {
  const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
  try {
    return await buildHlod(root, { pool, maxMeshesPerLeaf: 4, ...(signal && { signal }) });
  } finally {
    pool.dispose();
  }
}

/** Names of the meshes `update` shows from a camera at `z`. */
function visibleFrom(hlod: Hlod, z: number, y = 20): string[] {
  const camera = new PerspectiveCamera(50, 1, 0.1, 10000);
  // HLOD space: the city spans x and z from 0 to 70.
  camera.position.set(35, y, z);
  camera.lookAt(35, 0, 35);
  camera.updateMatrixWorld();
  hlod.fadeDuration = 0;
  hlod.update(camera, 600, 0);
  const names: string[] = [];
  hlod.traverse((o) => {
    if ((o as Mesh).isMesh && o.visible) names.push(o.name);
  });
  return names.sort();
}

beforeAll(async () => {
  await initSimplifier();
});

describe('exportHlod / importHlod', () => {
  it('restores the hierarchy, errors and proxies without building', async () => {
    const root = createCity();
    const built = await build(root);
    expect(built.hlod.nodes.some((n) => n.bakedProxy)).toBe(true);
    const imported = importHlod(root, exportHlod(built.hlod));
    const { hlod } = imported;

    expect(hlod.name).toBe(built.hlod.name);
    expect(hlod.nodes).toHaveLength(built.hlod.nodes.length);
    hlod.nodes.forEach((node, i) => {
      const reference = built.hlod.nodes[i]!;
      expect(node.depth).toBe(reference.depth);
      expect(node.box.equals(reference.box)).toBe(true);
      expect(node.sphere.equals(reference.sphere)).toBe(true);
      expect([node.error, node.textureError, node.bakedError]).toEqual([
        reference.error,
        reference.textureError,
        reference.bakedError,
      ]);
      expect(node.children.length).toBe(reference.children.length);
      expect(node.originals.map((m) => m.name)).toEqual(reference.originals.map((m) => m.name));
      expect(node.originals.map((m) => m.matrix.toArray())).toEqual(
        reference.originals.map((m) => m.matrix.toArray()),
      );
      for (const key of ['proxy', 'bakedProxy'] as const) {
        const proxy = node[key];
        const expected = reference[key];
        expect(proxy === null).toBe(expected === null);
        if (!proxy || !expected) continue;
        expect(proxy.name).toBe(expected.name);
        expect(proxy.castShadow).toBe(expected.castShadow);
        expect(proxy.geometry.groups).toEqual(expected.geometry.groups);
        expect(Array.from(proxy.geometry.getIndex()!.array)).toEqual(
          Array.from(expected.geometry.getIndex()!.array),
        );
        expect(Object.keys(proxy.geometry.attributes)).toEqual(
          Object.keys(expected.geometry.attributes),
        );
      }
      // The baked variant shares the buffers of the proxy.
      if (node.bakedProxy) {
        expect(node.bakedProxy.geometry.getIndex()).toBe(node.proxy!.geometry.getIndex());
      }
    });

    const { buildTimeMs: _a, mergeTimeMs: _b, ...stats } = imported.stats;
    const { buildTimeMs: _c, mergeTimeMs: _d, ...expectedStats } = built.stats;
    expect(stats).toEqual(expectedStats);
  });

  it('uses the materials of the model and recreates the baked and atlas ones', async () => {
    const root = createCity();
    const built = await build(root);
    const { hlod } = importHlod(root, exportHlod(built.hlod));
    const sourceMaterials = new Set(
      root.children.map((c) => (c as Mesh).material as MeshStandardMaterial),
    );
    expect(hlod.materials).toHaveLength(built.hlod.materials.length);
    hlod.materials.forEach((material, i) => {
      const expected = built.hlod.materials[i] as MeshStandardMaterial;
      if (sourceMaterials.has(expected)) {
        expect(material).toBe(expected);
      } else {
        expect(material).not.toBe(expected);
        expect(material.name).toBe(expected.name);
        expect(['hlod-baked', 'hlod-atlas']).toContain(material.name);
        expect((material as MeshStandardMaterial).roughness).toBe(expected.roughness);
        expect(material.vertexColors).toBe(true);
      }
    });
    expect(hlod.materials.map((m) => m.name)).toContain('hlod-atlas');
    const withAtlas = (h: Hlod): number => h.nodes.filter((n) => n.atlasProxy).length;
    expect(withAtlas(hlod)).toBe(withAtlas(built.hlod));
    expect(withAtlas(hlod)).toBeGreaterThan(0);
  });

  it('selects the same meshes and exports the same bytes again', async () => {
    const root = createCity();
    const built = await build(root);
    const data = exportHlod(built.hlod);
    const imported = importHlod(root, new Uint8Array(data)).hlod;
    const near = visibleFrom(built.hlod, -5, 2);
    expect(near.some((name) => name.startsWith('s'))).toBe(true);
    expect(near.some((name) => name.startsWith('hlod-proxy'))).toBe(true);
    expect(visibleFrom(imported, -5, 2)).toEqual(near);
    for (const z of [200, 2000]) {
      expect(visibleFrom(imported, z)).toEqual(visibleFrom(built.hlod, z));
    }
    expect(new Uint8Array(exportHlod(imported))).toEqual(new Uint8Array(data));
  });

  it('rejects data of another model', async () => {
    const data = exportHlod((await build(createCity())).hlod);
    const fewer = createCity();
    fewer.remove(fewer.children[0]!);
    expect(() => importHlod(fewer, data)).toThrow('64 meshes were saved, the model has 63');
    const changed = createCity();
    (changed.children[3] as Mesh).geometry = new SphereGeometry(1, 23, 12);
    expect(() => importHlod(changed, data)).toThrow('mesh #3');
  });
});

describe('buildHlod abort', () => {
  it('rejects with the abort reason', async () => {
    const controller = new AbortController();
    const promise = build(createCity(), controller.signal);
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });
});
