import {
  Group,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
  SphereGeometry,
  Vector3,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  buildHlod,
  type BuildHlodOptions,
  type BuildHlodResult,
} from '../../src/hlod/buildHlod.js';
import { cloneOriginal, collectItems } from '../../src/hlod/hlodInputs.js';
import { isHlod, type HlodNode } from '../../src/hlod/Hlod.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';
import { proxyOf } from '../helpers/hlodProxy.js';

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

async function build(
  root = createCity(),
  options: BuildHlodOptions = {},
): Promise<BuildHlodResult> {
  const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
  try {
    return await buildHlod(root, { pool, maxMeshesPerLeaf: 4, ...options });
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
    expect(isHlod(hlod)).toBe(true);
    expect(isHlod(new Group())).toBe(false);
    expect(stats.meshes).toBe(64);
    expect(stats.leaves).toBe(16);
    expect(stats.nodes).toBe(31);
    expect(stats.depth).toBe(4);
    expect(hlod.nodes.every((n) => proxyOf(n) !== null)).toBe(true);
    expect(hlod.originalsGroup.children).toHaveLength(64);
  });

  it('reduces triangles and draw calls towards the root', async () => {
    const { stats } = await build();
    for (let d = 1; d <= stats.depth; d++) {
      expect(stats.depths[d - 1]!.triangles).toBeLessThan(stats.depths[d]!.triangles);
    }
    expect(stats.depths[stats.depth]!.triangles).toBeLessThan(stats.originalTriangles);
    // Two materials: at most two draw calls per proxy.
    expect(stats.depths[0]!.drawCalls.baked).toBeLessThanOrEqual(2);
  });

  it('simplifies proxies no further than minProxyTriangles and minProxyRatio', async () => {
    // A large error budget: only the floor stops the simplification (without one, proxies are
    // pruned away).
    const depthTriangles = async (options: BuildHlodOptions): Promise<number[]> => {
      const { stats } = await build(createCity(), { proxyErrorRatio: 1, ...options });
      return stats.depths.map((d) => d.triangles);
    };
    expect((await depthTriangles({ minProxyTriangles: 1 }))[0]).toBe(0);
    // Every node keeps about 2000 triangles (leaves have 4 x 528 as input).
    const floored = await depthTriangles({ minProxyTriangles: 2000 });
    floored.forEach((triangles, depth) => {
      expect(triangles).toBeGreaterThan(1900 * 2 ** depth);
    });

    // The ratio applies to the merged input (the proxies of the children): about half per depth.
    const halved = await depthTriangles({ minProxyTriangles: 1, minProxyRatio: 0.5 });
    expect(halved.at(-1)).toBeGreaterThan(64 * 528 * 0.48);
    for (let d = 0; d < halved.length - 1; d++) {
      expect(halved[d]).toBeGreaterThan(halved[d + 1]! * 0.48);
    }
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

    expect(baked.stats.bake.materials).toBe(4);
    expect(baked.stats.depths.every((s, d) => s.drawCalls.baked === 2 ** d)).toBe(true);
    expect(grouped.stats.depths.at(-1)!.drawCalls.baked).toBeGreaterThan(
      baked.stats.depths.at(-1)!.drawCalls.baked,
    );
    // Untextured materials are already in one group of the proxy: no separate baked variant.
    expect(proxyOf(baked.hlod.root, 'baked')).toBeNull();
    const proxy = proxyOf(baked.hlod.root)!;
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
    const placed = root.children.length;
    root.add(new InstancedMesh(new SphereGeometry(), materials[0], 3));
    const hidden = new Mesh(new SphereGeometry(), materials[0]);
    hidden.visible = false;
    root.add(hidden);
    const { stats } = await build(root);
    expect(stats.skipped.instanced).toBe(1);
    expect(stats.skipped.invisible).toBe(1);
    expect(stats.meshes).toBe(stats.hlodMeshes + 2);
    expect(stats.hlodMeshes).toBe(placed);
  });

  it('leaves no proxy where everything was pruned, and none above it', async () => {
    // Tiny spheres far apart: the error budget of the upper nodes exceeds every object.
    const root = new Group();
    const geometry = new SphereGeometry(0.005, 16, 8);
    for (let i = 0; i < 8; i++) {
      for (let j = 0; j < 8; j++) {
        const mesh = new Mesh(geometry, materials[0]);
        mesh.position.set(i * 100, 0, j * 100);
        root.add(mesh);
      }
    }
    const { hlod, stats } = await build(root);
    const lost = hlod.nodes.filter((n) => n.proxies.length === 0);
    expect(lost).toContain(hlod.root);
    // Every proxy that exists has triangles (an empty one would make its content vanish).
    for (const node of hlod.nodes) {
      for (const { mesh } of node.proxies)
        expect(mesh.geometry.getIndex()!.count).toBeGreaterThan(0);
    }
    // A node without a proxy has none above it either (its parent would have a hole).
    const parentOf = new Map(hlod.nodes.flatMap((n) => n.children.map((c) => [c, n])));
    for (const node of lost) {
      const parent = parentOf.get(node);
      if (parent) expect(proxyOf(parent)).toBeNull();
    }
    expect(stats.depths[0]!.triangles).toBe(0);
    // From far away the deepest proxies that exist are drawn instead of nothing.
    const camera = new PerspectiveCamera(50, 1, 0.1, 1e7);
    camera.position.set(350, 1e5, 350);
    camera.lookAt(350, 0, 350);
    camera.updateMatrixWorld();
    hlod.update(camera, 800, 0);
    const drawn =
      hlod.selection.originals + hlod.selection.depths.reduce((n, d) => n + d.proxies, 0);
    expect(drawn).toBeGreaterThan(0);
    expect(hlod.selection.depths[0]?.proxies ?? 0).toBe(0);
  });
});

