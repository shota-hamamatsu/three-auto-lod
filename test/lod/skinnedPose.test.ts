import { DetachedBindMode, PerspectiveCamera, Vector3 } from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildLod } from '../../src/lod/buildLod.js';
import { updateLodThresholds } from '../../src/lod/screenSpaceError.js';
import { skinnedWorldPosition, skinnedWorldScale } from '../../src/lod/skinnedPose.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { skinnedArm } from '../helpers/deformedMesh.js';

beforeAll(async () => {
  await initSimplifier();
});

describe('skinnedWorldPosition', () => {
  it('follows the bones', () => {
    const { root, mesh, lower } = skinnedArm();
    const at = new Vector3();
    expect(skinnedWorldPosition(mesh, at)).toBe(true);
    const before = at.clone();
    expect(before.x).toBeCloseTo(0);
    lower.position.set(100, 0, 0);
    root.updateMatrixWorld(true);
    skinnedWorldPosition(mesh, at);
    expect(at.distanceTo(before.add(new Vector3(100, 0, 0)))).toBeLessThan(1e-4);
  });

  it('ignores the own matrix of an attached mesh and applies that of a detached one', () => {
    const { root, mesh } = skinnedArm();
    const still = new Vector3();
    skinnedWorldPosition(mesh, still);
    mesh.position.x = 50;
    root.updateMatrixWorld(true);
    const at = new Vector3();
    skinnedWorldPosition(mesh, at);
    expect(at.distanceTo(still)).toBeLessThan(1e-4);

    mesh.bindMode = DetachedBindMode;
    root.updateMatrixWorld(true);
    skinnedWorldPosition(mesh, at);
    expect(at.x - still.x).toBeCloseTo(50);
  });

  it('returns false without skinning attributes', () => {
    const { mesh } = skinnedArm();
    mesh.geometry.deleteAttribute('skinWeight');
    expect(skinnedWorldPosition(mesh, new Vector3())).toBe(false);
  });
});

describe('skinnedWorldScale', () => {
  it('is that of the bones', () => {
    const { root, mesh, lower } = skinnedArm();
    lower.scale.setScalar(0.01);
    root.updateMatrixWorld(true);
    expect(skinnedWorldScale(mesh)).toBeCloseTo(0.01);
  });
});

describe('AutoLod of a skinned mesh', () => {
  it('selects by the distance and scale of the pose', () => {
    const { root } = skinnedArm();
    const { root: out, lods } = buildLod(root, { ratios: [0.1] });
    const lod = lods[0]!;
    lod.fadeDuration = 0;
    const lower = out.getObjectByName('lower')!;
    const camera = new PerspectiveCamera(50, 1, 0.1, 1e6);
    updateLodThresholds(out, camera, 1000);
    const unscaled = lod.levels[1]!.distance;
    camera.position.z = 5;
    camera.updateMatrixWorld();

    lod.update(camera);
    expect(lod.getCurrentLevel()).toBe(0);
    // The character walks away; its mesh node stays at the origin.
    lower.position.z = -unscaled * 2;
    out.updateMatrixWorld(true);
    lod.update(camera);
    expect(lod.getCurrentLevel()).toBe(1);

    lower.scale.setScalar(10);
    updateLodThresholds(out, camera, 1000);
    expect(lod.levels[1]!.distance / unscaled).toBeCloseTo(10);
    lod.update(camera);
    expect(lod.getCurrentLevel()).toBe(0);
  });
});
