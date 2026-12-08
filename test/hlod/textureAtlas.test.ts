import {
  ClampToEdgeWrapping,
  RepeatWrapping,
  DataTexture,
  Group,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  SphereGeometry,
  SRGBColorSpace,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildHlod, type BuildHlodResult } from '../../src/hlod/buildHlod.js';
import {
  atlasLayout,
  atlasTileSize,
  isAtlasable,
  readTile,
  tileCode,
  type TextureAtlas,
} from '../../src/hlod/textureAtlas.js';
import { distanceFactor } from '../../src/lod/screenSpaceError.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';
import { proxyOf, errorOf } from '../helpers/hlodProxy.js';

/** A size x size checkerboard of `cell`-texel squares. */
function checker(size: number, color = 255, cell = 1): DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const v = (Math.floor(x / cell) + Math.floor(y / cell)) & 1 ? color : 0;
      data.set([v, v, v, 255], (y * size + x) * 4);
    }
  }
  const texture = new DataTexture(data, size, size);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

beforeAll(async () => {
  await initSimplifier();
});

describe('texture atlas layout', () => {
  it('uses power-of-two grids and shrinks tiles to fit 4096 texels', () => {
    expect(atlasLayout(1, 256)).toEqual({ columns: 1, width: 256, height: 256 });
    expect(atlasLayout(5, 256)).toEqual({ columns: 4, width: 1024, height: 512 });
    expect(atlasTileSize(20, 256)).toBe(256);
    expect(atlasTileSize(300, 256)).toBe(128);
    expect(atlasTileSize(100, 300)).toBe(256); // rounded down to a power of two
    expect(atlasTileSize(1e6, 256)).toBeNull();
  });

  it('accepts sRGB maps without a texture transform only', () => {
    const texture = checker(8);
    expect(isAtlasable(texture)).toBe(true);
    texture.repeat.set(2, 2);
    expect(isAtlasable(texture)).toBe(false);
    const linear = checker(8);
    linear.colorSpace = '';
    expect(isAtlasable(linear)).toBe(false);
  });

  it('reads data textures into tiles with v = 0 first', () => {
    const data = new Uint8Array(2 * 2 * 4);
    data.set([10, 0, 0, 255], 0); // row 0 (v = 0 without flipY)
    data.set([20, 0, 0, 255], 8); // row 1
    const texture = new DataTexture(data, 2, 2);
    texture.colorSpace = SRGBColorSpace;
    expect(readTile(texture, 2)?.[0]).toBe(10);
    texture.flipY = true;
    expect(readTile(texture, 2)?.[0]).toBe(20);
    // Downscaling averages in linear space: black and white give 0.5 linear = 188 sRGB.
    expect(readTile(checker(4), 2)?.[0]).toBe(188);
  });

  it('encodes tile position and wrap modes per vertex', () => {
    const a = checker(4);
    a.wrapS = a.wrapT = RepeatWrapping;
    const b = checker(4);
    b.wrapS = ClampToEdgeWrapping;
    b.wrapT = RepeatWrapping;
    const atlas = {
      columns: 2,
      tiles: new Map([
        [a, 0],
        [b, 3],
      ]),
    } as unknown as TextureAtlas;
    expect(tileCode(atlas, a)).toEqual([0, 0, 0, 1]);
    expect(tileCode(atlas, b)).toEqual([1, 1, 1, 1]);
    expect(tileCode(atlas, null)).toEqual([0, 0, 0, 0]);
  });
});