describe('cloneOriginal', () => {
  it('makes the same mesh as clone(), sharing geometry and materials', async () => {
    const root = new Group();
    root.position.set(5, 0, 0);
    const mesh = new Mesh(new SphereGeometry(1, 8, 4), [
      new MeshBasicMaterial(),
      new MeshBasicMaterial(),
    ]);
    mesh.name = 'tower';
    mesh.position.set(1, 2, 3);
    mesh.rotation.set(0.1, 0.2, 0.3);
    mesh.scale.set(2, 2, 2);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.renderOrder = 4;
    mesh.frustumCulled = false;
    mesh.layers.set(3);
    mesh.userData = { id: 7, tags: ['a'] };
    mesh.customDepthMaterial = new MeshDepthMaterial({ alphaTest: 0.5 });
    root.add(mesh);
    const [item] = (await collectItems(root)).items;
    if (!item) throw new Error('no item');

    const clone = cloneOriginal(item);
    const reference = mesh.clone(false);
    expect(clone.constructor).toBe(Mesh);
    expect(clone.geometry).toBe(mesh.geometry);
    expect(clone.material).toEqual(mesh.material);
    expect(clone.material).not.toBe(mesh.material); // the array is copied, as clone() does
    for (const key of [
      'name',
      'castShadow',
      'receiveShadow',
      'renderOrder',
      'frustumCulled',
      'visible',
    ] as const) {
      expect(clone[key]).toBe(reference[key]);
    }
    expect(clone.layers.mask).toBe(reference.layers.mask);
    // Unlike clone(), which leaves the custom shadow materials out.
    expect(clone.customDepthMaterial).toBe(mesh.customDepthMaterial);
    expect(clone.userData).toEqual(mesh.userData);
    expect(clone.userData).not.toBe(mesh.userData);
    expect(clone.position.toArray()).toEqual(reference.position.toArray());
    expect(clone.quaternion.toArray()).toEqual(reference.quaternion.toArray());
    expect(clone.scale.toArray()).toEqual(reference.scale.toArray());
    expect(clone.matrixAutoUpdate).toBe(false);
    expect(clone.matrix.equals(item.matrix)).toBe(true);
    expect(clone.parent).toBeNull();
    expect(mesh.parent).toBe(root);
  });

  it('clones subclasses with their own clone()', async () => {
    class Tagged extends Mesh {
      tag = 'x';
    }
    const root = new Group();
    const mesh = new Tagged(new SphereGeometry(1, 8, 4), new MeshBasicMaterial());
    mesh.tag = 'y';
    root.add(mesh);
    const [item] = (await collectItems(root)).items;
    if (!item) throw new Error('no item');
    const clone = cloneOriginal(item);
    expect(clone).toBeInstanceOf(Tagged);
    expect(clone.geometry).toBe(mesh.geometry);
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
    const shown = proxyOf(node)?.visible === true;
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
    expect(hlod.selection.depths.map((d) => d.proxies)).toEqual([1]);
    expect(hlod.selection.originals).toBe(0);
    expect(proxyOf(hlod.root)!.visible).toBe(true);
  });

  it('refines near the camera and stays exclusive', async () => {
    const { hlod } = await build();
    look([-5, 3, -5], [35, 0, 35]);
    hlod.update(camera, 800);
    expect(hlod.selection.originals).toBeGreaterThan(0);
    expect(hlod.selection.depths.reduce((n, d) => n + d.proxies, 0)).toBeGreaterThan(0);
    expectExclusive(hlod.root);
  });

  it('culls nodes outside the frustum with frustumCulling', async () => {
    const { hlod } = await build();
    hlod.frustumCulling = true;
    look([35, 5000, 35], [35, 10000, 35]); // looking away
    hlod.update(camera, 800);
    expect(hlod.selection.culledNodes).toBe(1);
    expect(hlod.proxiesGroup.children.some((p) => p.visible)).toBe(false);
  });

  it('selects nodes outside the frustum by default (frustumCulling off)', async () => {
    const { hlod } = await build();
    expect(hlod.frustumCulling).toBe(false);
    look([35, 5000, 35], [35, 10000, 35]); // looking away
    hlod.update(camera, 800);
    expect(hlod.selection.culledNodes).toBe(0);
    expect(hlod.selection.depths[0]?.proxies).toBe(1);
    expect(proxyOf(hlod.root)!.visible).toBe(true);
  });

  it('selects by the zoom of an orthographic camera, not its distance', async () => {
    const { hlod } = await build();
    // A view 200 units high on 800 px: an error e shows as e * 4 * zoom px (pixelError 2).
    const ortho = new OrthographicCamera(-100, 100, 100, -100, 0.1, 1e5);
    const rootZoom = 2 / (4 * hlod.root.proxies[0]!.error); // the root proxy just fits
    const selectAt = (zoom: number, height: number): { root: number; originals: number } => {
      ortho.position.set(135, height, 35);
      ortho.lookAt(135, 0, 35);
      ortho.updateMatrixWorld();
      ortho.zoom = zoom;
      ortho.updateProjectionMatrix();
      hlod.update(ortho, 800, 0);
      return {
        root: hlod.selection.depths[0]?.proxies ?? 0,
        originals: hlod.selection.originals,
      };
    };
    expect(selectAt(rootZoom * 0.9, 5000)).toEqual({ root: 1, originals: 0 });
    expect(selectAt(1e4, 5000)).toEqual({ root: 0, originals: 64 });
    // Moving an orthographic camera closer does not refine; zooming in does.
    expect(selectAt(rootZoom * 0.9, 20)).toEqual({ root: 1, originals: 0 });
    expect(selectAt(rootZoom * 1.1, 5000).root).toBe(0);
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
    const before = hlod.selection.depths.length;
    hlod.scale.setScalar(20);
    look([700, 8000, 700], [700, 0, 700]); // same view, scaled scene
    hlod.update(camera, 800);
    expect(hlod.selection.depths.length).toBe(before);
  });
});

