import {
  Group,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  SphereGeometry,
  Vector3,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildHlod, type HlodBuildResult } from '../../src/hlod/buildHlod.js';
import type { HlodNode } from '../../src/hlod/Hlod.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';

const materials = [
  new MeshBasicMaterial({ color: 'red' }),
  new MeshBasicMaterial({ color: 'blue' }),
];

/** 8 x 8 spheres on a grid with spacing 10, alternating materials, under a translated root. */
function createCity(): Group {
  const root = new Group();
  root.position.set(100, 0, 0);
  const geometry = new SphereGeometry(1, 24, 12);
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 8; j++) {
      const mesh = new Mesh(geometry, materials[(i + j) % 2]);
      mesh.position.set(i * 10, 0, j * 10);
      mesh.name = `s${i}-${j}`;
      root.add(mesh);
    }
  }
  return root;
}

async function build(root = createCity()): Promise<HlodBuildResult> {
  const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
  try {
    return await buildHlod(root, { pool, maxMeshesPerLeaf: 4 });
  } finally {
    pool.dispose();
  }
}

beforeAll(async () => {
  await initSimplifier();
});

describe('buildHlod', () => {
  it('builds a binary hierarchy with a proxy per node', async () => {
    const { hlod, stats } = await build();
    expect(stats.meshes).toBe(64);
    expect(stats.leaves).toBe(16);
    expect(stats.nodes).toBe(31);
    expect(stats.depth).toBe(4);
    expect(hlod.nodes.every((n) => n.proxy !== null)).toBe(true);
    expect(hlod.originalsGroup.children).toHaveLength(64);
  });

  it('reduces triangles and draw calls towards the root', async () => {
    const { stats } = await build();
    for (let d = 1; d <= stats.depth; d++) {
      expect(stats.trianglesPerDepth[d - 1]).toBeLessThan(stats.trianglesPerDepth[d]!);
    }
    expect(stats.trianglesPerDepth[stats.depth]).toBeLessThan(stats.originalTriangles);
    // Two materials: at most two draw calls per proxy.
    expect(stats.drawCallsPerDepth[0]).toBeLessThanOrEqual(2);
  });

  it('accumulates errors so that a parent never has a smaller error than its children', async () => {
    const { hlod } = await build();
    const check = (node: HlodNode): void => {
      for (const child of node.children) {
        expect(node.error).toBeGreaterThanOrEqual(child.error);
        check(child);
      }
    };
    check(hlod.root);
    expect(hlod.root.error).toBeGreaterThan(0);
  });

  it('keeps original transforms relative to the root and leaves the input untouched', async () => {
    const root = createCity();
    const { hlod } = await build(root);
    expect(root.children).toHaveLength(64);
    hlod.updateMatrixWorld(true);
    const original = root.getObjectByName('s3-5') as Mesh;
    const clone = hlod.originalsGroup.getObjectByName('s3-5') as Mesh;
    expect(clone).not.toBe(original);
    expect(clone.geometry).toBe(original.geometry);
    // The HLOD is in the root's local space: same local position as the original.
    expect(new Vector3().setFromMatrixPosition(clone.matrixWorld).toArray()).toEqual([30, 0, 50]);
  });

  it('folds standard materials into vertex colors: one draw call per proxy', async () => {
    const root = new Group();
    const geometry = new SphereGeometry(1, 24, 12);
    const colors = ['#ff0000', '#00ff00', '#0000ff', '#ffff00'].map(
      (c) => new MeshStandardMaterial({ color: c, roughness: 0.5 }),
    );
    for (let i = 0; i < 32; i++) {
      const mesh = new Mesh(geometry, colors[i % colors.length]);
      mesh.position.set((i % 8) * 10, 0, Math.floor(i / 8) * 10);
      root.add(mesh);
    }
    const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
    const baked = await buildHlod(root, { pool, maxMeshesPerLeaf: 4 });
    const grouped = await buildHlod(root, { pool, maxMeshesPerLeaf: 4, proxyVertexColors: false });
    pool.dispose();

    expect(baked.stats.bakedMaterials).toBe(4);
    expect(baked.stats.drawCallsPerDepth.every((calls, d) => calls === 2 ** d)).toBe(true);
    expect(grouped.stats.drawCallsPerDepth.at(-1)).toBeGreaterThan(
      baked.stats.drawCallsPerDepth.at(-1)!,
    );
    // Untextured materials are already in one group of the proxy: no separate baked variant.
    expect(baked.hlod.root.bakedProxy).toBeNull();
    const proxy = baked.hlod.root.proxy!;
    expect(proxy.geometry.groups).toHaveLength(1);
    expect(proxy.geometry.getAttribute('color')).toBeDefined();
    const bakedMaterial = baked.hlod.materials[
      proxy.geometry.groups[0]!.materialIndex!
    ] as MeshStandardMaterial;
    expect(bakedMaterial.vertexColors).toBe(true);
    expect(bakedMaterial.roughness).toBeCloseTo(0.5);
    // Originals keep their own materials.
    expect((baked.hlod.originalsGroup.children[0] as Mesh).material).toBe(colors[0]);
  });

  it('skips unsupported meshes', async () => {
    const root = createCity();
    root.add(new InstancedMesh(new SphereGeometry(), materials[0], 3));
    const { stats } = await build(root);
    expect(stats.skippedMeshes).toBe(1);
  });
});

