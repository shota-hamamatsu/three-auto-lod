import { Vector3 } from 'three';
import type { BufferGeometry } from 'three';
import { describe, expect, it } from 'vitest';
import { MORPH_POSES, probePoses, SKIN_POSES } from '../../src/simplify/deformationCore.js';
import { morphKey } from '../../src/simplify/morphKey.js';
import { decode, prepareArrays, type RawAttribute } from '../../src/simplify/prepareCore.js';
import { toRawGeometry } from '../../src/simplify/simplifyGeometry.js';
import { skinnedArm } from '../helpers/deformedMesh.js';

const raw = (values: number[]): RawAttribute => ({
  array: new Float32Array(values),
  itemSize: 3,
  normalized: false,
  stride: 3,
  offset: 0,
  count: values.length / 3,
  float16: false,
});

const posesOf = (
  geometry: BufferGeometry,
): { positions: Float32Array; poses: readonly Float32Array[] } =>
  prepareArrays(toRawGeometry(geometry).raw);

describe('probePoses of a skinned mesh', () => {
  it('bends the joint: each side moves rigidly, with the joint itself in place', () => {
    const { positions, poses } = posesOf(skinnedArm().mesh.geometry);
    expect(poses).toHaveLength(SKIN_POSES);
    const at = (data: Float32Array, v: number): Vector3 => new Vector3().fromArray(data, v * 3);
    const count = positions.length / 3;
    const top = Array.from({ length: count }, (_, v) => v).filter((v) => at(positions, v).y > 2.6);
    for (const pose of poses) {
      const posed = (v: number): Vector3 => at(positions, v).add(at(pose, v));
      // One of the sides is the root and stays; the other keeps its lengths but moves.
      const [a, b] = [top[0]!, top[top.length - 1]!];
      expect(posed(a).distanceTo(posed(b))).toBeCloseTo(
        at(positions, a).distanceTo(at(positions, b)),
        4,
      );
      const joint = new Vector3(0, 2, 0);
      for (const v of top.slice(0, 5)) {
        expect(posed(v).distanceTo(joint)).toBeCloseTo(at(positions, v).distanceTo(joint), 4);
      }
      expect(Math.max(...pose.map(Math.abs))).toBeGreaterThan(0.3);
    }
  });

  it('does not depend on the scale of the weights', () => {
    const { geometry } = skinnedArm().mesh;
    const expected = posesOf(geometry).poses;
    const weights = geometry.getAttribute('skinWeight');
    for (let i = 0; i < weights.array.length; i++) weights.array[i]! *= 2;
    expect(posesOf(geometry).poses).toEqual(expected);
  });

  it('is null for a mesh that does not deform', () => {
    expect(probePoses({}, new Float32Array(9), false, decode)).toBeNull();
  });
});

describe('probePoses of morph targets', () => {
  // Two vertices; every target moves the second one by 1 in x.
  const positions = new Float32Array([0, 0, 0, 2, 0, 0]);
  const targets = (count: number, x: number): Record<string, RawAttribute> =>
    Object.fromEntries(
      Array.from({ length: count }, (_, t) => [morphKey('position', t), raw([0, 0, 0, x, 0, 0])]),
    );

  it('are the displacements, of relative and absolute targets', () => {
    for (const relative of [true, false]) {
      const { poses } = probePoses(targets(2, relative ? 1 : 3), positions, relative, decode)!;
      expect(poses.map((pose) => [...pose])).toEqual([
        [0, 0, 0, 1, 0, 0],
        [0, 0, 0, 1, 0, 0],
      ]);
    }
  });

  it('share poses, and even fewer streams for the simplifier, when there are many', () => {
    const { poses, streams } = probePoses(targets(52, 1), positions, true, decode)!;
    expect(poses).toHaveLength(MORPH_POSES);
    expect(poses[0]![3]).toBe(4);
    expect(streams).toHaveLength(4);
    expect(Math.hypot(...streams.map((stream) => stream[3]!))).toBeGreaterThan(1);
    expect(streams.every((stream) => stream[0] === 0)).toBe(true);
  });
});
