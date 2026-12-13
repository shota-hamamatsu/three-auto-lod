import { BoxGeometry } from 'three';
import { describe, expect, it } from 'vitest';
import { shareGeometry } from '../../src/utils/shareGeometry.js';

describe('shareGeometry', () => {
  it('shares the index and attributes, and copies groups, draw range and bounds', () => {
    const geometry = new BoxGeometry();
    geometry.name = 'box';
    geometry.setDrawRange(6, 24);
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    const shared = shareGeometry(geometry);

    expect(shared).not.toBe(geometry);
    expect(shared.name).toBe('box');
    expect(shared.getIndex()).toBe(geometry.getIndex());
    expect(Object.keys(shared.attributes)).toEqual(Object.keys(geometry.attributes));
    for (const [name, attribute] of Object.entries(geometry.attributes)) {
      expect(shared.getAttribute(name)).toBe(attribute);
    }
    expect(shared.groups).toEqual(geometry.groups);
    expect(shared.groups[0]).not.toBe(geometry.groups[0]);
    expect(shared.drawRange).toEqual({ start: 6, count: 24 });
    expect(shared.boundingBox!.equals(geometry.boundingBox!)).toBe(true);
    expect(shared.boundingBox).not.toBe(geometry.boundingBox);
    expect(shared.boundingSphere!.equals(geometry.boundingSphere!)).toBe(true);
    expect(shared.boundingSphere).not.toBe(geometry.boundingSphere);
  });

  it('uses the given groups, and leaves missing bounds missing', () => {
    const geometry = new BoxGeometry();
    const shared = shareGeometry(geometry, [{ start: 0, count: 36, materialIndex: 2 }]);
    expect(shared.groups).toEqual([{ start: 0, count: 36, materialIndex: 2 }]);
    expect(geometry.groups).toHaveLength(6);
    expect(shared.boundingBox).toBeNull();
    expect(shared.boundingSphere).toBeNull();
  });
});
