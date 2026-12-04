import { MeshStandardMaterial } from 'three';
import { describe, expect, it } from 'vitest';
import { FadeMaterialCache } from '../src/render/crossFade.js';
import { enableWebGPUFade, fadeMaskNode } from '../src/webgpu.js';

type Masked = { maskNode?: { isNode?: boolean } | null };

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
