import { BufferGeometry } from 'three';
import { describe, expect, it } from 'vitest';
import { readGroups, writeGroups } from '../../src/io/groups.js';

describe('writeGroups / readGroups', () => {
  it('round-trips the draw groups (a missing material index is 0)', () => {
    const geometry = new BufferGeometry();
    geometry.addGroup(0, 6, 1);
    geometry.groups.push({ start: 6, count: 3 });
    const saved = writeGroups(geometry);
    expect(saved).toEqual([
      [0, 6, 1],
      [6, 3, 0],
    ]);
    expect(readGroups(saved)).toEqual([
      { start: 0, count: 6, materialIndex: 1 },
      { start: 6, count: 3, materialIndex: 0 },
    ]);
  });
});
