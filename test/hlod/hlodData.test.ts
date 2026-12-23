import { FORMAT_VERSION } from '../../src/io/container.js';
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
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildHlod, type BuildHlodResult } from '../../src/hlod/buildHlod.js';
import { exportHlod, importHlod, importTuning } from '../../src/hlod/hlodData.js';
import { Hlod } from '../../src/hlod/Hlod.js';
import { jsonChunkTuning } from '../../src/io/jsonChunks.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { ContainerReader } from '../../src/io/container.js';
import { toRawGeometry } from '../../src/simplify/simplifyGeometry.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import type { SimplifyRequest } from '../../src/worker/protocol.js';
import { FakeWorker } from '../helpers/FakeWorker.js';
import { proxyOf } from '../helpers/hlodProxy.js';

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

async function build(root: Group, signal?: AbortSignal): Promise<BuildHlodResult> {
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

/** Triangles of an index, each rotated to start with its smallest index. */
function triangles(index: ArrayLike<number>): string[] {
  const result: string[] = [];
  for (let t = 0; t < index.length; t += 3) {
    const v = [index[t]!, index[t + 1]!, index[t + 2]!];
    const first = v.indexOf(Math.min(...v));
    result.push([0, 1, 2].map((k) => v[(first + k) % 3]).join());
  }
  return result;
}

beforeAll(async () => {
  await initSimplifier();
});

describe('exportHlod / importHlod', () => {
  it('restores the hierarchy, errors and proxies without building', async () => {
    const root = createCity();
    const built = await build(root);
    expect(built.hlod.nodes.some((n) => proxyOf(n, 'baked'))).toBe(true);
    const imported = await importHlod(root, await exportHlod(built.hlod));
    const { hlod } = imported;

    expect(hlod.name).toBe(built.hlod.name);
    expect(hlod.nodes).toHaveLength(built.hlod.nodes.length);
    hlod.nodes.forEach((node, i) => {
      const reference = built.hlod.nodes[i]!;
      expect(node.depth).toBe(reference.depth);
      expect(node.box.equals(reference.box)).toBe(true);
      expect(node.sphere.equals(reference.sphere)).toBe(true);
      expect(node.error).toBe(reference.error);
      expect(node.proxies.map((p) => [p.kind, p.error])).toEqual(
        reference.proxies.map((p) => [p.kind, p.error]),
      );
      expect(node.children.length).toBe(reference.children.length);
      expect(node.originals.map((m) => m.name)).toEqual(reference.originals.map((m) => m.name));
      expect(node.originals.map((m) => m.matrix.toArray())).toEqual(
        reference.originals.map((m) => m.matrix.toArray()),
      );
      for (const kind of ['textured', 'baked', 'atlas'] as const) {
        const proxy = proxyOf(node, kind);
        const expected = proxyOf(reference, kind);
        expect(proxy === null).toBe(expected === null);
        if (!proxy || !expected) continue;
        expect(proxy.name).toBe(expected.name);
        expect(proxy.castShadow).toBe(expected.castShadow);
        expect(proxy.geometry.groups).toEqual(expected.geometry.groups);
        // Positions are packed on the grid of the saved data: the same values and matrix.
        expect(proxy.geometry.getAttribute('position').array).toBeInstanceOf(Int16Array);
        expect(proxy.matrix.toArray()).toEqual(expected.matrix.toArray());
        // Same triangles in the same order and winding (the index codec may rotate them).
        expect(triangles(proxy.geometry.getIndex()!.array)).toEqual(
          triangles(expected.geometry.getIndex()!.array),
        );
        // ... but the provoking (last) vertex of each triangle keeps its atlas tile.
        const tile = expected.geometry.getAttribute('atlasTile');
        if (tile) {
          const provoking = (mesh: Mesh): string[] => {
            const index = mesh.geometry.getIndex()!.array;
            const tiles = mesh.geometry.getAttribute('atlasTile').array;
            const result: string[] = [];
            for (let t = 2; t < index.length; t += 3) {
              const v = index[t]! * 4;
              result.push(Array.from(tiles.slice(v, v + 4)).join());
            }
            return result;
          };
          expect(provoking(proxy)).toEqual(provoking(expected));
        }
        expect(Object.keys(proxy.geometry.attributes)).toEqual(
          Object.keys(expected.geometry.attributes),
        );
        for (const [name, attribute] of Object.entries(proxy.geometry.attributes)) {
          const reference = expected.geometry.getAttribute(name);
          expect([attribute.itemSize, attribute.normalized]).toEqual([
            reference.itemSize,
            reference.normalized,
          ]);
          expect(attribute.array.constructor).toBe(reference.array.constructor);
          const values = Array.from(attribute.array);
          const expectedValues = Array.from(reference.array);
          if (name === 'uv') {
            values.forEach((v, k) => {
              expect(Math.abs(v - expectedValues[k]!)).toBeLessThanOrEqual(2 ** -13 + 1e-6);
            });
          } else {
            expect(values).toEqual(expectedValues);
          }
        }
      }
      // The baked variant shares the buffers of the proxy.
      if (proxyOf(node, 'baked')) {
        expect(proxyOf(node, 'baked')!.geometry.getIndex()).toBe(
          proxyOf(node)!.geometry.getIndex(),
        );
      }
    });

    const { buildTimeMs: _a, mergeTimeMs: _b, ...stats } = imported.stats;
    const { buildTimeMs: _c, mergeTimeMs: _d, ...expectedStats } = built.stats;
    expect(stats).toEqual(expectedStats);
  });

  it('uses the materials of the model and recreates the baked and atlas ones', async () => {
    const root = createCity();
    const built = await build(root);
    const { hlod } = await importHlod(root, await exportHlod(built.hlod));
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
    const withAtlas = (h: Hlod): number => h.nodes.filter((n) => proxyOf(n, 'atlas')).length;
    expect(withAtlas(hlod)).toBe(withAtlas(built.hlod));
    expect(withAtlas(hlod)).toBeGreaterThan(0);
  });

  it('selects the same meshes and exports the same bytes again', async () => {
    const root = createCity();
    const built = await build(root);
    const data = await exportHlod(built.hlod);
    const imported = (await importHlod(root, new Uint8Array(data))).hlod;
    const near = visibleFrom(built.hlod, -5, 2);
    expect(near.some((name) => name.startsWith('s'))).toBe(true);
    expect(near.some((name) => name.startsWith('hlod-proxy'))).toBe(true);
    expect(visibleFrom(imported, -5, 2)).toEqual(near);
    for (const z of [200, 2000]) {
      expect(visibleFrom(imported, z)).toEqual(visibleFrom(built.hlod, z));
    }
    expect(new Uint8Array(await exportHlod(imported))).toEqual(new Uint8Array(data));
  });

  it('stores the nodes in JSON chunks outside the header', async () => {
    const root = createCity();
    const built = await build(root);
    const chars = jsonChunkTuning.chars;
    try {
      jsonChunkTuning.chars = 1000;
      const data = await exportHlod(built.hlod);
      const reader = await ContainerReader.open<{ nodes: number[] }>(data, 'hlod');
      expect(reader.body.nodes.length).toBeGreaterThan(2);
      expect(new DataView(data).getUint32(8, true)).toBeLessThan(1000);
      const imported = (await importHlod(root, data)).hlod;
      expect(imported.nodes.map((n) => n.error)).toEqual(built.hlod.nodes.map((n) => n.error));
      jsonChunkTuning.chars = chars;
      expect(new Uint8Array(await exportHlod(imported)).length).toBeLessThan(data.byteLength);
    } finally {
      jsonChunkTuning.chars = chars;
    }
  });

  it('restores nodes left without a proxy', async () => {
    // Tiny spheres far apart: the upper nodes prune everything and get no proxy.
    const root = new Group();
    const geometry = new SphereGeometry(0.005, 16, 8);
    const material = new MeshStandardMaterial({ color: 'red' });
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        const mesh = new Mesh(geometry, material);
        mesh.position.set(i * 100, 0, j * 100);
        root.add(mesh);
      }
    }
    const built = await build(root);
    expect(proxyOf(built.hlod.root)).toBeNull();
    const data = await exportHlod(built.hlod);
    const imported = (await importHlod(root, new Uint8Array(data))).hlod;
    expect(imported.nodes.map((n) => n.proxies.length === 0)).toEqual(
      built.hlod.nodes.map((n) => n.proxies.length === 0),
    );
    expect(imported.nodes.map((n) => n.error)).toEqual(built.hlod.nodes.map((n) => n.error));
    expect(new Uint8Array(await exportHlod(imported))).toEqual(new Uint8Array(data));
  });

  it('compresses the proxies', async () => {
    const built = await build(createCity());
    let raw = 0;
    for (const node of built.hlod.nodes) {
      const geometry = proxyOf(node)?.geometry;
      if (!geometry) continue;
      raw += geometry.getIndex()!.array.byteLength;
      for (const attribute of Object.values(geometry.attributes)) {
        raw += (attribute.array as Float32Array).byteLength;
      }
    }
    const data = await exportHlod(built.hlod);
    expect(data.byteLength).toBeLessThan(raw * 0.5);
  });

  it('rejects data of another model', async () => {
    const data = await exportHlod((await build(createCity())).hlod);
    const fewer = createCity();
    fewer.remove(fewer.children[0]!);
    await expect(importHlod(fewer, data)).rejects.toThrow('64 meshes were saved, the model has 63');
    const changed = createCity();
    (changed.children[3] as Mesh).geometry = new SphereGeometry(1, 23, 12);
    await expect(importHlod(changed, data)).rejects.toThrow('mesh #3');
    // Same meshes and triangles, but one material where the data refers to several.
    const oneMaterial = createCity();
    const material = new MeshBasicMaterial();
    oneMaterial.traverse((object) => {
      if (object instanceof Mesh) object.material = material;
    });
    await expect(importHlod(oneMaterial, data)).rejects.toThrow(
      'does not match the materials of this model',
    );
  });

  it('exports only an Hlod made by buildHlod or importHlod, with its original meshes', async () => {
    const { hlod } = await build(createCity());
    const copy = new Hlod(hlod.root, hlod.materials);
    await expect(exportHlod(copy)).rejects.toThrow(/created by buildHlod or importHlod/);
    const leaf = hlod.nodes.find((n) => n.originals.length > 0)!;
    leaf.originals[0] = leaf.originals[0]!.clone();
    await expect(exportHlod(hlod)).rejects.toThrow(/original meshes of this Hlod were changed/);
  });

  it('rejects data of another format version', async () => {
    const data = await exportHlod((await build(createCity())).hlod);
    new DataView(data).setUint32(4, 2, true);
    await expect(importHlod(createCity(), data)).rejects.toThrow(
      `Unsupported three-auto-lod data version 2 (expected ${FORMAT_VERSION})`,
    );
  });

  it('can be aborted while importing or exporting', async () => {
    const root = createCity();
    const built = await build(root);
    const data = await exportHlod(built.hlod);
    const before = new AbortController();
    before.abort();
    await expect(importHlod(root, data, before)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(exportHlod(built.hlod, before)).rejects.toMatchObject({ name: 'AbortError' });

    // Aborted while the import yields between slices: every slice looks long, so the
    // import yields (and checks the signal) after each step.
    const controller = new AbortController();
    let calls = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => {
      // Abort somewhere in the middle (after the meshes have been checked).
      if (++calls === 100) controller.abort();
      return calls * 100;
    });
    try {
      await expect(importHlod(root, data, controller)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(calls).toBeGreaterThanOrEqual(100);
    } finally {
      now.mockRestore();
    }
    // The input is untouched.
    expect(root.children).toHaveLength(65);
  });
});

