import {
  AnimationClip,
  AnimationMixer,
  Box3,
  Group,
  InstancedMesh,
  Mesh,
  NumberKeyframeTrack,
  SkinnedMesh,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import type { BufferGeometry } from 'three';
import { clone as cloneHierarchy } from 'three/addons/utils/SkeletonUtils.js';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AutoLod } from '../../src/lod/AutoLod.js';
import { isAutoLod } from '../../src/lod/AutoLod.js';
import { buildLod, buildLodAsync } from '../../src/lod/buildLod.js';
import { exportLod, importLod } from '../../src/lod/lodData.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { morphedSphere, skinnedArm } from '../helpers/deformedMesh.js';
import { FakeWorker } from '../helpers/FakeWorker.js';

beforeAll(async () => {
  await initSimplifier();
});

const ratios = [0.5, 0.1];
const meshesOf = (lod: AutoLod): SkinnedMesh[] => lod.levels.map((l) => l.object as SkinnedMesh);

describe('levels of a skinned mesh', () => {
  it('are skinned meshes bound to the skeleton of the original', () => {
    const { root } = skinnedArm();
    const { root: out, lods, stats } = buildLod(root, { ratios });
    expect(stats.skipped.skinned).toBe(0);
    const [original, ...levels] = meshesOf(lods[0]!);
    expect(levels).toHaveLength(2);
    for (const level of levels) {
      expect(level).toBeInstanceOf(SkinnedMesh);
      expect(level.skeleton).toBe(original!.skeleton);
      expect(level.geometry.getAttribute('skinWeight')).toBe(
        original!.geometry.getAttribute('skinWeight'),
      );
    }
    expect(lods[0]!.skeleton).toBe(original!.skeleton);

    out.getObjectByName('upper')!.rotation.z = 1;
    out.updateMatrixWorld(true);
    const v = levels[1]!.geometry.getIndex()!.array[0]!;
    const expected = original!.getVertexPosition(v, new Vector3());
    expect(levels[1]!.getVertexPosition(v, new Vector3()).distanceTo(expected)).toBeLessThan(1e-6);
  });

  it('share their bounds', () => {
    const [original, ...levels] = meshesOf(buildLod(skinnedArm().root, { ratios }).lods[0]!);
    levels[0]!.computeBoundingSphere();
    expect(original!.boundingSphere).not.toBeNull();
    expect(levels[1]!.boundingSphere).toBe(original!.boundingSphere);
  });

  it('follow the cloned bones after SkeletonUtils.clone, wherever the bones are', () => {
    for (const bonesInMesh of [false, true]) {
      const { root } = skinnedArm({ bonesInMesh });
      const built = buildLod(root, { ratios });
      const clone = cloneHierarchy(built.root);
      const upper = clone.getObjectByName('upper')!;
      expect(upper).not.toBe(built.root.getObjectByName('upper'));
      clone.traverse((o) => {
        if (o instanceof SkinnedMesh) expect(o.skeleton.bones[1]).toBe(upper);
      });
    }
  });

  it('are left out with convertDeformed: false', () => {
    const { lods, stats } = buildLod(skinnedArm().root, { ratios, convertDeformed: false });
    expect(lods).toHaveLength(0);
    expect(stats.skipped.skinned).toBe(1);
  });
});