describe('buildHlod borders and proxy storage', () => {
  /** 4 x 4 terrain tiles (10 x 10, 16 x 16 quads) whose heights match along shared edges. */
  function createTerrain(): Group {
    const root = new Group();
    const material = new MeshStandardMaterial();
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        const geometry = new PlaneGeometry(10, 10, 16, 16);
        const position = geometry.getAttribute('position');
        for (let v = 0; v < position.count; v++) {
          const x = position.getX(v) + i * 10;
          const y = position.getY(v) + j * 10;
          position.setZ(v, Math.sin(x * 0.7) * Math.cos(y * 0.5) * 0.4);
        }
        geometry.computeVertexNormals();
        const mesh = new Mesh(geometry, material);
        mesh.position.set(i * 10, j * 10, 0);
        root.add(mesh);
      }
    }
    return root;
  }

  async function buildTerrain(
    lockNodeBorders: boolean,
    options: BuildHlodOptions = {},
  ): Promise<BuildHlodResult> {
    const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
    try {
      return await buildHlod(createTerrain(), {
        pool,
        maxMeshesPerLeaf: 1,
        proxyErrorRatio: 0.05,
        lockNodeBorders,
        ...options,
      });
    } finally {
      pool.dispose();
    }
  }

  const key = (x: number, y: number, z: number): string =>
    `${Math.fround(x)},${Math.fround(y)},${Math.fround(z)}`;

  /** Positions of a leaf's tile on edges shared with other tiles (HLOD space). */
  function sharedEdgePositions(leaf: HlodNode): string[] {
    const mesh = leaf.originals[0] as Mesh;
    const position = mesh.geometry.getAttribute('position');
    const out: string[] = [];
    const p = new Vector3();
    for (let v = 0; v < position.count; v++) {
      p.fromBufferAttribute(position, v).applyMatrix4(mesh.matrix);
      // Tiles span [-5, 35]; inner tile edges are at 5, 15 and 25.
      const inner = (c: number): boolean => c > -5 && c < 35 && (c + 5) % 10 === 0;
      if (inner(p.x) || inner(p.y)) out.push(key(p.x, p.y, p.z));
    }
    return out;
  }

  function proxyPositions(node: HlodNode): Set<string> {
    const position = (proxyOf(node) as Mesh).geometry.getAttribute('position');
    const set = new Set<string>();
    for (let v = 0; v < position.count; v++) {
      set.add(key(position.getX(v), position.getY(v), position.getZ(v)));
    }
    return set;
  }

  it('keeps the vertices where tiles of different nodes meet', async () => {
    // Without packing the positions on a grid (see the test below), they are kept exactly.
    const { hlod, stats } = await buildTerrain(true, { quantizeProxies: false });
    expect(stats.lockedBorderVertices).toBeGreaterThan(0);
    const leaves = hlod.nodes.filter((n) => n.children.length === 0);
    expect(leaves).toHaveLength(16);
    for (const leaf of leaves) {
      const kept = proxyPositions(leaf);
      const shared = sharedEdgePositions(leaf);
      expect(shared.length).toBeGreaterThan(0);
      expect(shared.filter((k) => !kept.has(k))).toEqual([]);
      // The proxy is still simplified.
      expect(countTriangles(leaf)).toBeLessThan(16 * 16 * 2);
    }
  });

  it('may move those vertices without border locks', async () => {
    const { hlod, stats } = await buildTerrain(false, { quantizeProxies: false });
    expect(stats.lockedBorderVertices).toBe(0);
    const missing = hlod.nodes
      .filter((n) => n.children.length === 0)
      .some((leaf) => {
        const kept = proxyPositions(leaf);
        return sharedEdgePositions(leaf).some((k) => !kept.has(k));
      });
    expect(missing).toBe(true);
  });

  it('stores proxy normals and colors as 8-bit integers', async () => {
    const { hlod } = await buildTerrain(true);
    const geometry = (proxyOf(hlod.root) as Mesh).geometry;
    const normal = geometry.getAttribute('normal');
    const color = geometry.getAttribute('color');
    expect(normal.array).toBeInstanceOf(Int8Array);
    expect(normal.normalized).toBe(true);
    expect(color.array).toBeInstanceOf(Uint8Array);
    expect(Math.hypot(normal.getX(0), normal.getY(0), normal.getZ(0))).toBeCloseTo(1, 1);
  });

  it('packs proxy positions into Int16 on a grid finer than the proxy error', async () => {
    const [packed, exact] = [
      await buildTerrain(true),
      await buildTerrain(true, { quantizeProxies: false }),
    ];
    packed.hlod.nodes.forEach((node, i) => {
      const proxies = node.proxies.map((p) => p.mesh);
      const geometry = (proxyOf(node) as Mesh).geometry;
      const position = geometry.getAttribute('position');
      expect(position.array).toBeInstanceOf(Int16Array);
      expect(position.normalized).toBe(true);
      // Every variant draws the packed buffer with the same matrix.
      for (const mesh of proxies) {
        expect(mesh.geometry.getAttribute('position')).toBe(position);
        expect(mesh.matrix.equals(proxies[0]!.matrix)).toBe(true);
      }
      // Leaves are merged from the same inputs (parents from quantized normals and colors).
      if (node.children.length > 0) return;
      const reference = (proxyOf(exact.hlod.nodes[i]!) as Mesh).geometry.getAttribute('position');
      expect(position.count).toBe(reference.count);
      const step = node.error / 32;
      const p = new Vector3();
      const q = new Vector3();
      for (let v = 0; v < position.count; v++) {
        p.fromBufferAttribute(position, v).applyMatrix4(proxies[0]!.matrix);
        q.fromBufferAttribute(reference, v);
        expect(p.distanceTo(q)).toBeLessThanOrEqual(step);
      }
      // Bounds in the packed space still enclose the positions.
      const box = geometry.boundingBox!.clone().applyMatrix4(proxies[0]!.matrix);
      expect(box.distanceToPoint(p)).toBeLessThan(1e-4);
    });
  });

  it('keeps float normals and colors with quantizeProxies: false', async () => {
    const { hlod } = await buildTerrain(true, { quantizeProxies: false });
    const geometry = (proxyOf(hlod.root) as Mesh).geometry;
    expect(geometry.getAttribute('normal').array).toBeInstanceOf(Float32Array);
    expect(geometry.getAttribute('normal').normalized).toBe(false);
    expect(geometry.getAttribute('color').array).toBeInstanceOf(Float32Array);
  });

  function countTriangles(node: HlodNode): number {
    return ((proxyOf(node) as Mesh).geometry.getIndex()?.count ?? 0) / 3;
  }
});

