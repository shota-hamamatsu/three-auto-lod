import {
  Box3,
  BoxGeometry,
  BufferGeometry,
  Matrix4,
  MeshBasicMaterial,
  PlaneGeometry,
  Vector3,
} from 'three';
import { describe, expect, it } from 'vitest';
import { MaterialTable, mergeMeshes } from '../../src/hlod/mergeMeshes.js';
import { countGeometryTriangles } from '../../src/utils/countTriangles.js';

const red = new MeshBasicMaterial({ color: 'red' });
const blue = new MeshBasicMaterial({ color: 'blue' });

describe('MaterialTable', () => {
  it('assigns stable indices to distinct materials', () => {
    const table = new MaterialTable();
    expect(table.indexOf(red)).toBe(0);
    expect(table.indexOf(blue)).toBe(1);
    expect(table.indexOf(red)).toBe(0);
    expect(table.list).toEqual([red, blue]);
  });
});

describe('mergeMeshes', () => {
  it('transforms positions and groups triangles by material', () => {
    const table = new MaterialTable();
    const box = new BoxGeometry(1, 1, 1);
    const merged = mergeMeshes(
      [
        { geometry: box, matrix: new Matrix4().makeTranslation(10, 0, 0), material: blue },
        { geometry: box, matrix: null, material: red },
        { geometry: box, matrix: new Matrix4().makeTranslation(-10, 0, 0), material: blue },
      ],
      table,
    );
    expect(merged.getAttribute('position').count).toBe(box.getAttribute('position').count * 3);
    expect(countGeometryTriangles(merged)).toBe(36);
    merged.computeBoundingBox();
    expect(merged.boundingBox!.min.x).toBeCloseTo(-10.5);
    expect(merged.boundingBox!.max.x).toBeCloseTo(10.5);
    // One group per material, in table order: blue (index 0) has two boxes.
    expect(merged.groups).toEqual([
      { start: 0, count: 72, materialIndex: 0 },
      { start: 72, count: 36, materialIndex: 1 },
    ]);
    expect(table.list).toEqual([blue, red]);
  });

  it('keeps attributes only when every input has them', () => {
    const table = new MaterialTable();
    const noUv = new BoxGeometry();
    noUv.deleteAttribute('uv');
    const merged = mergeMeshes(
      [
        { geometry: new BoxGeometry(), matrix: null, material: red },
        { geometry: noUv, matrix: null, material: red },
      ],
      table,
    );
    expect(merged.getAttribute('normal')).toBeDefined();
    expect(merged.getAttribute('uv')).toBeUndefined();
  });

  it('flips winding and normals consistently for mirroring transforms', () => {
    const table = new MaterialTable();
    const plane = new PlaneGeometry(1, 1); // faces +Z
    const merged = mergeMeshes(
      [{ geometry: plane, matrix: new Matrix4().makeScale(1, 1, -1), material: red }],
      table,
    );
    const p = merged.getAttribute('position');
    const index = merged.getIndex()!;
    const [a, b, c] = [0, 1, 2].map((i) => new Vector3().fromBufferAttribute(p, index.getX(i)));
    const faceNormal = new Vector3()
      .crossVectors(b!.clone().sub(a!), c!.clone().sub(a!))
      .normalize();
    const vertexNormal = new Vector3().fromBufferAttribute(merged.getAttribute('normal'), 0);
    expect(vertexNormal.z).toBeCloseTo(-1);
    expect(faceNormal.dot(vertexNormal)).toBeGreaterThan(0.99);
  });

  it('maps the groups of multi-material meshes to the shared table', () => {
    const table = new MaterialTable();
    table.indexOf(blue);
    const box = new BoxGeometry(); // 6 groups, material indices 0..5
    const materials = [red, red, blue, blue, red, red];
    const merged = mergeMeshes([{ geometry: box, matrix: null, material: materials }], table);
    expect(merged.groups.map((g) => [g.materialIndex, g.count])).toEqual([
      [0, 12],
      [1, 24],
    ]);
  });

  it('welds non-indexed inputs', () => {
    const table = new MaterialTable();
    const nonIndexed = new BoxGeometry(1, 1, 1, 4, 4, 4).toNonIndexed();
    const merged = mergeMeshes([{ geometry: nonIndexed, matrix: null, material: red }], table);
    expect(merged.getIndex()).not.toBeNull();
    expect(merged.getAttribute('position').count).toBeLessThan(
      nonIndexed.getAttribute('position').count,
    );
    expect(
      new Box3()
        .setFromBufferAttribute(merged.getAttribute('position') as never)
        .getSize(new Vector3()).x,
    ).toBeCloseTo(1);
  });

  it('accepts an empty item list', () => {
    const merged = mergeMeshes([], new MaterialTable());
    expect(merged).toBeInstanceOf(BufferGeometry);
    expect(countGeometryTriangles(merged)).toBe(0);
  });
});
