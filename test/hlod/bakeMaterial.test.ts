import {
  BoxGeometry,
  DataTexture,
  FloatType,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  MeshPhongMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  PerspectiveCamera,
  PlaneGeometry,
  RGBAFormat,
  SphereGeometry,
  SRGBColorSpace,
  Texture,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  analyzeTexture,
  averageTextureColor,
  bakedColorOf,
  bakedSurfaceOf,
  canBakeMaterial,
  textureDetailError,
  textureDetailSize,
  uvWorldScale,
} from '../../src/hlod/bakeMaterial.js';
import { buildHlod } from '../../src/hlod/buildHlod.js';
import { distanceFactor } from '../../src/lod/screenSpaceError.js';
import { MaterialTable } from '../../src/hlod/mergeMeshes.js';
import { mergeMeshes } from '../helpers/mergeMeshes.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';
import { proxyOf, errorOf } from '../helpers/hlodProxy.js';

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

  it('rejects transmissive (glass) materials', () => {
    expect(canBakeMaterial(new MeshPhysicalMaterial({ clearcoat: 1 }))).toBe(true);
    expect(canBakeMaterial(new MeshPhysicalMaterial({ transmission: 1 }))).toBe(false);
  });

  it('bakes the Phong / Lambert materials of the OBJ and FBX loaders, not unlit ones', () => {
    const phong = new MeshPhongMaterial({ color: 0x336699 });
    expect(bakedColorOf(phong)?.getHex()).toBe(0x336699);
    expect(canBakeMaterial(new MeshLambertMaterial())).toBe(true);
    expect(canBakeMaterial(new MeshPhongMaterial({ emissive: 0x111111 }))).toBe(false);
    expect(canBakeMaterial(new MeshPhongMaterial({ transparent: true }))).toBe(false);
    expect(canBakeMaterial(new MeshBasicMaterial())).toBe(false);
  });
});

describe('bakedSurfaceOf', () => {
  it('multiplies the factors with the averages of the roughness / metalness maps', () => {
    // glTF style: factors 1, values in the map (G = roughness, B = metalness).
    const map = new DataTexture(new Uint8Array([0, 255, 0, 255, 0, 127, 0, 255]), 2, 1);
    map.colorSpace = NoColorSpace;
    const material = new MeshStandardMaterial({
      roughness: 1,
      metalness: 1,
      roughnessMap: map,
      metalnessMap: map,
    });
    const surface = bakedSurfaceOf(material);
    expect(surface.roughness).toBeCloseTo((1 + 127 / 255) / 2, 5);
    expect(surface.metalness).toBe(0);
    expect(bakedSurfaceOf(new MeshStandardMaterial({ roughness: 0.3, metalness: 0.5 }))).toEqual({
      roughness: 0.3,
      metalness: 0.5,
    });
    // Unreadable maps: rough dielectric.
    const unreadable = new MeshStandardMaterial({
      roughness: 0.5,
      metalness: 1,
      roughnessMap: new Texture(),
      metalnessMap: new Texture(),
    });
    expect(bakedSurfaceOf(unreadable)).toEqual({ roughness: 0.5, metalness: 0 });
  });

  it('turns Phong shininess into roughness and treats Lambert as fully rough', () => {
    expect(bakedSurfaceOf(new MeshLambertMaterial())).toEqual({ roughness: 1, metalness: 0 });
    expect(bakedSurfaceOf(new MeshPhongMaterial({ shininess: 0 })).roughness).toBe(1);
    const shiny = bakedSurfaceOf(new MeshPhongMaterial({ shininess: 198 }));
    expect(shiny.roughness).toBeCloseTo(0.1, 5);
    expect(shiny.metalness).toBe(0);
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

    expect(withTextures.stats.bake.materials).toBe(2);
    expect(withTextures.stats.bake.texturedMaterials).toBe(1);
    expect(withTextures.stats.depths.every((s, d) => s.drawCalls.baked === 2 ** d)).toBe(true);
    expect(without.stats.bake.materials).toBe(1);
    expect(without.stats.depths.at(-1)?.drawCalls.baked).toBe(2 * 2 ** without.stats.depth);
  });
});

