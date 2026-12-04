import { BoxGeometry, PlaneGeometry } from 'three';
import { describe, expect, it } from 'vitest';
import { borderPositions } from '../../src/simplify/mergeCore.js';
import { lockMatchingVertices } from '../../src/simplify/prepareCore.js';
import { toRawGeometry } from '../../src/simplify/simplifyGeometry.js';

describe('borderPositions', () => {
  it('finds the outline of an open grid, once per position', () => {
    const { raw } = toRawGeometry(new PlaneGeometry(1, 1, 4, 4));
    // 5 x 5 vertices, 16 of them on the outline.
    expect(borderPositions(raw).length / 3).toBe(16);
  });

  it('finds nothing on a closed mesh, even with split vertices at UV seams', () => {
    // BoxGeometry has separate vertices per face; the position weld closes it.
    const { raw } = toRawGeometry(new BoxGeometry(1, 1, 1, 2, 2, 2));
    expect(borderPositions(raw).length).toBe(0);
  });

  it('works on non-indexed geometry', () => {
    const { raw } = toRawGeometry(new PlaneGeometry(1, 1, 2, 2).toNonIndexed());
    expect(borderPositions(raw).length / 3).toBe(8);
  });
});

describe('lockMatchingVertices', () => {
  it('locks vertices whose position equals a listed one, treating -0 as 0', () => {
    const positions = new Float32Array([0, 0, 0, 1, 2, 3, -0, 1, 0, 1, 2, 3.0001]);
    const locked = new Float32Array([1, 2, 3, 0, 1, -0]);
    expect([...lockMatchingVertices(positions, locked)]).toEqual([0, 1, 1, 0]);
  });
});
