import {
  BoxGeometry,
  Group,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  SphereGeometry,
  TorusKnotGeometry,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { AutoLod, isAutoLod } from '../../src/lod/AutoLod.js';
import { buildLod } from '../../src/lod/buildLod.js';
import { initSimplifier } from '../../src/simplify/simplifyGeometry.js';

beforeAll(async () => {
  await initSimplifier();
});

function createScene(): { root: Group; knot: Mesh } {
  const root = new Group();
  const parent = new Group();
  parent.name = 'parent';
  const knot = new Mesh(new TorusKnotGeometry(1, 0.3, 256, 32), new MeshBasicMaterial());
  knot.name = 'knot';
  knot.position.set(1, 2, 3);
  knot.scale.setScalar(2);
  const child = new Group();
  child.name = 'knotChild';
  knot.add(child);
  const small = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
  small.name = 'small';
  parent.add(small, knot);
  root.add(parent);
  return { root, knot };
}

describe('buildLod', () => {
  it('does not modify the input by default', () => {
    const { root, knot } = createScene();
    const result = buildLod(root);
    expect(result.root).not.toBe(root);
    expect(knot.parent?.name).toBe('parent');
    expect(root.getObjectByName('knot')).toBe(knot);
  });

  it('replaces large meshes with AutoLod, keeping transform, order and children', () => {
    const { root } = createScene();
    const { root: out, lods } = buildLod(root, { ratios: [0.5, 0.1] });

    expect(lods).toHaveLength(1);
    const lod = lods[0]!;
    expect(lod).toBeInstanceOf(AutoLod);
    expect(lod.name).toBe('knot');
    expect(lod.position.toArray()).toEqual([1, 2, 3]);
    expect(lod.scale.x).toBe(2);

    const parent = out.getObjectByName('parent')!;
    expect(parent.children.map((c) => c.name)).toEqual(['small', 'knot']);
    expect(lod.children.some((c) => c.name === 'knotChild')).toBe(true);

    expect(lod.levels).toHaveLength(3);
    const level0 = lod.levels[0]!.object as Mesh;
    expect(level0.position.toArray()).toEqual([0, 0, 0]);
    expect(level0.scale.x).toBe(1);
    const level1 = lod.levels[1]!.object as Mesh;
    expect(level1.material).toBe(level0.material);
    expect(lod.levelErrors[1]).toBeLessThanOrEqual(lod.levelErrors[2]!);
  });

  it('skips small, instanced and morphed meshes', () => {
    const root = new Group();
    root.add(new Mesh(new BoxGeometry()));
    root.add(new InstancedMesh(new SphereGeometry(1, 64, 32), new MeshBasicMaterial(), 4));
    const morphed = new Mesh(new SphereGeometry(1, 64, 32));
    morphed.geometry.morphAttributes.position = [morphed.geometry.getAttribute('position').clone()];
    root.add(morphed);

    const { lods, stats } = buildLod(root);
    expect(lods).toHaveLength(0);
    expect(stats.skipped).toMatchObject({ small: 1, instanced: 1, morph: 1 });
  });

  it('simplifies shared geometry once', () => {
    const geometry = new SphereGeometry(1, 128, 64);
    const root = new Group();
    for (let i = 0; i < 5; i++) root.add(new Mesh(geometry));
    const { lods, stats } = buildLod(root, { ratios: [0.25] });
    expect(lods).toHaveLength(5);
    expect(stats.simplifiedGeometries).toBe(1);
    const levelGeometries = new Set(lods.map((l) => (l.levels[1]!.object as Mesh).geometry));
    expect(levelGeometries.size).toBe(1);
  });

  it('reports triangle statistics per level', () => {
    const { root } = createScene();
    const { stats } = buildLod(root, { ratios: [0.5, 0.1] });
    expect(stats.meshes).toBe(2);
    expect(stats.lodMeshes).toBe(1);
    expect(stats.levelTriangles[0]).toBe(stats.originalTriangles);
    expect(stats.levelTriangles[1]).toBeLessThan(stats.levelTriangles[0]!);
    expect(stats.levelTriangles[2]).toBeLessThan(stats.levelTriangles[1]!);
  });

  it('works in place', () => {
    const { root } = createScene();
    const { root: out } = buildLod(root, { inPlace: true });
    expect(out).toBe(root);
    let count = 0;
    root.traverse((o) => {
      if (isAutoLod(o)) count++;
    });
    expect(count).toBe(1);
  });
});
