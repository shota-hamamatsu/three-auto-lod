import { Mesh, PerspectiveCamera } from 'three';
import { describe, expect, it } from 'vitest';
import { AutoLod, distanceFactor, updateLodThresholds } from '../../src/lod/AutoLod.js';

describe('distanceFactor', () => {
  it('projects an error of 1 unit to pixelError pixels at the returned distance', () => {
    const params = { fov: 60, viewportHeight: 1000, pixelError: 2 };
    const k = distanceFactor(params);
    // On-screen size of 1 unit at distance k: viewportHeight / (2 * k * tan(fov / 2)).
    const pixels = params.viewportHeight / (2 * k * Math.tan(Math.PI / 6));
    expect(pixels).toBeCloseTo(params.pixelError);
  });
});

describe('AutoLod', () => {
  const createLod = (): AutoLod =>
    new AutoLod()
      .addErrorLevel(new Mesh(), 0)
      .addErrorLevel(new Mesh(), 0.01)
      .addErrorLevel(new Mesh(), 0.1);

  it('stores level errors in order', () => {
    expect(createLod().levelErrors).toEqual([0, 0.01, 0.1]);
  });

  it('derives distances from errors and world scale', () => {
    const lod = createLod();
    lod.scale.setScalar(2);
    lod.updateMatrixWorld();
    const params = { fov: 50, viewportHeight: 800, pixelError: 1 };
    lod.updateThresholds(params);
    const k = distanceFactor(params);
    const distances = lod.levels.map((l) => l.distance);
    expect(distances[0]).toBe(0);
    expect(distances[1]).toBeCloseTo(0.01 * 2 * k);
    expect(distances[2]).toBeCloseTo(0.1 * 2 * k);
  });

  it('clones level errors and non-level children', () => {
    const lod = createLod();
    const extra = new Mesh();
    extra.name = 'extra';
    lod.add(extra);
    const copy = lod.clone();
    expect(copy).toBeInstanceOf(AutoLod);
    expect(copy.levelErrors).toEqual([0, 0.01, 0.1]);
    expect(copy.levels).toHaveLength(3);
    expect(copy.levels[1]!.object).not.toBe(lod.levels[1]!.object);
    expect(copy.getObjectByName('extra')).toBeDefined();
    expect(copy.getObjectByName('extra')).not.toBe(extra);
  });

  it('switches to coarser levels as the camera moves away', () => {
    const lod = createLod();
    const camera = new PerspectiveCamera(50, 1, 0.1, 1e6);
    updateLodThresholds(lod, camera, 800, 1);

    const levelAt = (distance: number): number => {
      camera.position.set(0, 0, distance);
      camera.updateMatrixWorld();
      lod.update(camera);
      return lod.getCurrentLevel();
    };
    const [, d1, d2] = lod.levels.map((l) => l.distance);
    expect(levelAt(d1! * 0.5)).toBe(0);
    expect(levelAt((d1! + d2!) / 2)).toBe(1);
    expect(levelAt(d2! * 2)).toBe(2);
  });
});