/** 8x8 black/white checkerboard of 2x2 blocks (linear 8-bit). */
function checkerTexture(): DataTexture {
  const data = new Uint8Array(8 * 8 * 4);
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const v = (Math.floor(x / 2) + Math.floor(y / 2)) % 2 ? 255 : 0;
      data.set([v, v, v, 255], (y * 8 + x) * 4);
    }
  }
  const texture = new DataTexture(data, 8, 8);
  texture.colorSpace = NoColorSpace;
  return texture;
}

describe('analyzeTexture / textureDetailSize', () => {
  it('measures contrast per mip level down to 1x1', () => {
    const analysis = analyzeTexture(checkerTexture())!;
    expect(analysis.baseSize).toBe(8);
    expect(analysis.contrast).toHaveLength(4); // 8, 4, 2, 1
    expect(analysis.contrast[0]).toBeCloseTo(0.5);
    expect(analysis.contrast[1]).toBeCloseTo(0.5); // 2x2 blocks survive one level
    expect(analysis.contrast[2]).toBeCloseTo(0); // each texel covers a whole 2x2 block pair
    expect(analysis.contrast[3]).toBe(0);
  });

  it('reports the texel size of the first level within tolerance', () => {
    const texture = checkerTexture();
    expect(textureDetailSize(texture, 0.05)).toBe(0.5); // level 2: 4 of 8 texels
    expect(textureDetailSize(texture, 0.6)).toBe(0); // contrast acceptable even at full res
    const uniform = new DataTexture(new Uint8Array(4 * 4 * 4).fill(200), 4, 4);
    expect(textureDetailSize(uniform, 0.01)).toBe(0);
    expect(textureDetailSize(new Texture(), 0.05)).toBeNull();
  });
});

describe('uvWorldScale', () => {
  it('returns world units per UV unit, including the transform', () => {
    const plane = new PlaneGeometry(4, 2);
    expect(uvWorldScale(plane, null)).toBeCloseTo(Math.sqrt(8));
    expect(uvWorldScale(plane, new Matrix4().makeScale(2, 2, 2))).toBeCloseTo(2 * Math.sqrt(8));
    expect(uvWorldScale(plane, null, 'uv1')).toBeNull();
  });
});

describe('textureDetailError', () => {
  it('converts the detail size into world units using UV scale and repeat', () => {
    const plane = new PlaneGeometry(4, 2);
    const map = checkerTexture();
    const material = new MeshStandardMaterial({ map });
    expect(textureDetailError(material, plane, null, 0.05)).toBeCloseTo(0.5 * Math.sqrt(8));
    map.repeat.set(2, 2);
    expect(textureDetailError(material, plane, null, 0.05)).toBeCloseTo(0.25 * Math.sqrt(8));
    // A black tint hides the texture completely.
    expect(
      textureDetailError(new MeshStandardMaterial({ map, color: '#000000' }), plane, null, 0.05),
    ).toBe(0);
    expect(textureDetailError(new MeshStandardMaterial(), plane, null, 0.05)).toBe(0);
  });
});

describe('texture detail in HLOD errors', () => {
  async function buildPlanes(options: Parameters<typeof buildHlod>[1] = {}) {
    const root = new Group();
    // Two textured materials: the baked variant saves a draw call over the textured one.
    const materials = [checkerTexture(), checkerTexture()].map(
      (map) => new MeshStandardMaterial({ map }),
    );
    const geometry = new PlaneGeometry(4, 2, 8, 8);
    for (let i = 0; i < 16; i++) {
      const mesh = new Mesh(geometry, materials[i % 2]);
      mesh.position.set(i * 6, 0, 0);
      root.add(mesh);
    }
    const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
    try {
      return await buildHlod(root, { pool, maxMeshesPerLeaf: 4, ...options });
    } finally {
      pool.dispose();
    }
  }

  it('raises proxy errors to the lost texture detail', async () => {
    const { hlod, stats } = await buildPlanes();
    const expected = 0.5 * Math.sqrt(8);
    for (const node of hlod.nodes) {
      // The textured proxy keeps its (geometric) error; only the baked variant pays for it.
      expect(errorOf(node, 'baked')).toBeCloseTo(expected);
      expect(node.error).toBeLessThan(expected);
    }
    // Flat planes simplify with (almost) no geometric error, so texture detail is what
    // limits every baked proxy.
    expect(stats.bake.textureLimitedNodes).toBe(stats.nodes);
  });

  it('ignores texture detail when disabled or when textures are not baked', async () => {
    const off = await buildPlanes({ textureDetailTolerance: Infinity });
    expect(off.hlod.nodes.every((n) => errorOf(n, 'baked') === n.error)).toBe(true);
    const notBaked = await buildPlanes({ bakeTextures: false });
    expect(notBaked.hlod.nodes.every((n) => errorOf(n, 'baked') === n.error)).toBe(true);
  });
});

