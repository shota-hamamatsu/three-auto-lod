import {
  BoxGeometry,
  type Intersection,
  Mesh,
  MeshStandardMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Vector3,
  type Material,
  type Object3D,
} from 'three';
import { describe, expect, it } from 'vitest';
import { AutoLod } from '../../src/lod/AutoLod.js';
import { distanceFactor, updateLodThresholds } from '../../src/lod/screenSpaceError.js';
import { shadowPassMaterial } from '../helpers/shadowPassMaterial.js';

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

  it('stores level errors added out of order by their position', () => {
    const lod = new AutoLod()
      .addErrorLevel(new Mesh(), 0)
      .addErrorLevel(new Mesh(), 0.1)
      .addErrorLevel(new Mesh(), 0.01);
    expect(lod.levelErrors).toEqual([0, 0.01, 0.1]);
  });

  it('uses default thresholds and hysteresis before updateLodThresholds', () => {
    const lod = createLod();
    const k = distanceFactor({ fov: 50, viewportHeight: 1080, pixelError: 2 });
    expect(lod.levels.map((l) => l.distance)).toEqual([0, 0.01 * k, 0.1 * k]);
    expect(lod.levels.map((l) => l.hysteresis)).toEqual([0.1, 0.1, 0.1]);
  });

  it('defaults pixelError to 2 in updateLodThresholds', () => {
    const camera = new PerspectiveCamera(60);
    const a = createLod();
    const b = createLod();
    updateLodThresholds(a, camera, 800);
    updateLodThresholds(b, camera, 800, 2);
    expect(a.levels.map((l) => l.distance)).toEqual(b.levels.map((l) => l.distance));
  });

  it('keeps addLevel like THREE.LOD: by distance, hysteresis 0, selected by distance', () => {
    const [near, far, middle] = [new Mesh(), new Mesh(), new Mesh()];
    const lod = new AutoLod().addLevel(near, 0).addLevel(far, 100).addLevel(middle, 10, 0.2);
    expect(lod.levels.map((l) => l.object)).toEqual([near, middle, far]);
    expect(lod.levels.map((l) => l.hysteresis)).toEqual([0, 0.2, 0]);

    const camera = new PerspectiveCamera();
    camera.position.set(0, 0, 50);
    camera.updateMatrixWorld();
    lod.update(camera, 0);
    expect(lod.getCurrentLevel()).toBe(1);
    // Added levels are not raycast on their own (AutoLod.raycast tests level 0).
    expect(Object.prototype.hasOwnProperty.call(middle, 'raycast')).toBe(true);
  });

  it('keeps level errors in step with levels added by distance or removed', () => {
    const params = { fov: 60, viewportHeight: 1000, pixelError: 1 };
    const k = distanceFactor(params);
    const unit = distanceFactor({ fov: 50, viewportHeight: 1080, pixelError: 2 });

    // A level added by distance gets the error of that default distance.
    const added = createLod().addLevel(new Mesh(), 0.05 * unit);
    expect(added.levelErrors).toHaveLength(4);
    expect(added.levelErrors[2]).toBeCloseTo(0.05);
    added.updateThresholds(params);
    const distances = added.levels.map((l) => l.distance);
    expect(distances).toEqual([...distances].sort((a, b) => a - b));
    expect(distances[2]).toBeCloseTo(0.05 * k);

    const removed = createLod();
    expect(removed.removeLevel(removed.levels[1]!.distance)).toBe(true);
    expect(removed.levelErrors).toEqual([0, 0.1]);
    removed.updateThresholds(params);
    expect(removed.levels[1]!.distance).toBeCloseTo(0.1 * k);
    expect(removed.removeLevel(12345)).toBe(false);
    expect(removed.levelErrors).toEqual([0, 0.1]);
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

  it('selects by the on-screen error of an orthographic camera, whatever its distance', () => {
    const lod = createLod(); // errors 0, 0.01, 0.1
    const camera = new OrthographicCamera(); // a view 2 units high
    updateLodThresholds(lod, camera, 800, 1);
    // An error e shows as e * 800 * zoom / 2 px: level 1 up to zoom 0.25, level 2 up to 0.025.
    const levelAt = (zoom: number, distance: number): number => {
      camera.zoom = zoom;
      camera.position.set(0, 0, distance);
      camera.updateMatrixWorld();
      lod.update(camera);
      return lod.getCurrentLevel();
    };
    expect(levelAt(1, 10)).toBe(0);
    expect(levelAt(1, 1e6)).toBe(0);
    expect(levelAt(0.2, 10)).toBe(1);
    expect(levelAt(0.3, 1e6)).toBe(0);
    expect(levelAt(0.02, 0.1)).toBe(2);
  });
});

