import { BoxGeometry, TorusKnotGeometry, type BufferGeometry } from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { initSimplifier, simplifyArrays } from '../../src/simplify/simplifyCore.js';
import { simplifyOnThisThread } from '../../src/simplify/simplifyGeometry.js';

const prepare = (geometry: BufferGeometry) => simplifyOnThisThread(geometry, []).prepared;

beforeAll(async () => {
  await initSimplifier();
});

describe('simplifyArrays', () => {
  it('returns concatenated indices with per-range counts', () => {
    const prepared = prepare(new BoxGeometry(1, 1, 1, 16, 16, 16));
    const raw = simplifyArrays(prepared, 0.2);
    expect(raw.rangeCounts).toHaveLength(6);
    expect(raw.rangeCounts.reduce((a, b) => a + b, 0)).toBe(raw.indices.length);
    expect(raw.triangleCount * 3).toBe(raw.indices.length);
  });

  it('owns its index buffer (safe to transfer)', () => {
    const prepared = prepare(new TorusKnotGeometry(1, 0.3, 128, 16));
    const raw = simplifyArrays(prepared, 0.5);
    expect(raw.indices.byteOffset).toBe(0);
    expect(raw.indices.buffer.byteLength).toBe(raw.indices.byteLength);
  });
});
