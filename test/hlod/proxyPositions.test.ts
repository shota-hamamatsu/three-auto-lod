import { BufferAttribute, BufferGeometry, Mesh, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import {
  adoptPackedPositions,
  packPositions,
  setPositionPacking,
  unpackedPositions,
} from '../../src/hlod/proxyPositions.js';

/** A geometry with points from 0 to `extent` on x. */
function line(extent: number): BufferGeometry {
  const array = new Float32Array([0, 1, 2, extent / 3, 1.5, 2, extent, 1, 2.25]);
  return new BufferGeometry().setAttribute('position', new BufferAttribute(array, 3));
}

describe('packPositions', () => {
  it('maps the 16-bit positions back with the mesh matrix', () => {
    const geometry = line(100);
    const source = Float32Array.from(geometry.getAttribute('position').array);
    const mesh = new Mesh(geometry);
    expect(packPositions(geometry, 2 ** -6, [mesh])).toBe(2 ** -6);
    const position = geometry.getAttribute('position');
    expect(position.array).toBeInstanceOf(Int16Array);
    expect(position.normalized).toBe(true);
    const p = new Vector3();
    for (let i = 0; i < 3; i++) {
      p.fromBufferAttribute(position, i).applyMatrix4(mesh.matrix);
      expect(p.distanceTo(new Vector3().fromArray(source, i * 3))).toBeLessThanOrEqual(2 ** -7);
    }
    expect(Array.from(unpackedPositions(geometry)!.array)).toEqual(
      Array.from(source, (v) => Math.round(v / 2 ** -6) * 2 ** -6),
    );
  });

  it('keeps or restores Float32 positions when packing is off', () => {
    const grid = { step: 0.5, center: [10, 20, 30] };
    const read = new BufferGeometry().setAttribute(
      'position',
      new BufferAttribute(new Int16Array([1, 2, 3, -1, -2, -3]), 3, true),
    );
    const mesh = new Mesh(read);
    const built = line(100);
    setPositionPacking(false);
    try {
      expect(packPositions(built, 2 ** -6, [])).toBeNull();
      adoptPackedPositions(read, grid, [mesh]);
    } finally {
      setPositionPacking(true);
    }
    expect(built.getAttribute('position').array).toBeInstanceOf(Float32Array);
    expect(Array.from(read.getAttribute('position').array)).toEqual([5.5, 11, 16.5, 4.5, 9, 13.5]);
    expect(mesh.matrix.equals(new Mesh().matrix)).toBe(true);
    expect(unpackedPositions(read)).toBeNull();
  });

  it('coarsens the grid up to maxStep so that the positions fit 16 bits', () => {
    // 65,534 steps of 2^-10 are 64: 100 needs 2^-9.
    const geometry = line(100);
    expect(packPositions(geometry, 2 ** -10, [], 2 ** -8)).toBe(2 ** -9);
    expect(unpackedPositions(geometry)!.step).toBe(2 ** -9);

    const kept = line(100);
    expect(packPositions(kept, 2 ** -12, [], 2 ** -10)).toBeNull();
    expect(kept.getAttribute('position').array).toBeInstanceOf(Float32Array);
    expect(unpackedPositions(kept)).toBeNull();
  });
});