describe('Hlod.update', () => {
  const camera = new PerspectiveCamera(50, 1, 0.1, 10000);
  const look = (position: [number, number, number], target: [number, number, number]) => {
    camera.position.set(...position);
    camera.lookAt(...target);
    camera.updateMatrixWorld();
  };

  /** No node may show its proxy while something below it is visible too. */
  const expectExclusive = (node: HlodNode, ancestorShown = false): void => {
    const shown = node.proxy?.visible === true;
    if (ancestorShown) {
      expect(shown).toBe(false);
      for (const mesh of node.originals) expect(mesh.visible).toBe(false);
    }
    for (const child of node.children) expectExclusive(child, ancestorShown || shown);
  };

  it('shows only the root proxy from far away', async () => {
    const { hlod } = await build();
    look([35, 5000, 35], [35, 0, 35]);
    hlod.update(camera, 800);
    expect(hlod.selection.proxiesPerDepth).toEqual([1]);
    expect(hlod.selection.originals).toBe(0);
    expect(hlod.root.proxy!.visible).toBe(true);
  });

  it('refines near the camera and stays exclusive', async () => {
    const { hlod } = await build();
    look([-5, 3, -5], [35, 0, 35]);
    hlod.update(camera, 800);
    expect(hlod.selection.originals).toBeGreaterThan(0);
    expect(hlod.selection.proxiesPerDepth.reduce((a, b) => a + (b ?? 0), 0)).toBeGreaterThan(0);
    expectExclusive(hlod.root);
  });

  it('culls nodes outside the frustum', async () => {
    const { hlod } = await build();
    look([35, 5000, 35], [35, 10000, 35]); // looking away
    hlod.update(camera, 800);
    expect(hlod.selection.culledNodes).toBe(1);
    expect(hlod.proxiesGroup.children.some((p) => p.visible)).toBe(false);
  });

  it('shows all originals when disabled', async () => {
    const { hlod } = await build();
    hlod.enabled = false;
    look([35, 5000, 35], [35, 0, 35]);
    hlod.update(camera, 800);
    expect(hlod.originalsGroup.children.every((m) => m.visible)).toBe(true);
    expect(hlod.proxiesGroup.children.some((p) => p.visible)).toBe(false);
  });

  it('accounts for the world scale of the HLOD', async () => {
    const { hlod } = await build();
    look([35, 400, 35], [35, 0, 35]);
    hlod.update(camera, 800);
    const before = hlod.selection.proxiesPerDepth.length;
    hlod.scale.setScalar(20);
    look([700, 8000, 700], [700, 0, 700]); // same view, scaled scene
    hlod.update(camera, 800);
    expect(hlod.selection.proxiesPerDepth.length).toBe(before);
  });
});