describe('AutoLod cross-fade', () => {
  const material = new MeshStandardMaterial();
  const createMeshLod = (): AutoLod =>
    new AutoLod()
      .addErrorLevel(new Mesh(new BoxGeometry(), material), 0)
      .addErrorLevel(new Mesh(new BoxGeometry(), material), 0.01)
      .addErrorLevel(new Mesh(new BoxGeometry(), material), 0.1);
  const isFaded = (object: Object3D): boolean =>
    ((object as Mesh).material as Material).name.endsWith('(fade)');

  function setup(fadeDuration: number) {
    const lod = createMeshLod();
    lod.fadeDuration = fadeDuration;
    const camera = new PerspectiveCamera(50, 1, 0.1, 1e6);
    updateLodThresholds(lod, camera, 800, 1);
    const [, d1, d2] = lod.levels.map((l) => l.distance);
    const at = (distance: number, time: number): void => {
      camera.position.set(0, 0, distance);
      camera.updateMatrixWorld();
      lod.update(camera, time);
    };
    return { lod, at, d1: d1!, d2: d2! };
  }

  it('shows only the selected level after the first update (all levels start visible)', () => {
    const { lod, at, d1, d2 } = setup(1);
    at((d1 + d2) / 2, 0);
    expect(lod.levels.map((l) => l.object.visible)).toEqual([false, true, false]);
    expect(lod.getCurrentLevel()).toBe(1);
    expect(lod.isFading).toBe(false);
  });

  it('cross-fades from the old to the new level over fadeDuration', () => {
    const { lod, at, d1, d2 } = setup(1);
    at(d1 * 0.5, 0); // level 0
    at(d2 * 2, 0.4); // level 2 selected, fading
    expect(lod.getCurrentLevel()).toBe(2);
    expect(lod.isFading).toBe(true);
    const [l0, l1, l2] = lod.levels.map((l) => l.object);
    expect(l0!.visible && l2!.visible).toBe(true);
    expect(l1!.visible).toBe(false);
    expect(isFaded(l0!) && isFaded(l2!)).toBe(true);

    at(d2 * 2, 1.5);
    expect(lod.levels.map((l) => l.object.visible)).toEqual([false, false, true]);
    expect(isFaded(l2!)).toBe(false);
    expect(lod.isFading).toBe(false);
  });

  it('does not visit the levels again while the shown level stays settled', () => {
    const { lod, at, d1, d2 } = setup(1);
    at((d1 + d2) / 2, 0);
    let visits = 0;
    for (const { object } of lod.levels) {
      const traverse = object.traverse.bind(object);
      object.traverse = (callback) => {
        visits++;
        traverse(callback);
      };
    }
    at((d1 + d2) / 2, 1);
    at((d1 + d2) / 2 + 1e-3, 2);
    expect(visits).toBe(0);
    expect(lod.levels.map((l) => l.object.visible)).toEqual([false, true, false]);
    // A switch still fades (from the time of the last update), then settles again.
    at(d2 * 2, 2.5);
    expect(lod.isFading).toBe(true);
    at(d2 * 2, 3.5);
    expect(lod.levels.map((l) => l.object.visible)).toEqual([false, false, true]);
    expect(lod.isFading).toBe(false);
  });

  it('hides a level added after the selection settled', () => {
    const { lod, at, d1, d2 } = setup(0);
    at((d1 + d2) / 2, 0);
    const extra = new Mesh(new BoxGeometry(), material);
    lod.addErrorLevel(extra, 1);
    at((d1 + d2) / 2, 1);
    expect(extra.visible).toBe(false);
    expect(lod.getCurrentLevel()).toBe(1);
  });

  it('ignores updates from the shadow pass of WebGPURenderer', () => {
    const { lod, at, d1, d2 } = setup(1);
    const scene = new Scene().add(lod);
    at(d1 * 0.5, 0); // level 0
    // WebGPURenderer projects the scene again with the light's camera, far away.
    scene.overrideMaterial = shadowPassMaterial();
    at(d2 * 2, 0.1);
    expect(lod.getCurrentLevel()).toBe(0);
    expect(lod.isFading).toBe(false);
    scene.overrideMaterial = null;
    at(d2 * 2, 0.2);
    expect(lod.getCurrentLevel()).toBe(2);
  });

  it('applies hysteresis to the level being shown, like THREE.LOD', () => {
    const lod = new AutoLod()
      .addErrorLevel(new Mesh(new BoxGeometry(), material), 0)
      .addErrorLevel(new Mesh(new BoxGeometry(), material), 0.01, 0.5);
    lod.fadeDuration = 0;
    const camera = new PerspectiveCamera(50, 1, 0.1, 1e6);
    updateLodThresholds(lod, camera, 800, 1);
    const d1 = lod.levels[1]!.distance;
    const at = (distance: number, time: number): number => {
      camera.position.set(0, 0, distance);
      camera.updateMatrixWorld();
      lod.update(camera, time);
      return lod.getCurrentLevel();
    };
    expect(at(d1 * 0.9, 0)).toBe(0); // below the threshold
    expect(at(d1 * 1.1, 1)).toBe(1); // above: switch
    expect(at(d1 * 0.9, 2)).toBe(1); // within hysteresis (threshold lowered to 0.5 * d1)
    expect(at(d1 * 0.4, 3)).toBe(0); // below the lowered threshold
  });

  it('copies fadeDuration and restores materials on dispose', () => {
    const { lod, at, d1, d2 } = setup(1);
    expect(lod.clone().fadeDuration).toBe(1);
    at(d1 * 0.5, 0);
    at(d2 * 2, 0.5);
    lod.dispose();
    expect(lod.levels.some((l) => isFaded(l.object))).toBe(false);
  });
});