describe('levels of a morphed mesh', () => {
  const morphed = (): { root: Group; mesh: Mesh } => {
    const mesh = new Mesh(morphedSphere());
    mesh.name = 'face';
    return { root: new Group().add(mesh), mesh };
  };

  it.each(['face.morphTargetInfluences', 'face.morphTargetInfluences[0]'])(
    'are animated by a %s track',
    (name) => {
      const { root } = morphed();
      const { root: out, lods } = buildLod(root, { ratios });
      const mixer = new AnimationMixer(out);
      const track = new NumberKeyframeTrack(name, [0, 1], [0, 1]);
      mixer.clipAction(new AnimationClip('smile', 1, [track])).play();
      mixer.update(0.5);
      expect(meshesOf(lods[0]!).map((m) => m.morphTargetInfluences)).toEqual([[0.5], [0.5], [0.5]]);
    },
  );

  it('keep sharing the influences when they are replaced or the LoD is cloned', () => {
    const { root } = morphed();
    const { root: out, lods } = buildLod(root, { ratios });
    lods[0]!.morphTargetInfluences = [0.25];
    const clone = out.clone();
    const lod = clone.children[0]!;
    if (!isAutoLod(lod)) throw new Error('not an AutoLod');
    lod.morphTargetInfluences![0] = 0.75;
    expect(meshesOf(lod).map((m) => m.morphTargetInfluences![0])).toEqual([0.75, 0.75, 0.75]);
    expect(meshesOf(lods[0]!).map((m) => m.morphTargetInfluences![0])).toEqual([0.25, 0.25, 0.25]);
  });

  it('do not change the bounds of the object', () => {
    const { root } = morphed();
    const expected = new Box3().setFromObject(root);
    expect(new Box3().setFromObject(buildLod(root, { ratios }).root)).toEqual(expected);
  });

  it('are not made for instanced meshes', () => {
    const root = new Group().add(new InstancedMesh(morphedSphere(), undefined, 2));
    expect(buildLod(root, { ratios }).stats.skipped.morph).toBe(1);
  });
});

describe('animations of the mesh itself', () => {
  it('move the LoD, and bone tracks bind with the LoD as the root', () => {
    const { root } = skinnedArm();
    const { root: out, lods } = buildLod(root, { ratios });
    const mixer = new AnimationMixer(lods[0]!);
    const track = new VectorKeyframeTrack('upper.position', [0, 1], [0, 0, 0, 2, 0, 0]);
    mixer.clipAction(new AnimationClip('move', 1, [track])).play();
    mixer.update(0.5);
    expect(out.getObjectByName('upper')!.position.x).toBeCloseTo(1);
  });
});

describe('deformed meshes in the worker and in saved data', () => {
  /** Indexed and non-indexed, skinned with morph targets. */
  const scene = (): Group => {
    const root = new Group();
    root.add(skinnedArm({ morphed: true }).root);
    const { root: other, mesh } = skinnedArm({ morphed: true });
    mesh.geometry = mesh.geometry.toNonIndexed();
    return root.add(other, new Mesh(morphedSphere()));
  };
  const dump = (geometry: BufferGeometry): unknown => ({
    index: [...(geometry.getIndex()?.array ?? [])],
    attributes: Object.entries(geometry.attributes).map(([name, a]) => [name, [...a.array]]),
    morphs: geometry.morphAttributes.position?.map((a) => [...a.array]),
    relative: geometry.morphTargetsRelative,
  });
  const dumpAll = (lods: AutoLod[]): unknown[] =>
    lods.flatMap((lod) => meshesOf(lod).map((m) => dump(m.geometry)));

  it('give the same levels', async () => {
    const root = scene();
    const built = buildLod(root, { ratios });
    expect(built.lods).toHaveLength(3);
    const pool = new SimplifyWorkerPool({ size: 2, createWorker: () => new FakeWorker() });
    const inWorker = await buildLodAsync(root, { ratios, pool });
    pool.dispose();
    expect(dumpAll(inWorker.lods)).toEqual(dumpAll(built.lods));

    const data = await exportLod(built);
    const imported = await importLod(root, data);
    expect(dumpAll(imported.lods)).toEqual(dumpAll(built.lods));
    expect(new Uint8Array(await exportLod(imported))).toEqual(new Uint8Array(data));
  });

  it('remember which meshes were left out', async () => {
    const root = scene();
    const instanced = new InstancedMesh(morphedSphere(), undefined, 2);
    instanced.geometry.morphAttributes = {};
    root.add(instanced);
    const options = { ratios, convertDeformed: false, convertInstances: false };
    const imported = await importLod(root, await exportLod(buildLod(root, options)));
    expect(imported.stats.skipped).toMatchObject({ skinned: 2, morph: 1, instanced: 1 });
  });
});