describe('Hlod.update with baked and textured proxies', () => {
  it('uses the baked proxy far away, the textured proxy in between, originals up close', async () => {
    const root = new Group();
    const materials = [checkerTexture(), checkerTexture()].map(
      (map) => new MeshStandardMaterial({ map }),
    );
    const geometry = new PlaneGeometry(4, 2, 8, 8);
    for (let i = 0; i < 8; i++) {
      const mesh = new Mesh(geometry, materials[i % 2]);
      mesh.position.set(i * 6, 0, 0);
      root.add(mesh);
    }
    const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
    const { hlod } = await buildHlod(root, { pool, maxMeshesPerLeaf: 8 }); // a single leaf
    pool.dispose();
    const node = hlod.root;
    expect(proxyOf(node, 'baked')).not.toBeNull();
    expect(errorOf(node, 'baked')).toBeGreaterThan(node.error);
    hlod.fadeDuration = 0; // check the selection itself, without cross-fades

    const camera = new PerspectiveCamera(50, 1, 0.01, 1e6);
    const k = distanceFactor({ fov: 50, viewportHeight: 800, pixelError: hlod.pixelError });
    const showAt = (distanceToSphere: number): string => {
      const center = node.sphere.center;
      camera.position.set(center.x, center.y, center.z + node.sphere.radius + distanceToSphere);
      camera.lookAt(center);
      camera.updateMatrixWorld();
      hlod.update(camera, 800);
      if (proxyOf(node, 'baked')!.visible) return 'baked';
      if (proxyOf(node)!.visible) return 'textured';
      return node.originals.every((m) => m.visible) ? 'originals' : 'none';
    };
    expect(showAt(errorOf(node, 'baked') * k * 1.1)).toBe('baked');
    expect(showAt((node.error * k + errorOf(node, 'baked') * k) / 2)).toBe('textured');
    expect(showAt(node.error * k * 0.5)).toBe('originals');
    expect(hlod.selection.depths.every((d) => d.baked === 0)).toBe(true);
  });
});

describe('proxy draw layouts', () => {
  it('merges untextured materials in the textured proxy and everything in the baked one', async () => {
    const root = new Group();
    const textured = [checkerTexture(), checkerTexture()].map(
      (map) => new MeshStandardMaterial({ map }),
    );
    const plain = ['#ff0000', '#00ff00'].map((color) => new MeshStandardMaterial({ color }));
    const materials = [...textured, ...plain];
    const geometry = new PlaneGeometry(4, 2, 4, 4);
    for (let i = 0; i < 8; i++) {
      const mesh = new Mesh(geometry, materials[i % materials.length]);
      mesh.position.set(i * 6, 0, 0);
      root.add(mesh);
    }
    const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
    const { hlod, stats } = await buildHlod(root, { pool, maxMeshesPerLeaf: 8 });
    pool.dispose();

    const proxy = proxyOf(hlod.root);
    const bakedProxy = proxyOf(hlod.root, 'baked');
    const nameOf = (index: number | undefined) => hlod.materials[index ?? 0]!.name || index;
    const bakedIndex = hlod.materials.findIndex((m) => m.name === 'hlod-baked');
    // Textured proxy: one vertex-colored group for the plain materials, then each texture.
    expect(proxy!.geometry.groups.map((g) => g.materialIndex)).toEqual([
      bakedIndex,
      hlod.materials.indexOf(textured[0]!),
      hlod.materials.indexOf(textured[1]!),
    ]);
    // Baked proxy: one group, sharing the index buffer.
    expect(bakedProxy!.geometry.groups.map((g) => nameOf(g.materialIndex))).toEqual(['hlod-baked']);
    expect(bakedProxy!.geometry.getIndex()).toBe(proxy!.geometry.getIndex());
    expect(stats.depths.map((s) => s.drawCalls.baked)).toEqual([1]);
    expect(stats.depths.map((s) => s.drawCalls.textured)).toEqual([3]);
  });
});
