import { Group, Mesh, OrthographicCamera, PerspectiveCamera } from 'three';
import { describe, expect, it } from 'vitest';
import { AutoLod } from '../../src/lod/AutoLod.js';
import { distanceFactor, updateLodThresholds } from '../../src/lod/screenSpaceError.js';

const createLod = (): AutoLod =>
  new AutoLod().addErrorLevel(new Mesh(), 0).addErrorLevel(new Mesh(), 0.1);

describe('updateLodThresholds', () => {
  it('assumes a 50° fov for cameras without one (orthographic)', () => {
    const lod = createLod();
    updateLodThresholds(lod, new OrthographicCamera(), 800, 1);
    const k = distanceFactor({ fov: 50, viewportHeight: 800, pixelError: 1 });
    expect(lod.levels[1]!.distance).toBeCloseTo(0.1 * k);
  });

  it('updates every LoD under the root with its world scale, after updating matrices', () => {
    const root = new Group();
    const parent = new Group();
    parent.scale.setScalar(3);
    const near = createLod();
    const scaled = createLod();
    scaled.scale.setScalar(2);
    root.add(near, parent.add(scaled));

    // World matrices are stale until updateLodThresholds updates them.
    updateLodThresholds(root, new PerspectiveCamera(60), 800, 2);
    const k = distanceFactor({ fov: 60, viewportHeight: 800, pixelError: 2 });
    expect(near.levels[1]!.distance).toBeCloseTo(0.1 * k);
    expect(scaled.levels[1]!.distance).toBeCloseTo(0.1 * 6 * k);
  });
});
