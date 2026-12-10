import { describe, expect, it } from 'vitest';
import { fitIndices, indexArray } from '../../src/utils/indexArray.js';

describe('indexArray', () => {
  it('is 16 bit while every vertex index fits', () => {
    expect(indexArray(3, 65535)).toBeInstanceOf(Uint16Array);
    expect(indexArray(3, 65536)).toBeInstanceOf(Uint32Array);
    expect(indexArray(3, 10)).toHaveLength(3);
  });
});

describe('fitIndices', () => {
  it('converts 32 bit indices to 16 bit only when they fit', () => {
    const indices = new Uint32Array([0, 1, 2]);
    const fitted = fitIndices(indices, 3);
    expect(fitted).toBeInstanceOf(Uint16Array);
    expect([...fitted]).toEqual([0, 1, 2]);
    expect(fitIndices(indices, 70000)).toBe(indices);
    const small = new Uint16Array([0, 1, 2]);
    expect(fitIndices(small, 3)).toBe(small);
  });
});
