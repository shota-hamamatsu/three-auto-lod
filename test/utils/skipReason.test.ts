import {
  BatchedMesh,
  BoxGeometry,
  Float32BufferAttribute,
  InstancedMesh,
  Mesh,
  SkinnedMesh,
} from 'three';
import { describe, expect, it } from 'vitest';
import { meshSkipReason } from '../../src/utils/skipReason.js';

describe('meshSkipReason', () => {
  it('accepts plain meshes', () => {
    expect(meshSkipReason(new Mesh(new BoxGeometry()))).toBeNull();
  });

  it('rejects skinned, batched and morphed meshes', () => {
    expect(meshSkipReason(new SkinnedMesh(new BoxGeometry()))).toBe('skinned');
    expect(meshSkipReason(new BatchedMesh(1, 24, 36) as unknown as Mesh)).toBe('batched');
    const morphed = new BoxGeometry();
    morphed.morphAttributes.position = [
      new Float32BufferAttribute(morphed.getAttribute('position').array, 3),
    ];
    expect(meshSkipReason(new Mesh(morphed))).toBe('morph');
  });

  it('rejects instanced meshes unless allowed', () => {
    const instanced = new InstancedMesh(new BoxGeometry(), undefined, 2);
    expect(meshSkipReason(instanced)).toBe('instanced');
    expect(meshSkipReason(instanced, { instanced: true })).toBeNull();
  });
});