describe('buildHlod with a texture atlas', () => {
  /**
   * Two textured materials (16-texel squares: detail that survives a 64-texel tile but not
   * averaging) and one plain one.
   */
  function createScene(): Group {
    const root = new Group();
    const materials = [
      new MeshStandardMaterial({ map: checker(256, 255, 16) }),
      new MeshStandardMaterial({ map: checker(256, 128, 16) }),
      new MeshStandardMaterial({ color: 'red' }),
    ];
    const geometry = new SphereGeometry(1, 24, 12);
    for (let i = 0; i < 6; i++) {
      const mesh = new Mesh(geometry, materials[i % 3]);
      mesh.position.set(i * 3, 0, 0);
      root.add(mesh);
    }
    return root;
  }

  async function build(textureAtlas: boolean): Promise<BuildHlodResult> {
    const pool = new SimplifyWorkerPool({ size: 1, createWorker: () => new FakeWorker() });
    try {
      return await buildHlod(createScene(), {
        pool,
        maxMeshesPerLeaf: 6,
        textureAtlas,
        atlasTileSize: 64,
      });
    } finally {
      pool.dispose();
    }
  }

  it('draws atlased textures and untextured materials in one call', async () => {
    const { hlod, stats } = await build(true);
    const node = hlod.root;
    expect(stats.atlas.textures).toBe(2);
    expect(stats.atlas.tileSize).toBe(64);
    expect(proxyOf(node)?.geometry.groups).toHaveLength(3); // plain (vertex colors) + 2 maps
    expect(proxyOf(node, 'atlas')?.geometry.groups).toHaveLength(1);
    expect(proxyOf(node, 'baked')?.geometry.groups).toHaveLength(1);
    expect(stats.depths.map((s) => s.drawCalls.atlas)).toEqual([1]);
    expect(proxyOf(node, 'atlas')?.geometry.getAttribute('atlasTile')).toBeDefined();
    // Shares the buffers of the textured proxy.
    expect(proxyOf(node, 'atlas')?.geometry.getIndex()).toBe(proxyOf(node)?.geometry.getIndex());
  });

  it('gives every variant (atlas included) the shadow flags of the originals', async () => {
    const root = createScene();
    root.traverse((object) => {
      object.castShadow = true;
      object.receiveShadow = true;
    });
    const pool = new SimplifyWorkerPool({ size: 1, createWorker: () => new FakeWorker() });
    const { hlod } = await buildHlod(root, { pool, maxMeshesPerLeaf: 6, atlasTileSize: 64 });
    pool.dispose();
    expect(hlod.root.proxies.map((p) => p.kind)).toEqual(['baked', 'atlas', 'textured']);
    for (const { mesh } of hlod.root.proxies) {
      expect([mesh.castShadow, mesh.receiveShadow]).toEqual([true, true]);
    }
  });

  it('keeps the atlas tiles when proxies are merged again', async () => {
    const pool = new SimplifyWorkerPool({ size: 1, createWorker: () => new FakeWorker() });
    const { hlod } = await buildHlod(createScene(), {
      pool,
      maxMeshesPerLeaf: 2,
      atlasTileSize: 64,
    });
    pool.dispose();
    expect(hlod.root.children.length).toBeGreaterThan(0);
    const tiles = proxyOf(hlod.root)?.geometry.getAttribute('atlasTile');
    const textured = Array.from({ length: tiles?.count ?? 0 }, (_, v) => tiles?.getW(v));
    expect(textured.filter((w) => w === 1).length).toBeGreaterThan(0);
  });

  it('orders the errors: textured <= atlas (tile texels) <= baked (average)', async () => {
    const { hlod } = await build(true);
    const node = hlod.root;
    expect(errorOf(node, 'atlas')).toBeGreaterThanOrEqual(node.error);
    expect(errorOf(node, 'atlas')).toBeLessThan(errorOf(node, 'baked'));
  });

  it('selects the atlas variant between the baked and the textured one', async () => {
    const { hlod } = await build(true);
    const node = hlod.root;
    const errors = { textured: 0, atlas: 1, baked: 100 };
    node.error = 0;
    for (const proxy of node.proxies) proxy.error = errors[proxy.kind];
    const camera = new PerspectiveCamera(50, 1, 0.01, 1e7);
    const k = distanceFactor({ fov: 50, viewportHeight: 800, pixelError: hlod.pixelError });
    let time = 0;
    const select = (distance: number): string => {
      const center = node.sphere.center;
      camera.position.set(center.x, center.y, center.z + node.sphere.radius + distance);
      camera.lookAt(center);
      camera.updateMatrixWorld();
      hlod.update(camera, 800, (time += 10)); // past any cross-fade
      const visible = hlod.proxiesGroup.children.find((c) => c.visible);
      return visible?.name ?? 'originals';
    };
    expect(select(k * 200)).toMatch(/-baked$/);
    expect(select(k * 10)).toMatch(/-atlas$/);
    expect(hlod.selection.depths.reduce((n, d) => n + d.atlas, 0)).toBe(1);
  });

  it('can be turned off', async () => {
    const { hlod, stats } = await build(false);
    expect(stats.atlas.textures).toBe(0);
    expect(proxyOf(hlod.root, 'atlas')).toBeNull();
    expect(hlod.materials.some((m) => m.name === 'hlod-atlas')).toBe(false);
  });
});
