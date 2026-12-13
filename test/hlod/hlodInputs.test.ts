import {
  BoxGeometry,
  BufferGeometry,
  Group,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  SkinnedMesh,
  Vector3,
} from 'three';
import { describe, expect, it } from 'vitest';
import { collectItems } from '../../src/hlod/hlodInputs.js';

describe('collectItems', () => {
  it('gives transforms and bounds relative to the root, in traversal order', async () => {
    const root = new Group();
    root.position.set(100, 0, 0);
    root.scale.setScalar(10);
    const parent = new Group();
    parent.position.set(1, 0, 0);
    const a = new Mesh(new BoxGeometry(2, 2, 2));
    a.position.set(0, 3, 0);
    const b = new Mesh(new BoxGeometry());
    b.scale.setScalar(4);
    root.add(parent.add(a), b);

    const { items, meshes, originalTriangles } = await collectItems(root);
    expect(meshes).toBe(2);
    expect(originalTriangles).toBe(24);
    expect(items.map((i) => i.mesh)).toEqual([a, b]);
    const [itemA, itemB] = items;
    // The root's own transform is left out.
    expect(new Vector3().setFromMatrixPosition(itemA!.matrix).toArray()).toEqual([1, 3, 0]);
    expect(itemA!.center.toArray()).toEqual([1, 3, 0]);
    expect(itemA!.box.min.toArray()).toEqual([0, 2, -1]);
    expect(itemB!.box.max.toArray()).toEqual([2, 2, 2]);
    // Missing bounding boxes are computed (the input's geometry keeps it).
    expect(a.geometry.boundingBox).not.toBeNull();
  });

  it('counts skipped meshes by reason', async () => {
    const root = new Group();
    const material = new MeshBasicMaterial();
    const hidden = new Mesh(new BoxGeometry(), material);
    hidden.visible = false;
    root.add(
      new Mesh(new BoxGeometry(), material),
      new Mesh(new BufferGeometry(), material),
      hidden,
      new InstancedMesh(new BoxGeometry(), material, 2),
      new SkinnedMesh(new BoxGeometry(), material),
    );
    const { items, meshes, skipped, originalTriangles } = await collectItems(root);
    expect(items).toHaveLength(1);
    expect(meshes).toBe(5);
    expect(skipped).toMatchObject({ unsupported: 1, invisible: 1, instanced: 1, skinned: 1 });
    expect(originalTriangles).toBe(12);
  });

  it('calls slice once per mesh, and stops when it throws', async () => {
    const root = new Group();
    for (let i = 0; i < 3; i++) root.add(new Mesh(new BoxGeometry()));
    let calls = 0;
    await collectItems(root, () => {
      calls++;
      return Promise.resolve();
    });
    expect(calls).toBe(3);
    await expect(collectItems(root, () => Promise.reject(new Error('stop')))).rejects.toThrow(
      'stop',
    );
  });
});