describe('buildHlod progress, abort and options', () => {
  it('reports progress per node, from (0, n) to (n, n)', async () => {
    const progress: [number, number][] = [];
    const { stats } = await build(createCity(), {
      onProgress: (done, total) => progress.push([done, total]),
    });
    expect(progress[0]).toEqual([0, stats.nodes]);
    expect(progress.at(-1)).toEqual([stats.nodes, stats.nodes]);
    expect(progress).toHaveLength(stats.nodes + 1);
    expect(progress.map(([done]) => done)).toEqual([...progress.keys()]);
  });

  it('rejects with the abort reason and leaves the input untouched', async () => {
    const root = createCity();
    const children = [...root.children];
    const controller = new AbortController();
    const reason = new Error('stop');
    const promise = build(root, {
      signal: controller.signal,
      onProgress: (done) => {
        if (done === 3) controller.abort(reason);
      },
    });
    await expect(promise).rejects.toBe(reason);
    expect(root.children).toEqual(children);
    expect(children.every((c) => c.parent === root)).toBe(true);

    await expect(build(createCity(), { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  });

  it('passes normalWeight, colorWeight and prune to the worker', async () => {
    const pool = new SimplifyWorkerPool({ size: 1, createWorker: () => new FakeWorker() });
    const seen: object[] = [];
    const mergeAndSimplify = pool.mergeAndSimplify.bind(pool);
    pool.mergeAndSimplify = (job, ratio, options = {}, signal) => {
      seen.push(options);
      return mergeAndSimplify(job, ratio, options, signal);
    };
    try {
      await buildHlod(createCity(), {
        pool,
        maxMeshesPerLeaf: 16,
        normalWeight: 0,
        colorWeight: 2,
        prune: false,
      });
    } finally {
      pool.dispose();
    }
    expect(seen.length).toBeGreaterThan(0);
    for (const options of seen) {
      expect(options).toMatchObject({ normalWeight: 0, colorWeight: 2, prune: false });
    }
  });

  it('lets proxies cast / receive shadows when any original below them does', async () => {
    const root = createCity();
    (root.getObjectByName('s0-0') as Mesh).castShadow = true;
    (root.getObjectByName('s7-7') as Mesh).receiveShadow = true;
    const { hlod, stats } = await build(root);
    const below = (node: HlodNode): Mesh[] => [...node.originals, ...node.children.flatMap(below)];
    let cast = 0;
    let receive = 0;
    for (const node of hlod.nodes) {
      const originals = below(node);
      const flags = {
        cast: originals.some((m) => m.name === 's0-0'),
        receive: originals.some((m) => m.name === 's7-7'),
      };
      expect(node.proxies.length).toBeGreaterThan(0);
      for (const { mesh } of node.proxies) {
        expect({ cast: mesh.castShadow, receive: mesh.receiveShadow }).toEqual(flags);
      }
      if (flags.cast) cast++;
      if (flags.receive) receive++;
    }
    // One leaf and its ancestors up to the root (a balanced tree).
    expect(cast).toBe(stats.depth + 1);
    expect(receive).toBe(stats.depth + 1);
  });
});
