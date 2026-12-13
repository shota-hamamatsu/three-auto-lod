import {
  BoxGeometry,
  Euler,
  Matrix4,
  PerspectiveCamera,
  PlaneGeometry,
  Quaternion,
  Vector3,
} from 'three';
import { describe, expect, it } from 'vitest';
import { borderPositions, mergeArrays, transformPoint } from '../../src/simplify/mergeCore.js';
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

describe('transformPoint', () => {
  const camera = new PerspectiveCamera(60, 1.5, 0.1, 100);
  const matrices = [
    new Matrix4().compose(
      new Vector3(1.1, -2.3, 0.7),
      new Quaternion().setFromEuler(new Euler(0.3, 1.2, -0.4)),
      new Vector3(1.7, 0.3, -2.1),
    ),
    camera.projectionMatrix,
  ];

  it('matches Vector3.applyMatrix4, including the perspective divide', () => {
    const out = new Float32Array(3);
    for (const matrix of matrices) {
      for (const [x, y, z] of [
        [0.3, -1.25, 4.5],
        [-7, 0.01, -3.3],
      ] as const) {
        transformPoint(matrix.elements, x, y, z, out, 0);
        const expected = new Vector3(x, y, z).applyMatrix4(matrix);
        expect(Array.from(out)).toEqual(Array.from(new Float32Array(expected.toArray())));
      }
    }
  });

  it('gives the merged positions bit for bit (border locks rely on it)', () => {
    const { raw } = toRawGeometry(new PlaneGeometry(1, 1, 2, 2));
    const matrix = new Matrix4()
      .makeRotationY(0.7)
      .scale(new Vector3(1.3, 0.9, 2.1))
      .setPosition(3.3, -1.7, 0.1).elements;
    const merged = mergeArrays(
      [raw],
      [
        {
          geometry: 0,
          matrix,
          ranges: [
            { start: 0, count: 24, materialIndex: 0, rank: 0, color: null, vertexColors: false },
          ],
          colorsBaked: false,
        },
      ],
      { bake: false },
    );
    const source = raw.attributes.position!.array;
    const expected = new Float32Array(source.length);
    for (let i = 0; i < source.length; i += 3) {
      transformPoint(
        matrix,
        source[i] as number,
        source[i + 1] as number,
        source[i + 2] as number,
        expected,
        i,
      );
    }
    expect(merged.attributes.position!.array).toEqual(expected);
  });
});

describe('lockMatchingVertices', () => {
  it('locks vertices whose position equals a listed one, treating -0 as 0', () => {
    const positions = new Float32Array([0, 0, 0, 1, 2, 3, -0, 1, 0, 1, 2, 3.0001]);
    const locked = new Float32Array([1, 2, 3, 0, 1, -0]);
    expect([...lockMatchingVertices(positions, locked)]).toEqual([0, 1, 1, 0]);
  });
});