describe('AutoLod raycast', () => {
  const createBoxLod = (): AutoLod => {
    const lod = new AutoLod()
      .addErrorLevel(new Mesh(new BoxGeometry(2, 2, 2), new MeshStandardMaterial()), 0)
      .addErrorLevel(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()), 0.5);
    lod
      .add(new Mesh(new BoxGeometry(1, 1, 1)))
      .children.at(-1)!
      .position.set(10, 0, 0);
    lod.updateMatrixWorld(true);
    return lod;
  };
  const cast = (object: Object3D, x = 0): Intersection[] =>
    // Off the face diagonal, so that a box face is hit once.
    new Raycaster(new Vector3(x + 0.3, 0.2, 100), new Vector3(0, 0, -1)).intersectObject(
      object,
      true,
    );

  it('hits level 0 once, whatever level is shown', () => {
    const lod = createBoxLod();
    const camera = new PerspectiveCamera();
    camera.position.set(0, 0, 1e6);
    camera.updateMatrixWorld();
    lod.update(camera, 0);
    expect(lod.getCurrentLevel()).toBe(1);

    const hits = cast(lod);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.object).toBe(lod.levels[0]!.object);
    expect(hits[0]!.distance).toBeCloseTo(99); // the level 0 box (size 2)
  });

  it('still raycasts non-level children and respects layers', () => {
    const lod = createBoxLod();
    expect(cast(lod, 10)).toHaveLength(1);
    const raycaster = new Raycaster(new Vector3(0, 0, 100), new Vector3(0, 0, -1));
    raycaster.layers.set(1);
    expect(raycaster.intersectObject(lod, true)).toHaveLength(0);
  });

  it('keeps working after clone and restores raycast on removeLevel', () => {
    const lod = createBoxLod();
    const clone = lod.clone();
    clone.updateMatrixWorld(true);
    expect(cast(clone)).toHaveLength(1);
    expect(cast(clone)[0]!.object).toBe(clone.levels[0]!.object);

    const level1 = lod.levels[1]!.object;
    expect(lod.removeLevel(lod.levels[1]!.distance)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(level1, 'raycast')).toBe(false);
    expect(cast(level1)).toHaveLength(1);
  });
});
