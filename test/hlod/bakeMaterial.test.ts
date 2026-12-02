import {
  BoxGeometry,
  DataTexture,
  FloatType,
  Group,
  Mesh,
  MeshStandardMaterial,
  NoColorSpace,
  RGBAFormat,
  SphereGeometry,
  SRGBColorSpace,
  Texture,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { averageTextureColor, bakedColorOf, canBakeMaterial } from '../../src/hlod/bakeMaterial.js';
import { buildHlod } from '../../src/hlod/buildHlod.js';
import { MaterialTable, mergeMeshes } from '../../src/hlod/mergeMeshes.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';

/** 2x1 RGBA8 texture: one opaque red pixel and one black pixel. */
function redBlackTexture(colorSpace: string): DataTexture {
  const texture = new DataTexture(new Uint8Array([255, 0, 0, 255, 0, 0, 0, 255]), 2, 1);
  texture.colorSpace = colorSpace;
  return texture;
}

beforeAll(async () => {
  await initSimplifier();
});

describe('averageTextureColor', () => {
  it('averages 8-bit RGBA data, decoding sRGB to linear first', () => {
    const half = new DataTexture(new Uint8Array([128, 128, 128, 255, 0, 0, 0, 255]), 2, 1);
    half.colorSpace = SRGBColorSpace;
    const c = averageTextureColor(half)!;
    // sRGB 128 is ~0.2158 in linear space; the average with black is half of that.
    expect(c.r).toBeCloseTo(0.2158 / 2, 3);

    const linear = new DataTexture(new Uint8Array([128, 128, 128, 255, 0, 0, 0, 255]), 2, 1);
    linear.colorSpace = NoColorSpace;
    expect(averageTextureColor(linear)!.r).toBeCloseTo(128 / 255 / 2, 5);
  });

  it('averages float RGBA data as is', () => {
    const texture = new DataTexture(
      new Float32Array([0.2, 0.4, 0.6, 1, 0.4, 0.6, 0.8, 1]),
      2,
      1,
      RGBAFormat,
      FloatType,
    );
    const c = averageTextureColor(texture)!;
    expect([c.r, c.g, c.b].map((v) => +v.toFixed(5))).toEqual([0.3, 0.5, 0.7]);
  });

  it('caches the result per texture', () => {
    const texture = redBlackTexture(NoColorSpace);
    expect(averageTextureColor(texture)).toBe(averageTextureColor(texture));
  });

  it('returns null for unreadable images', () => {
    expect(averageTextureColor(new Texture())).toBeNull();
    // RGB-only data is not supported.
    expect(averageTextureColor(new DataTexture(new Uint8Array(6), 2, 1))).toBeNull();
    // Image elements need a 2D canvas, which Node does not have.
    expect(averageTextureColor(new Texture({ width: 4, height: 4 } as never))).toBeNull();
  });
});

describe('bakedColorOf', () => {
  it('multiplies the material color with the average color of its map', () => {
    const material = new MeshStandardMaterial({ map: redBlackTexture(NoColorSpace) });
    material.color.setRGB(0.5, 1, 1);
    const c = bakedColorOf(material)!;
    expect([c.r, c.g, c.b]).toEqual([0.25, 0, 0]);
    expect(material.color.r).toBe(0.5); // not modified
    expect(bakedColorOf(material, false)).toBeNull();
  });

  it('ignores maps that only add detail but rejects alpha and emission', () => {
    expect(canBakeMaterial(new MeshStandardMaterial({ aoMap: new Texture() }))).toBe(true);
    expect(canBakeMaterial(new MeshStandardMaterial({ normalMap: new Texture() }))).toBe(true);
    expect(canBakeMaterial(new MeshStandardMaterial({ alphaMap: new Texture() }))).toBe(false);
    expect(canBakeMaterial(new MeshStandardMaterial({ emissiveMap: new Texture() }))).toBe(false);
    expect(canBakeMaterial(new MeshStandardMaterial({ map: new Texture() }))).toBe(false);
  });
});

describe('texture baking in proxies', () => {
  it('writes the averaged texture color into merged vertex colors', () => {
    const baked = new MeshStandardMaterial({ vertexColors: true });
    const material = new MeshStandardMaterial({ map: redBlackTexture(NoColorSpace) });
    const table = new MaterialTable();
    const merged = mergeMeshes([{ geometry: new BoxGeometry(), matrix: null, material }], table, {
      bake: { material: baked, colorOf: (m) => bakedColorOf(m) },
    });
    const color = merged.getAttribute('color');
    expect([color.getX(0), color.getY(0), color.getZ(0)]).toEqual([0.5, 0, 0]);
    expect(merged.groups).toHaveLength(1);
  });

  it('counts textured materials baked by buildHlod and can disable texture baking', async () => {
    const root = new Group();
    const textured = new MeshStandardMaterial({ map: redBlackTexture(SRGBColorSpace) });
    const plain = new MeshStandardMaterial({ color: '#00ff00' });
    const geometry = new SphereGeometry(1, 16, 8);
    for (let i = 0; i < 16; i++) {
      const mesh = new Mesh(geometry, i % 2 ? textured : plain);
      mesh.position.set(i * 3, 0, 0);
      root.add(mesh);
    }
    const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
    const withTextures = await buildHlod(root, { pool, maxMeshesPerLeaf: 4 });
    const without = await buildHlod(root, { pool, maxMeshesPerLeaf: 4, bakeTextures: false });
    pool.dispose();

    expect(withTextures.stats.bakedMaterials).toBe(2);
    expect(withTextures.stats.bakedTexturedMaterials).toBe(1);
    expect(withTextures.stats.drawCallsPerDepth.every((c, d) => c === 2 ** d)).toBe(true);
    expect(without.stats.bakedMaterials).toBe(1);
    expect(without.stats.drawCallsPerDepth.at(-1)).toBe(2 * 2 ** without.stats.depth);
  });
});
