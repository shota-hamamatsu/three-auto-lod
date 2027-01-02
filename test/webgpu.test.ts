import { BufferGeometry, DataTexture, Material, Mesh, MeshStandardMaterial } from 'three';
import { describe, expect, it } from 'vitest';
import { createAtlasMaterial, setAtlasNodeApplier } from '../src/hlod/textureAtlas.js';
import { FadeMaterialCache } from '../src/render/crossFade.js';
import { FADE_PROPERTY, fadeSourceOf } from '../src/render/webgpuFadeSource.js';
import { enableWebGPU, fadeMaskNode } from '../src/webgpu.js';

type Masked = {
  maskNode?: { isNode?: boolean } | null;
  colorNode?: { isNode?: boolean } | null;
};

function atlasMaterial(): MeshStandardMaterial & Masked {
  const texture = new DataTexture(new Uint8Array(64 * 64 * 4), 64, 64);
  return createAtlasMaterial({ texture, tileSize: 32 }, 0.8, 0);
}

describe('enableWebGPU fades', () => {
  it('gives fade clones a TSL mask, keeping an existing one', () => {
    const cache = new FadeMaterialCache();
    const plain = new MeshStandardMaterial();
    const before = cache.clone(plain, { opacity: 0.5, mode: 'in' }) as Masked;
    expect(before.maskNode ?? null).toBeNull();
    enableWebGPU(cache);
    expect(before.maskNode?.isNode).toBe(true);
    expect((cache.clone(plain, 'instanced') as Masked).maskNode?.isNode).toBe(true);

    const masked = new MeshStandardMaterial() as MeshStandardMaterial & Masked;
    const own = fadeMaskNode({ opacity: 0.5, mode: 'out' });
    masked.maskNode = own;
    const clone = cache.clone(masked, { opacity: 0.5, mode: 'out' }) as Masked;
    expect(clone.maskNode).not.toBe(own);
    expect(clone.maskNode?.isNode).toBe(true);
    // The source material is not modified.
    expect(plain).not.toHaveProperty('maskNode');
    expect(masked.maskNode).toBe(own);
  });
});

describe('fade clone cache keys', () => {
  it('differ where the shaders of the materials differ, and are shared otherwise', () => {
    const cache = new FadeMaterialCache();
    enableWebGPU(cache);
    enableWebGPU(cache); // applying it again does not stack
    const key = (m: Material, opacity = 0.5): string =>
      cache.clone(m, { opacity, mode: 'in' }).customProgramCacheKey();
    const plain = new MeshStandardMaterial({ color: 'red', roughness: 0.5 });
    const mapped = new MeshStandardMaterial({ map: new DataTexture(new Uint8Array(4), 1, 1) });
    expect(key(plain)).not.toBe(key(mapped));
    expect(key(plain)).toBe(key(plain, 0.25));
    expect(key(plain)).toBe(key(new MeshStandardMaterial({ color: 'blue', roughness: 0.7 })));
    // Follows the source.
    const before = key(plain);
    plain.map = mapped.map;
    expect(key(plain)).not.toBe(before);
  });
});

describe('fadeSourceOf', () => {
  it('reads the fade from the drawn material, or from the mesh in the shadow pass', () => {
    const cache = new FadeMaterialCache();
    enableWebGPU(cache);
    const clone = cache.clone(new MeshStandardMaterial(), { opacity: 0.5, mode: 'out' });
    const mesh = new Mesh<BufferGeometry, Material | Material[]>(new BufferGeometry(), clone);
    // Main pass: the clone itself is drawn.
    expect(fadeSourceOf({ material: clone, object: mesh })).toBe(clone);
    // Shadow pass: the renderer's shadow material is drawn, the mesh still shows the clone.
    const shadow = new Material();
    expect(fadeSourceOf({ material: shadow, object: mesh })).toBe(clone);
    // Material arrays: any clone (they show the same fade).
    mesh.material = [new MeshStandardMaterial(), clone];
    expect(fadeSourceOf({ material: shadow, object: mesh })).toBe(clone);
    // Nothing to read: fully shown instead of failing.
    const none = fadeSourceOf({ material: shadow, object: new Mesh() });
    expect((none as Record<string, { x: number }>)[FADE_PROPERTY]!.x).toBe(1);
  });
});

describe('enableWebGPU atlases', () => {
  it('gives atlas materials and their fade clones the TSL atlas shader', () => {
    const cache = new FadeMaterialCache();
    setAtlasNodeApplier(null); // set by the tests above
    const before = atlasMaterial();
    expect(before.colorNode ?? null).toBeNull();
    enableWebGPU(cache);

    const atlas = atlasMaterial();
    expect(atlas.colorNode?.isNode).toBe(true);
    const clone = cache.clone(atlas, { opacity: 0.5, mode: 'in' }) as Masked;
    expect(clone.colorNode?.isNode).toBe(true);
    expect(clone.maskNode?.isNode).toBe(true);
    // Other materials keep their color.
    expect(
      (cache.clone(new MeshStandardMaterial(), { opacity: 0.5, mode: 'in' }) as Masked).colorNode ??
        null,
    ).toBeNull();
    // Atlases of different HLODs do not share a shader (it holds the texture).
    expect(atlas.customProgramCacheKey()).not.toBe(atlasMaterial().customProgramCacheKey());
  });
});
