import { PlaneGeometry } from 'three';
import type { BufferGeometry } from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { deformedError } from '../../src/simplify/deformedError.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { simplifyGeometry } from '../../src/simplify/simplifyGeometry.js';
import { addBulge, skinnedArm } from '../helpers/deformedMesh.js';

beforeAll(async () => {
  await initSimplifier();
});

const indexOf = (geometry: BufferGeometry): Uint32Array =>
  Uint32Array.from(geometry.getIndex()!.array);

describe('deformedError', () => {
  // A 2x2 grid of quads in the xy plane, and the same square as two triangles.
  const geometry = new PlaneGeometry(2, 2, 2, 2);
  const positions = geometry.getAttribute('position').array as Float32Array;
  const square = Uint32Array.from([0, 6, 2, 6, 8, 2]);
  const lift = (z: number): Float32Array => {
    const pose = new Float32Array(positions.length);
    pose[4 * 3 + 2] = z; // the center vertex
    return pose;
  };

  it('is 0 for the same surface, and for poses the simplified mesh follows', () => {
    const shift = new Float32Array(positions.length).map((_, i) => (i % 3 === 2 ? 5 : 0));
    expect(deformedError(indexOf(geometry), square, positions, [])).toBeCloseTo(0);
    expect(deformedError(indexOf(geometry), square, positions, [shift])).toBeCloseTo(0);
  });

  it('is the distance in the worst pose', () => {
    const poses = [lift(0.1), lift(0.5), lift(0.2)];
    expect(deformedError(indexOf(geometry), square, positions, poses)).toBeCloseTo(0.5);
  });

  it('matches a vertex with the part that moves like it, not only with the closest', () => {
    // Two sheets 0.01 apart; only the upper one moves. The surface is unchanged.
    const sheets = new Float32Array([
      0, 0, 0, 1, 0, 0, 0, 1, 0, 0.1, 0.1, 0.01, 1.1, 0.1, 0.01, 0.1, 1.1, 0.01,
    ]);
    const pose = new Float32Array(sheets.length).map((_, i) => (i >= 9 && i % 3 === 2 ? 1 : 0));
    const index = Uint32Array.from([0, 1, 2, 3, 4, 5]);
    expect(deformedError(index, index, sheets, [pose])).toBeCloseTo(0);
  });
});

describe('errors of the levels of deformed geometry', () => {
  it('count the bending of a surface that is flat or straight when unposed', () => {
    const flag = new PlaneGeometry(2, 1, 64, 32);
    const { mesh } = skinnedArm();
    const straight = simplifyGeometry(mesh.geometry, [0.02], { deformationWeight: 0 })[0]!;
    const bending = simplifyGeometry(mesh.geometry, [0.02])[0]!;
    expect(simplifyGeometry(flag, [0.02])[0]!.error).toBeLessThan(1e-4);
    addBulge(flag);
    expect(simplifyGeometry(flag, [0.02])[0]!.error).toBeGreaterThan(2e-3);
    expect(bending.error).toBeGreaterThan(straight.error + 2e-3);
  });

  it('keep rows of vertices where a flat surface is morphed', () => {
    const flag = new PlaneGeometry(2, 1, 64, 32);
    addBulge(flag);
    const x = flag.getAttribute('position');
    const columns = (deformationWeight: number): number => {
      const [level] = simplifyGeometry(flag, [0.02], { deformationWeight });
      const p = level!.geometry.getAttribute('position');
      return new Set(Array.from({ length: p.count }, (_, v) => p.getX(v)).filter((v) => v > 0))
        .size;
    };
    expect(x.count).toBe(65 * 33);
    expect(columns(0.5)).toBeGreaterThan(columns(0));
  });
});
