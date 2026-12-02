import { BoxGeometry, BufferAttribute, BufferGeometry, Group, Mesh } from 'three';
import { describe, expect, it } from 'vitest';
import { countGeometryTriangles, countTriangles } from '../../src/utils/countTriangles.js';

describe('countGeometryTriangles', () => {
  it('counts indexed geometry', () => {
    expect(countGeometryTriangles(new BoxGeometry())).toBe(12);
  });

  it('counts non-indexed geometry', () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(9 * 2), 3));
    expect(countGeometryTriangles(geometry)).toBe(2);
  });

  it('returns 0 for empty geometry', () => {
    expect(countGeometryTriangles(new BufferGeometry())).toBe(0);
  });
});

describe('countTriangles', () => {
  it('sums all meshes in a hierarchy', () => {
    const group = new Group();
    const child = new Group();
    group.add(new Mesh(new BoxGeometry()));
    child.add(new Mesh(new BoxGeometry()));
    group.add(child);
    expect(countTriangles(group)).toBe(24);
  });
});
