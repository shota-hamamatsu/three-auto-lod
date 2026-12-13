import { Mesh, MeshDepthMaterial, MeshDistanceMaterial } from 'three';
import { describe, expect, it } from 'vitest';
import { copyDrawState, copyShadowMaterials } from '../../src/utils/drawState.js';

function sourceMesh(): Mesh {
  const source = new Mesh();
  source.castShadow = true;
  source.receiveShadow = true;
  source.renderOrder = 4;
  source.frustumCulled = false;
  source.layers.set(3);
  source.customDepthMaterial = new MeshDepthMaterial();
  source.customDistanceMaterial = new MeshDistanceMaterial();
  return source;
}

describe('copyDrawState', () => {
  it('copies shadows, render order, culling, layers and shadow materials, nothing else', () => {
    const source = sourceMesh();
    source.position.set(1, 2, 3);
    source.visible = false;
    const target = new Mesh();
    copyDrawState(source, target);
    expect(target).toMatchObject({
      castShadow: true,
      receiveShadow: true,
      renderOrder: 4,
      frustumCulled: false,
      customDepthMaterial: source.customDepthMaterial,
      customDistanceMaterial: source.customDistanceMaterial,
    });
    expect(target.layers.mask).toBe(source.layers.mask);
    expect(target.layers).not.toBe(source.layers);
    expect(target.position.toArray()).toEqual([0, 0, 0]);
    expect(target.visible).toBe(true);
  });
});

describe('copyShadowMaterials', () => {
  it('adds the custom shadow materials that clone() leaves out', () => {
    const source = sourceMesh();
    const clone = source.clone();
    expect(clone.customDepthMaterial).toBeUndefined();
    copyShadowMaterials(source, clone);
    expect(clone.customDepthMaterial).toBe(source.customDepthMaterial);
    expect(clone.customDistanceMaterial).toBe(source.customDistanceMaterial);
  });
});
