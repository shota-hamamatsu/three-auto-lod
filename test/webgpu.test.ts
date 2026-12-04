import { DataTexture, MeshStandardMaterial } from 'three';
import { describe, expect, it } from 'vitest';
import { createAtlasMaterial } from '../src/hlod/textureAtlas.js';
import { FadeMaterialCache } from '../src/render/crossFade.js';
import { enableWebGPU, enableWebGPUFade, fadeMaskNode } from '../src/webgpu.js';

type Masked = {
  maskNode?: { isNode?: boolean } | null;
  colorNode?: { isNode?: boolean } | null;
};

function atlasMaterial(): MeshStandardMaterial & Masked {
  const texture = new DataTexture(new Uint8Array(64 * 64 * 4), 64, 64);
  return createAtlasMaterial({ texture, tileSize: 32 }, 0.8, 0);
}

describe('enableWebGPUFade', () => {
  it('gives fade clones a TSL mask, keeping an existing one', () => {
    const cache = new FadeMaterialCache();
    const plain = new MeshStandardMaterial();
    const before = cache.get(plain, 0.5, 'in') as Masked;
    expect(before.maskNode ?? null).toBeNull();
    enableWebGPUFade(cache);
    expect(before.maskNode?.isNode).toBe(true);
    expect((cache.instanced(plain) as Masked).maskNode?.isNode).toBe(true);

    const masked = new MeshStandardMaterial() as MeshStandardMaterial & Masked;
    const own = fadeMaskNode({ opacity: 0.5, mode: 'out' });
    masked.maskNode = own;
    const clone = cache.get(masked, 0.5, 'out') as Masked;
    expect(clone.maskNode).not.toBe(own);
    expect(clone.maskNode?.isNode).toBe(true);
    // The source material is not modified.
    expect(plain).not.toHaveProperty('maskNode');
    expect(masked.maskNode).toBe(own);
  });
});

describe('enableWebGPU', () => {
  it('gives atlas materials and their fade clones the TSL atlas shader', () => {
    const cache = new FadeMaterialCache();
    const before = atlasMaterial();
    expect(before.colorNode ?? null).toBeNull();
    enableWebGPU(cache);

    const atlas = atlasMaterial();
    expect(atlas.colorNode?.isNode).toBe(true);
    const clone = cache.get(atlas, 0.5, 'in') as Masked;
    expect(clone.colorNode?.isNode).toBe(true);
    expect(clone.maskNode?.isNode).toBe(true);
    // Other materials keep their color.
    expect(
      (cache.get(new MeshStandardMaterial(), 0.5, 'in') as Masked).colorNode ?? null,
    ).toBeNull();
    // Atlases of different HLODs do not share a shader (it holds the texture).
    expect(atlas.customProgramCacheKey()).not.toBe(atlasMaterial().customProgramCacheKey());
  });
});
