import {
  Box3,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Matrix4,
  type Material,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  ShaderMaterial,
  Texture,
  Vector3,
} from 'three';
import { describe, expect, it } from 'vitest';
import { bakedColorOf, canBakeMaterial } from '../../src/hlod/bakeMaterial.js';
import { MaterialTable } from '../../src/hlod/mergeMeshes.js';
import { mergeMeshes } from '../helpers/mergeMeshes.js';
import { countGeometryTriangles } from '../../src/utils/countTriangles.js';

const red = new MeshBasicMaterial({ color: 'red' });
const blue = new MeshBasicMaterial({ color: 'blue' });
/** A material that reads UVs (proxies keep UVs only for those). */
const textured = new MeshBasicMaterial({ map: new Texture() });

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

  it('keeps UVs when some inputs lack them, filling zeros (as three.js reads them)', () => {
    const table = new MaterialTable();
    const noUv = new BoxGeometry();
    noUv.deleteAttribute('uv');
    const box = new BoxGeometry();
    const merged = mergeMeshes(
      [
        { geometry: box, matrix: null, material: textured },
        { geometry: noUv, matrix: null, material: red },
      ],
      table,
    );
    const uv = merged.getAttribute('uv');
    const n = box.getAttribute('uv').count;
    expect(uv).toBeDefined();
    expect(Array.from(uv.array.slice(0, n * 2))).toEqual(Array.from(box.getAttribute('uv').array));
    expect(Array.from(uv.array.slice(n * 2)).every((v) => v === 0)).toBe(true);
    expect(merged.getAttribute('normal')).toBeDefined();
    expect(merged.getAttribute('uv1')).toBeUndefined();
  });

  it('drops UVs when no material reads them', () => {
    const table = new MaterialTable();
    const items = [
      { geometry: new BoxGeometry(), matrix: null, material: red },
      { geometry: new BoxGeometry(), matrix: null, material: [blue, red] },
    ];
    expect(mergeMeshes(items, table).getAttribute('uv')).toBeUndefined();
    const custom = new MeshBasicMaterial();
    custom.onBeforeCompile = () => undefined;
    for (const material of [textured, custom, new ShaderMaterial()]) {
      const merged = mergeMeshes(
        [...items, { geometry: new BoxGeometry(), matrix: null, material }],
        table,
      );
      expect(merged.getAttribute('uv')).toBeDefined();
    }
  });

  it('keeps a second UV set (uv1)', () => {
    const table = new MaterialTable();
    const withUv1 = new BoxGeometry();
    withUv1.setAttribute('uv1', withUv1.getAttribute('uv').clone());
    const merged = mergeMeshes(
      [
        { geometry: withUv1, matrix: null, material: textured },
        {
          geometry: new BoxGeometry(),
          matrix: new Matrix4().makeTranslation(5, 0, 0),
          material: red,
        },
      ],
      table,
    );
    const uv1 = merged.getAttribute('uv1');
    const n = withUv1.getAttribute('uv').count;
    expect(uv1.count).toBe(n * 2);
    expect(Array.from(uv1.array.slice(0, n * 2))).toEqual(
      Array.from(withUv1.getAttribute('uv').array),
    );
  });

  it('welds vertices that are identical in every attribute', () => {
    const table = new MaterialTable();
    const box = new BoxGeometry();
    const n = box.getAttribute('position').count;
    const twice = (second: Matrix4 | null): number =>
      mergeMeshes(
        [
          { geometry: box, matrix: null, material: red },
          { geometry: box, matrix: second, material: red },
        ],
        table,
      ).getAttribute('position').count;
    // The same box twice in the same place (every vertex has a duplicate).
    expect(twice(null)).toBe(n);
    expect(twice(new Matrix4().makeTranslation(5, 0, 0))).toBe(n * 2);
    // Same positions with another baked color are kept apart.
    const bake = {
      material: new MeshStandardMaterial({ vertexColors: true }),
      colorOf: (m: Material) => bakedColorOf(m),
    };
    const merged = mergeMeshes(
      [
        { geometry: box, matrix: null, material: new MeshStandardMaterial({ color: 'red' }) },
        { geometry: box, matrix: null, material: new MeshStandardMaterial({ color: 'blue' }) },
      ],
      table,
      { bake },
    );
    expect(merged.getAttribute('position').count).toBe(n * 2);
    expect(countGeometryTriangles(merged)).toBe(24);
  });

  it('computes normals for inputs without them instead of dropping all normals', () => {
    const table = new MaterialTable();
    const noNormal = new PlaneGeometry(1, 1); // faces +Z
    noNormal.deleteAttribute('normal');
    const merged = mergeMeshes(
      [
        { geometry: new PlaneGeometry(1, 1), matrix: null, material: red },
        { geometry: noNormal, matrix: new Matrix4().makeTranslation(5, 0, 0), material: red },
        // Mirrored: the merged triangles still face +Z after the winding flip.
        { geometry: noNormal, matrix: new Matrix4().makeScale(-1, 1, 1), material: red },
      ],
      table,
    );
    const normal = merged.getAttribute('normal');
    expect(normal).toBeDefined();
    for (let i = 0; i < normal.count; i++) {
      expect(normal.getX(i)).toBeCloseTo(0);
      expect(normal.getY(i)).toBeCloseTo(0);
      expect(normal.getZ(i)).toBeCloseTo(1);
    }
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

describe('mergeMeshes with vertex color baking', () => {
  const baked = new MeshStandardMaterial({ vertexColors: true });
  const bake = { material: baked, colorOf: (m: Material) => bakedColorOf(m) };
  const standard = (color: string) => new MeshStandardMaterial({ color });

  it('writes the colors of bakeable materials per vertex, one group per material', () => {
    const table = new MaterialTable();
    const red = standard('#ff0000');
    const blue = standard('#0000ff');
    const box = new BoxGeometry();
    const merged = mergeMeshes(
      [
        { geometry: box, matrix: null, material: red },
        { geometry: box, matrix: new Matrix4().makeTranslation(5, 0, 0), material: blue },
      ],
      table,
      { bake },
    );
    expect(merged.groups).toEqual([
      { start: 0, count: 36, materialIndex: 0 },
      { start: 36, count: 36, materialIndex: 1 },
    ]);
    expect(table.list).toEqual([red, blue]);
    const color = merged.getAttribute('color');
    const n = box.getAttribute('position').count;
    expect([color.getX(0), color.getY(0), color.getZ(0)]).toEqual([1, 0, 0]);
    expect([color.getX(n), color.getY(n), color.getZ(n)]).toEqual([0, 0, 1]);
  });

  it('puts bakeable materials first and gives non-bakeable ones white vertices', () => {
    const table = new MaterialTable();
    const glass = new MeshStandardMaterial({ color: '#00ff00', transparent: true });
    const bakeable = standard('#ff0000');
    const merged = mergeMeshes(
      [
        { geometry: new BoxGeometry(), matrix: null, material: glass },
        { geometry: new BoxGeometry(), matrix: null, material: bakeable },
        { geometry: new BoxGeometry(), matrix: null, material: red },
      ],
      table,
      { bake },
    );
    expect(merged.groups.map((g) => table.list[g.materialIndex!])).toEqual([bakeable, glass, red]);
    expect(table.list).not.toContain(baked);
    const color = merged.getAttribute('color');
    const n = new BoxGeometry().getAttribute('position').count;
    expect([color.getX(0), color.getY(0), color.getZ(0)]).toEqual([1, 1, 1]); // glass
    expect([color.getX(n), color.getY(n), color.getZ(n)]).toEqual([1, 0, 0]);
  });

  it('multiplies existing vertex colors when the material uses them', () => {
    const table = new MaterialTable();
    const geometry = new BoxGeometry();
    const count = geometry.getAttribute('position').count;
    geometry.setAttribute('color', new BufferAttribute(new Float32Array(count * 3).fill(0.5), 3));
    const material = new MeshStandardMaterial({ color: '#ffffff', vertexColors: true });
    material.color.setRGB(1, 0.5, 0); // linear values
    const merged = mergeMeshes([{ geometry, matrix: null, material }], table, { bake });
    const color = merged.getAttribute('color');
    expect([color.getX(0), color.getY(0), color.getZ(0)]).toEqual([0.5, 0.25, 0]);
  });

  it('passes baked colors through when proxies are merged again', () => {
    const table = new MaterialTable();
    const first = mergeMeshes(
      [{ geometry: new BoxGeometry(), matrix: null, material: standard('#ff0000') }],
      table,
      { bake },
    );
    const second = mergeMeshes([{ geometry: first, matrix: null, material: table.list }], table, {
      bake,
    });
    const color = second.getAttribute('color');
    expect([color.getX(0), color.getY(0), color.getZ(0)]).toEqual([1, 0, 0]);
    expect(second.groups).toHaveLength(1);
  });
});

describe('canBakeMaterial', () => {
  it('accepts plain opaque standard materials only', () => {
    expect(canBakeMaterial(new MeshStandardMaterial())).toBe(true);
    expect(canBakeMaterial(new MeshPhysicalMaterial())).toBe(true);
    expect(canBakeMaterial(new MeshBasicMaterial())).toBe(false);
    expect(canBakeMaterial(new MeshStandardMaterial({ transparent: true }))).toBe(false);
    expect(canBakeMaterial(new MeshStandardMaterial({ side: DoubleSide }))).toBe(false);
    expect(canBakeMaterial(new MeshStandardMaterial({ map: new Texture() }))).toBe(false);
    expect(canBakeMaterial(new MeshStandardMaterial({ emissive: '#ff0000' }))).toBe(false);
  });
});

describe('mergeMeshes material groups / colorsBaked', () => {
  const baked = new MeshStandardMaterial({ vertexColors: true });
  const bake = { material: baked, colorOf: (m: Material) => bakedColorOf(m) };

  it('keeps one group per material with bakeable ones first, still writing colors', () => {
    const table = new MaterialTable();
    const glass = new MeshStandardMaterial({ transparent: true });
    const a = new MeshStandardMaterial({ color: '#ff0000' });
    const b = new MeshStandardMaterial({ color: '#0000ff' });
    table.indexOf(glass);
    const box = new BoxGeometry();
    const merged = mergeMeshes(
      [
        { geometry: box, matrix: null, material: glass },
        { geometry: box, matrix: null, material: a },
        { geometry: box, matrix: null, material: b },
      ],
      table,
      { bake },
    );
    expect(merged.groups.map((g) => table.list[g.materialIndex!])).toEqual([a, b, glass]);
    expect(table.list).not.toContain(baked);
    const color = merged.getAttribute('color');
    const n = box.getAttribute('position').count;
    expect([color.getX(n), color.getY(n), color.getZ(n)]).toEqual([1, 0, 0]);
  });

  it('copies already baked colors instead of multiplying again', () => {
    const table = new MaterialTable();
    const tinted = new MeshStandardMaterial({ color: '#ffffff', vertexColors: true });
    tinted.color.setRGB(0.5, 0.5, 0.5);
    const geometry = new BoxGeometry();
    const count = geometry.getAttribute('position').count;
    geometry.setAttribute('color', new BufferAttribute(new Float32Array(count * 3).fill(0.5), 3));
    const first = mergeMeshes([{ geometry, matrix: null, material: tinted }], table, {
      bake,
    });
    expect(first.getAttribute('color').getX(0)).toBe(0.25);
    const second = mergeMeshes(
      [{ geometry: first, matrix: null, material: table.list, colorsBaked: true }],
      table,
      { bake },
    );
    expect(second.getAttribute('color').getX(0)).toBe(0.25);
  });
});
