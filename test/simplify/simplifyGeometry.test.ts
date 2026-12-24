import { BoxGeometry, BufferGeometry, SphereGeometry, TorusKnotGeometry } from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createLevels,
  isSimplifiable,
  simplifyGeometry,
  simplifyOnThisThread,
} from '../../src/simplify/simplifyGeometry.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { countGeometryTriangles } from '../../src/utils/countTriangles.js';
import { bulge, morphedSphere } from '../helpers/deformedMesh.js';

beforeAll(async () => {
  await initSimplifier();
});

describe('simplifyGeometry', () => {
  it('reduces triangle count roughly to the target ratio', () => {
    const geometry = new TorusKnotGeometry(1, 0.3, 256, 32);
    const original = countGeometryTriangles(geometry);
    const [half, tenth] = simplifyGeometry(geometry, [0.5, 0.1]);

    expect(half!.triangleCount).toBeLessThanOrEqual(original * 0.5);
    expect(half!.triangleCount).toBeGreaterThan(original * 0.4);
    expect(tenth!.triangleCount).toBeLessThanOrEqual(original * 0.1);
    expect(countGeometryTriangles(half!.geometry)).toBe(half!.triangleCount);
  });

  it('reports larger errors for coarser levels', () => {
    const [a, b] = simplifyGeometry(new SphereGeometry(1, 128, 64), [0.5, 0.05]);
    expect(a!.error).toBeGreaterThanOrEqual(0);
    expect(b!.error).toBeGreaterThan(a!.error);
  });

  it('shares vertex attributes with the source geometry', () => {
    const geometry = new SphereGeometry(1, 64, 32);
    const [level] = simplifyGeometry(geometry, [0.25]);
    expect(level!.geometry.getAttribute('position')).toBe(geometry.getAttribute('position'));
    expect(level!.geometry.getAttribute('uv')).toBe(geometry.getAttribute('uv'));
  });

  it('welds non-indexed geometry before simplifying', () => {
    const geometry = new SphereGeometry(1, 64, 32).toNonIndexed();
    const { prepared, levels } = simplifyOnThisThread(geometry, [0.25]);
    expect(prepared.welded).not.toBeNull();
    // Welding merges the duplicated vertices of the non-indexed sphere.
    const indexed = new SphereGeometry(1, 64, 32);
    expect(prepared.vertexCount).toBeLessThanOrEqual(indexed.getAttribute('position').count);

    const [level] = createLevels(geometry, prepared, levels);
    const position = level!.geometry.getAttribute('position');
    expect(position).not.toBe(geometry.getAttribute('position'));
    expect(position.count).toBe(prepared.vertexCount);
    expect(level!.geometry.getAttribute('uv')).toBeDefined();
    expect(level!.triangleCount).toBeLessThan(countGeometryTriangles(geometry) * 0.3);
  });

  it('does not weld indexed geometry', () => {
    const geometry = new SphereGeometry(1, 16, 8);
    expect(simplifyOnThisThread(geometry, []).prepared.welded).toBeNull();
  });

  it('uses 16-bit indices when every vertex index fits', () => {
    const [level] = simplifyGeometry(new SphereGeometry(1, 64, 32), [0.5]);
    expect(level!.geometry.getIndex()!.array).toBeInstanceOf(Uint16Array);
  });

  it('keeps material groups and simplifies each group', () => {
    const geometry = new BoxGeometry(1, 1, 1, 16, 16, 16);
    expect(geometry.groups).toHaveLength(6);
    const [level] = simplifyGeometry(geometry, [0.1]);
    const groups = level!.geometry.groups;
    expect(groups).toHaveLength(6);
    expect(groups.map((g) => g.materialIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    const total = groups.reduce((sum, g) => sum + g.count, 0);
    expect(total).toBe(level!.triangleCount * 3);
  });

  it('respects maxError', () => {
    const geometry = new TorusKnotGeometry(1, 0.3, 256, 32);
    const [level] = simplifyGeometry(geometry, [0.01], { maxError: 1e-3 });
    expect(level!.error).toBeLessThanOrEqual(1e-3);
    expect(level!.triangleCount).toBeGreaterThan(countGeometryTriangles(geometry) * 0.01);
  });

  it('rejects geometry without positions', () => {
    const geometry = new BufferGeometry();
    expect(isSimplifiable(geometry)).toBe(false);
    expect(() => simplifyGeometry(geometry, [0.5])).toThrow();
  });

  it.each([true, false])(
    'keeps the morph targets of the used vertices (indexed: %s)',
    (indexed) => {
      const source = morphedSphere();
      const geometry = indexed ? source : source.toNonIndexed();
      geometry.morphTargetsRelative = true;
      geometry.morphAttributes.position![0]!.name = 'smile';
      const [level] = simplifyGeometry(geometry, [0.2]);
      const out = level!.geometry;
      const position = out.getAttribute('position');
      const morph = out.morphAttributes.position![0]!;
      expect(out.morphTargetsRelative).toBe(true);
      expect(morph.name).toBe('smile');
      expect(morph.count).toBe(position.count);
      // Only the used vertices.
      expect(new Set(out.getIndex()!.array).size).toBe(position.count);
      // The displacement of `morphedSphere` is a function of the position.
      for (let v = 0; v < position.count; v++) {
        expect(morph.getY(v)).toBeCloseTo(bulge(position.getX(v)), 5);
      }
    },
  );
});
