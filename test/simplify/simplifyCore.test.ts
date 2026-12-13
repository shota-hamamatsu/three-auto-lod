import { BoxGeometry, PlaneGeometry, TorusKnotGeometry, type BufferGeometry } from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import type { PrepareOptions } from '../../src/simplify/prepareCore.js';
import { initSimplifier, simplifyArrays, simplifyLevels } from '../../src/simplify/simplifyCore.js';
import { simplifyOnThisThread } from '../../src/simplify/simplifyGeometry.js';

const prepare = (geometry: BufferGeometry, options: PrepareOptions = {}) =>
  simplifyOnThisThread(geometry, [], options).prepared;

/** Vertex indices of a `segments` x `segments` PlaneGeometry on its outline. */
function planeBorder(segments: number): number[] {
  const border: number[] = [];
  for (let y = 0; y <= segments; y++) {
    for (let x = 0; x <= segments; x++) {
      if (x === 0 || y === 0 || x === segments || y === segments) {
        border.push(y * (segments + 1) + x);
      }
    }
  }
  return border;
}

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

  it('clamps the ratio to [0, 1]', () => {
    const prepared = prepare(new TorusKnotGeometry(1, 0.3, 64, 8));
    expect(simplifyArrays(prepared, 2).triangleCount).toBe(prepared.triangleCount);
    expect(simplifyArrays(prepared, -1).indices).toEqual(simplifyArrays(prepared, 0).indices);
  });

  it('keeps locked vertices without attributes (the plain simplifier ignores locks)', () => {
    const segments = 8;
    // normalWeight 0: no attribute stream, which would select the plain simplifier.
    const prepared = prepare(new PlaneGeometry(1, 1, segments, segments), { normalWeight: 0 });
    expect(prepared.attributeStride).toBe(0);
    const vertexLock = new Uint8Array(prepared.vertexCount);
    const border = planeBorder(segments);
    for (const v of border) vertexLock[v] = 1;

    // Without prune: with an unbounded error it removes the whole plane.
    const options = { prune: false };
    const unlocked = new Set(simplifyArrays(prepared, 0, options).indices);
    expect(border.some((v) => !unlocked.has(v))).toBe(true);
    const locked = new Set(simplifyArrays({ ...prepared, vertexLock }, 0, options).indices);
    expect(border.filter((v) => !locked.has(v))).toEqual([]);
  });

  it('keeps the open border with lockBorder', () => {
    const segments = 8;
    const prepared = prepare(new PlaneGeometry(1, 1, segments, segments));
    const border = planeBorder(segments);
    const free = new Set(simplifyArrays(prepared, 0, { prune: false }).indices);
    expect(border.some((v) => !free.has(v))).toBe(true);
    const kept = new Set(simplifyArrays(prepared, 0, { prune: false, lockBorder: true }).indices);
    expect(border.filter((v) => !kept.has(v))).toEqual([]);
  });

  it('simplifies each range on its own and reports the largest error', () => {
    const prepared = prepare(new BoxGeometry(1, 1, 1, 16, 16, 16));
    expect(prepared.ranges.length).toBeGreaterThan(1);
    const options = { prune: false };
    const all = simplifyArrays(prepared, 0.1, options);
    let offset = 0;
    let maxError = 0;
    prepared.ranges.forEach((range, i) => {
      // The range twice: more than one range turns on the Sparse flag, as above.
      const twice = simplifyArrays({ ...prepared, ranges: [range, range] }, 0.1, options);
      const count = all.rangeCounts[i] as number;
      expect(twice.rangeCounts).toEqual([count, count]);
      expect(twice.indices.subarray(0, count)).toEqual(
        all.indices.subarray(offset, offset + count),
      );
      offset += count;
      maxError = Math.max(maxError, twice.error);
    });
    expect(offset).toBe(all.indices.length);
    expect(all.error).toBe(maxError);
  });
});

describe('simplifyLevels', () => {
  it('simplifies once per ratio, with 16-bit indices when every vertex fits', () => {
    const prepared = prepare(new TorusKnotGeometry(1, 0.3, 64, 8));
    const levels = simplifyLevels(prepared, prepared.vertexCount, [0.5, 0.25]);
    expect(levels).toHaveLength(2);
    expect(levels[0]!.triangleCount).toBeGreaterThan(levels[1]!.triangleCount);
    for (const level of levels) expect(level.indices).toBeInstanceOf(Uint16Array);
    expect(levels[0]!.indices).toEqual(Uint16Array.from(simplifyArrays(prepared, 0.5).indices));

    const [large] = simplifyLevels(prepared, 70000, [0.5]);
    expect(large!.indices).toBeInstanceOf(Uint32Array);
  });
});