/** Proxy buffers of every node, as plain arrays (position, index, ...). */
function proxyData(hlod: Hlod): unknown[] {
  return hlod.nodes.map((node) => {
    const geometry = proxyOf(node)?.geometry;
    if (!geometry) return null;
    return [
      geometry.getIndex()!.array,
      ...Object.entries(geometry.attributes).map(([name, a]) => [name, a.itemSize, a.array]),
      geometry.groups,
    ];
  });
}

describe('importHlod in workers', () => {
  const tuning = { ...importTuning };
  afterEach(() => {
    Object.assign(importTuning, tuning);
    FakeWorker.reset();
  });

  async function setup(): Promise<{ root: Group; data: ArrayBuffer; expected: unknown[] }> {
    const root = createCity();
    const data = await exportHlod((await build(root)).hlod);
    const expected = proxyData((await importHlod(root, data, { workers: false })).hlod);
    FakeWorker.reset();
    return { root, data, expected };
  }

  it('decodes the proxies in the pool, in chunks, like the main thread', async () => {
    const { root, data, expected } = await setup();
    importTuning.chunkBytes = 2000;
    const pool = new SimplifyWorkerPool({ size: 3, createWorker: () => new FakeWorker() });
    // Count the chunks sent and not settled yet (their copies exist at the same time).
    const decodeArrays = pool.decodeArrays.bind(pool);
    let inFlight = 0;
    let maxInFlight = 0;
    let sent = 0;
    pool.decodeArrays = (...args) => {
      sent++;
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      return decodeArrays(...args).finally(() => inFlight--);
    };
    try {
      const { hlod } = await importHlod(root, data, { pool });
      expect(proxyData(hlod)).toEqual(expected);
      const decodes = FakeWorker.instances.flatMap((w) => w.kinds).filter((k) => k === 'decode');
      expect(decodes.length).toBeGreaterThanOrEqual(3);
      expect(sent).toBeGreaterThan(6);
      expect(maxInFlight).toBe(3 * importTuning.chunksPerWorker);
      // The data is copied, not transferred.
      expect(data.byteLength).toBeGreaterThan(0);
      expect(new Uint8Array(await exportHlod(hlod))).toEqual(new Uint8Array(data));
      // The pool is the caller's: still usable.
      expect(pool.workerCount).toBeGreaterThan(0);
    } finally {
      pool.dispose();
    }
  });

  it('copies and sends one chunk at a time, yielding in between', async () => {
    const { root, data, expected } = await setup();
    importTuning.chunkBytes = 2000;
    const pool = new SimplifyWorkerPool({ size: 3, createWorker: () => new FakeWorker() });
    const decodeArrays = pool.decodeArrays.bind(pool);
    // A send while the previous send's microtask is pending ran in the same synchronous run.
    let pending = false;
    let together = 0;
    let sent = 0;
    pool.decodeArrays = (...args) => {
      sent++;
      if (pending) together++;
      pending = true;
      queueMicrotask(() => (pending = false));
      return decodeArrays(...args);
    };
    try {
      const { hlod } = await importHlod(root, data, { pool });
      expect(proxyData(hlod)).toEqual(expected);
      expect(sent).toBeGreaterThan(6);
      expect(together).toBe(0);
    } finally {
      pool.dispose();
    }
  });

  it('falls back to the main thread when workers fail', async () => {
    const { root, data, expected } = await setup();
    importTuning.chunkBytes = 2000;
    const pool = new SimplifyWorkerPool({
      size: 2,
      createWorker: () => Object.assign(new FakeWorker(), { crashNext: true }),
    });
    try {
      const { hlod } = await importHlod(root, data, { pool });
      expect(proxyData(hlod)).toEqual(expected);
      expect(FakeWorker.instances.length).toBeGreaterThan(0);
    } finally {
      pool.dispose();
    }
  });

  it('does not wait for a pool that is busy with other jobs', async () => {
    const { root, data, expected } = await setup();
    importTuning.chunkBytes = 2000;
    // The only worker holds its first job (like a long build) until released.
    let release = (): void => {};
    class HoldingWorker extends FakeWorker {
      private held = true;
      override postMessage(message: unknown, transfer: Transferable[]): void {
        if (!this.held) {
          super.postMessage(message, transfer);
          return;
        }
        this.held = false;
        this.kinds.push((message as { kind: SimplifyRequest['kind'] }).kind);
        release = () => super.postMessage(message, transfer);
      }
    }
    const pool = new SimplifyWorkerPool({ size: 1, createWorker: () => new HoldingWorker() });
    try {
      const { raw } = toRawGeometry(new SphereGeometry(1, 8, 4));
      const busy = pool.borderPositions(raw);
      const decodeArrays = pool.decodeArrays.bind(pool);
      let sent = 0;
      pool.decodeArrays = (...args) => {
        sent++;
        return decodeArrays(...args);
      };
      const { hlod } = await importHlod(root, data, { pool });
      // Its only worker is taken by another job: no chunk was copied to wait behind it.
      expect(sent).toBe(0);
      expect(proxyData(hlod)).toEqual(expected);
      // Every chunk was taken back from the queue and decoded on the main thread.
      expect(FakeWorker.instances).toHaveLength(1);
      expect(FakeWorker.instances[0]!.kinds).toEqual(['borders']);
      expect(pool.pending).toBe(0);
      release();
      await expect(busy).resolves.toBeInstanceOf(Float32Array);
    } finally {
      pool.dispose();
    }
  });

  it('keeps using an idle pool, and resumes when a busy pool becomes free', async () => {
    const { root, data, expected } = await setup();
    importTuning.chunkBytes = 2000;
    // Slow workers: the main thread catches up with the chunks.
    class SlowWorker extends FakeWorker {
      override postMessage(message: unknown, transfer: Transferable[]): void {
        const request = structuredClone(message, { transfer });
        setTimeout(() => super.postMessage(request, []), 5);
      }
    }
    /** Counts the chunks sent, and those taken back before a worker started them. */
    const counted = (pool: SimplifyWorkerPool): { sent: number; takenBack: number } => {
      const decodeArrays = pool.decodeArrays.bind(pool);
      const count = { sent: 0, takenBack: 0 };
      pool.decodeArrays = (data, arrays, signal, onStart) => {
        count.sent++;
        let started = false;
        signal?.addEventListener('abort', () => {
          if (!started) count.takenBack++;
        });
        return decodeArrays(data, arrays, signal, () => {
          started = true;
          onStart?.();
        });
      };
      return count;
    };
    const decodes = (): number =>
      FakeWorker.instances.flatMap((w) => w.kinds).filter((k) => k === 'decode').length;

    // Idle pool: every chunk goes to the worker (none is decoded on the main thread).
    const idle = new SimplifyWorkerPool({ size: 1, createWorker: () => new SlowWorker() });
    const idleCount = counted(idle);
    try {
      const { hlod } = await importHlod(root, data, { pool: idle });
      expect(proxyData(hlod)).toEqual(expected);
      expect(idleCount.sent).toBeGreaterThan(importTuning.chunksPerWorker);
      expect(decodes()).toBe(idleCount.sent);
      expect(idleCount.takenBack).toBe(0);
    } finally {
      idle.dispose();
    }

    // Busy at first (another job holds the only worker, released soon): the first chunks are
    // decoded on the main thread, then the workers are used again.
    FakeWorker.reset();
    let release = (): void => {};
    class HoldingWorker extends FakeWorker {
      private held = true;
      override postMessage(message: unknown, transfer: Transferable[]): void {
        if (!this.held) {
          super.postMessage(message, transfer);
          return;
        }
        this.held = false;
        release = () => super.postMessage(message, transfer);
      }
    }
    const busy = new SimplifyWorkerPool({ size: 1, createWorker: () => new HoldingWorker() });
    const busyCount = counted(busy);
    // Every slice yields, so the other job can finish during the import; it is released once
    // the main thread has decoded a few arrays itself.
    let calls = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => ++calls * 100);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with apply below
    const get = ContainerReader.prototype.get;
    let gets = 0;
    const spy = vi.spyOn(ContainerReader.prototype, 'get').mockImplementation(function (
      this: ContainerReader<unknown>,
      ...args
    ) {
      if (++gets === 10) setTimeout(() => release(), 0);
      return get.apply(this, args);
    });
    try {
      const other = busy.borderPositions(toRawGeometry(new SphereGeometry(1, 8, 4)).raw);
      const { hlod } = await importHlod(root, data, { pool: busy });
      await other;
      expect(proxyData(hlod)).toEqual(expected);
      expect(busyCount.sent).toBeGreaterThan(0);
      expect(decodes()).toBe(busyCount.sent);
      // No chunk was copied and sent only to be taken back.
      expect(busyCount.takenBack).toBe(0);
      // Not all: the chunks needed while the worker was busy were decoded on the main thread.
      expect(busyCount.sent).toBeLessThan(idleCount.sent);
    } finally {
      now.mockRestore();
      spy.mockRestore();
      busy.dispose();
    }
  });

  it('creates and disposes a temporary pool when Worker exists', async () => {
    const { root, data, expected } = await setup();
    importTuning.minWorkerBytes = 0;
    importTuning.chunkBytes = 2000;
    class StubWorker extends FakeWorker {
      constructor(_url: URL, _options: WorkerOptions) {
        super();
      }
    }
    vi.stubGlobal('Worker', StubWorker);
    try {
      const { hlod } = await importHlod(root, data);
      expect(proxyData(hlod)).toEqual(expected);
      expect(FakeWorker.instances.length).toBeGreaterThan(0);
      expect(FakeWorker.instances.flatMap((w) => w.kinds)).toContain('decode');
      // Disposed after the import.
      expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true);

      // Below the threshold, no pool is created.
      FakeWorker.reset();
      importTuning.minWorkerBytes = Infinity;
      await importHlod(root, data);
      expect(FakeWorker.instances).toHaveLength(0);

      // A pool of the caller is used and not disposed.
      const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
      try {
        await importHlod(root, data, { pool });
        expect(FakeWorker.instances.length).toBeGreaterThan(0);
        expect(FakeWorker.instances.some((w) => !w.terminated)).toBe(true);
      } finally {
        pool.dispose();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses no worker when told not to or without Worker', async () => {
    const { root, data } = await setup();
    const pool = new SimplifyWorkerPool({ createWorker: () => new FakeWorker() });
    try {
      await importHlod(root, data, { pool, workers: false });
      // Node has no Worker: no temporary pool either.
      importTuning.minWorkerBytes = 0;
      await importHlod(root, data);
      expect(FakeWorker.instances).toHaveLength(0);
    } finally {
      pool.dispose();
    }
  });

  it('cancels the decoding when aborted', async () => {
    const { root, data } = await setup();
    importTuning.chunkBytes = 2000;
    const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
    try {
      const controller = new AbortController();
      const promise = importHlod(root, data, { pool, signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 0));
      controller.abort();
      await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
      expect(pool.pending).toBe(0);
      // The pool still works afterwards.
      const { hlod } = await importHlod(root, data, { pool });
      expect(hlod.nodes.length).toBeGreaterThan(1);
    } finally {
      pool.dispose();
    }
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
