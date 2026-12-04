import { Group, Mesh, MeshDepthMaterial, Scene } from 'three';
import { describe, expect, it } from 'vitest';
import { inShadowPass } from '../../src/lod/shadowPass.js';
import { shadowPassMaterial } from '../helpers/shadowPassMaterial.js';

describe('inShadowPass', () => {
  it('detects the shadow-pass override material of the root scene (r170+ and r174+ flags)', () => {
    const scene = new Scene();
    const object = new Mesh();
    scene.add(new Group().add(object));
    expect(inShadowPass(object)).toBe(false);
    scene.overrideMaterial = shadowPassMaterial();
    expect(inShadowPass(object)).toBe(true);
    scene.overrideMaterial = shadowPassMaterial('isShadowNodeMaterial');
    expect(inShadowPass(object)).toBe(true);
    // Other override materials (e.g. a depth pass from the same camera) are not shadow passes.
    scene.overrideMaterial = new MeshDepthMaterial();
    expect(inShadowPass(object)).toBe(false);
  });

  it('is false outside a scene', () => {
    expect(inShadowPass(new Group().add(new Mesh()))).toBe(false);
  });
});
