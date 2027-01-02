import {
  BoxGeometry,
  Color,
  Group,
  InstancedMesh,
  Matrix4,
  MeshStandardMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Raycaster,
  Scene,
  SphereGeometry,
  Vector3,
  type Object3D,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { distanceFactor, updateLodThresholds } from '../../src/lod/screenSpaceError.js';
import { buildLod, buildLodAsync } from '../../src/lod/buildLod.js';
import { InstancedLod, isInstancedLod } from '../../src/lod/InstancedLod.js';
import { exportLod, importLod } from '../../src/lod/lodData.js';
import { fadeMaterialCache, INSTANCED_FADE_ATTRIBUTE } from '../../src/render/crossFade.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';
import { shadowPassMaterial } from '../helpers/shadowPassMaterial.js';

beforeAll(async () => {
  await initSimplifier();
});

/** A row of `count` spheres along x, 10 units apart, colored. */
function createInstanced(count = 5): InstancedMesh {
  const mesh = new InstancedMesh(new SphereGeometry(1, 64, 32), new MeshStandardMaterial(), count);
  mesh.name = 'spheres';
  for (let i = 0; i < count; i++) {
    mesh.setMatrixAt(i, new Matrix4().makeTranslation(i * 10, 0, 0));
    mesh.setColorAt(i, new Color(i / count, 0, 0));
  }
  return mesh;
}

function createCamera(x: number): PerspectiveCamera {
  const camera = new PerspectiveCamera(50, 1, 0.1, 1000);
  camera.position.set(x, 0, 5);
  camera.updateMatrixWorld();
  return camera;
}

function build(count = 5): { root: Object3D; lod: InstancedLod } {
  const root = new Group().add(createInstanced(count));
  const result = buildLod(root, { ratios: [0.25, 0.05] });
  expect(result.instancedLods).toHaveLength(1);
  const lod = result.instancedLods[0]!;
  updateLodThresholds(result.root, createCamera(0), 800, 2);
  expect(lod.levels[1]!.distance).toBeGreaterThan(0);
  // Fixed distances: from (0, 0, 5) the instances are at 5, 11, 21, 30, 40 -> 0, 0, 1, 1, 2.
  lod.levels[1]!.distance = 15;
  lod.levels[2]!.distance = 35;
  return { root: result.root, lod };
}

const levelCounts = (lod: InstancedLod): number[] =>
  lod.levels.map((l) => (l.object.visible ? l.object.count : 0));

describe('InstancedLod', () => {
  it('gives every instance the level of the zoom of an orthographic camera', () => {
    const { lod } = build(); // switch distances 15 and 35 (fov 50)
    lod.fadeDuration = 0;
    // A view 24 units high shows like a 50° perspective camera at 24 / (2 tan 25°) / zoom.
    const camera = new OrthographicCamera(-12, 12, 12, -12, 0.1, 1000);
    const at = (zoom: number, x: number): number[] => {
      camera.zoom = zoom;
      camera.position.set(x, 0, 5);
      camera.updateMatrixWorld();
      lod.update(camera, 0);
      return levelCounts(lod);
    };
    expect(at(1, 0)).toEqual([0, 5, 0]); // 25.7
    expect(at(1, 40)).toEqual([0, 5, 0]); // moving does not change it
    expect(at(0.6, 40)).toEqual([0, 0, 5]); // 42.9
    expect(at(2, 0)).toEqual([5, 0, 0]); // 12.9
  });

  it('replaces an InstancedMesh, keeping it as the source', () => {
    const { root, lod } = build();
    expect(isInstancedLod(lod)).toBe(true);
    expect(lod.parent).toBe(root);
    expect(lod.name).toBe('spheres');
    expect(lod.source.isInstancedMesh).toBe(true);
    expect(lod.instanceCount).toBe(5);
    expect(lod.levels.length).toBe(3);
    expect(lod.levelErrors[0]).toBe(0);
    expect(lod.levels[0]!.object.geometry.getAttribute('position')).toBe(
      lod.source.geometry.getAttribute('position'),
    );
    // Each level has its own fade attribute; the source geometry is not modified.
    expect(lod.source.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE)).toBeUndefined();
    expect(lod.levels[1]!.object.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE)).toBeDefined();
  });

  it('does not modify the input', () => {
    const input = createInstanced();
    const root = new Group().add(input);
    buildLod(root, { ratios: [0.25] });
    expect(input.parent).toBe(root);
    expect(input.count).toBe(5);
  });

  it('chooses the level per instance by distance', () => {
    const { lod } = build();
    const camera = createCamera(0);
    lod.update(camera, 0);
    const levels = [0, 1, 2, 3, 4].map((i) => lod.getLevelAt(i));
    // Nearer instances are at least as detailed as farther ones.
    for (let i = 1; i < levels.length; i++)
      expect(levels[i]).toBeGreaterThanOrEqual(levels[i - 1]!);
    expect(levels[0]).toBe(0);
    expect(levels[4]).toBeGreaterThan(0);
    // Every instance is drawn once.
    expect(levelCounts(lod).reduce((a, b) => a + b, 0)).toBe(5);
  });

  it('divides the camera distance by camera.zoom', () => {
    const { lod } = build();
    const camera = createCamera(0);
    // Distances 5, 11, 21, 30, 40 become 10, 22, 42, 60, 80.
    camera.zoom = 0.5;
    lod.update(camera, 0);
    expect([0, 1, 2, 3, 4].map((i) => lod.getLevelAt(i))).toEqual([0, 1, 2, 2, 2]);
  });

  it('ignores updates from the shadow pass of WebGPURenderer', () => {
    const { root, lod } = build();
    const scene = new Scene().add(root);
    lod.update(createCamera(0), 0);
    const levels = [0, 1, 2, 3, 4].map((i) => lod.getLevelAt(i));
    scene.overrideMaterial = shadowPassMaterial();
    lod.update(createCamera(-500), 0.1);
    expect([0, 1, 2, 3, 4].map((i) => lod.getLevelAt(i))).toEqual(levels);
    scene.overrideMaterial = null;
    lod.update(createCamera(-500), 0.2);
    expect(lod.getLevelAt(0)).toBe(2);
  });

  it('copies matrices and colors of the instances of each level', () => {
    const { lod } = build();
    lod.update(createCamera(0), 0);
    const far = lod.getLevelAt(4);
    const mesh = lod.levels[far]!.object;
    const matrix = new Matrix4();
    const color = new Color();
    let found = false;
    for (let j = 0; j < mesh.count; j++) {
      mesh.getMatrixAt(j, matrix);
      if (new Vector3().setFromMatrixPosition(matrix).x === 40) {
        mesh.getColorAt(j, color);
        expect(color.r).toBeCloseTo(4 / 5);
        found = true;
      }
    }
    expect(found).toBe(true);
  });

  it('cross-fades instances that switch, with complementary opacities', () => {
    const { lod } = build();
    lod.fadeDuration = 1;
    lod.update(createCamera(0), 0);
    lod.update(createCamera(0), 10);
    const before = [0, 1, 2, 3, 4].map((i) => lod.getLevelAt(i));
    expect(before).toEqual([0, 0, 1, 1, 2]);
    // Move far away: instances switch to coarser levels.
    lod.update(createCamera(-200), 10);
    lod.update(createCamera(-200), 10.5);
    expect(lod.isFading).toBe(true);
    expect(lod.fadingCount).toBe(4);
    const total = levelCounts(lod).reduce((a, b) => a + b, 0);
    expect(total).toBe(5 + lod.fadingCount);

    for (const level of lod.levels) {
      const mesh = level.object;
      if (!mesh.visible) continue;
      const fade = mesh.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE);
      let fading = false;
      for (let j = 0; j < mesh.count; j++) {
        const opacity = fade.getX(j);
        if (opacity < 1) {
          fading = true;
          expect(opacity).toBeCloseTo(0.5);
        }
      }
      // Levels with fading instances show the instanced fade clone.
      const material = mesh.material as MeshStandardMaterial;
      expect(material === fadeMaterialCache.clone(lod.source.material as never, 'instanced')).toBe(
        fading,
      );
    }

    lod.update(createCamera(-200), 11.1);
    expect(lod.isFading).toBe(false);
    expect(levelCounts(lod).reduce((a, b) => a + b, 0)).toBe(5);
    const after = [0, 1, 2, 3, 4].map((i) => lod.getLevelAt(i));
    expect(after).not.toEqual(before);
    // Settled: the source material is back.
    for (const level of lod.levels) expect(level.object.material).toBe(lod.source.material);
    // Level materials can be replaced.
    const red = new MeshStandardMaterial({ color: 'red' });
    lod.levels[2]!.material = red;
    lod.update(createCamera(-200), 12);
    expect(lod.levels[2]!.object.material).toBe(red);
  });

  it('finishes a fade started by new thresholds under a camera that never moved', () => {
    const source = new InstancedMesh(new SphereGeometry(1, 16, 8), new MeshStandardMaterial(), 2);
    source.setMatrixAt(0, new Matrix4());
    source.setMatrixAt(1, new Matrix4().makeTranslation(1, 0, 0));
    const lod = new InstancedLod(source, [{ geometry: new SphereGeometry(1, 8, 4), error: 0.01 }]);
    lod.fadeDuration = 1;
    const camera = new PerspectiveCamera();
    camera.position.set(0, 0, 10);
    camera.updateMatrixWorld();
    const level = lod.levels[1] as { distance: number };
    level.distance = 100;
    lod.update(camera, 0);
    level.distance = 1;
    lod.update(camera, 0.25);
    expect(lod.fadingCount).toBe(2);
    lod.update(camera, 0.75);
    lod.update(camera, 2);
    expect(lod.fadingCount).toBe(0);
    expect(lod.levels.map((l) => l.object.count)).toEqual([0, 2]);
  });

  it('switches instantly with fadeDuration 0', () => {
    const { lod } = build();
    lod.fadeDuration = 0;
    lod.update(createCamera(0), 0);
    lod.update(createCamera(-200), 1);
    expect(lod.isFading).toBe(false);
    expect(levelCounts(lod).reduce((a, b) => a + b, 0)).toBe(5);
  });

  it('follows instance matrix changes', () => {
    const { lod } = build();
    lod.update(createCamera(0), 0);
    expect(lod.getLevelAt(4)).toBeGreaterThan(0);
    lod.fadeDuration = 0;
    lod.setMatrixAt(4, new Matrix4().makeTranslation(0, 0, 0));
    lod.update(createCamera(0), 1);
    expect(lod.getLevelAt(4)).toBe(0);
  });

  it('skips the selection while nothing changes, and redoes it when something does', () => {
    const { lod } = build();
    lod.fadeDuration = 0;
    const camera = createCamera(0);
    lod.update(camera, 0);
    const levels = [0, 1, 2, 3, 4].map((i) => lod.getLevelAt(i));
    expect(levels).toEqual([0, 0, 1, 1, 2]);

    // Same view: the per-instance loop is skipped (it would read the positions).
    const positions = (lod as unknown as { positions: Float32Array }).positions;
    const read = new Proxy(positions, {
      get: (target, key) => {
        if (typeof key === 'string' && /^\d+$/.test(key)) throw new Error('selection ran');
        return Reflect.get(target, key) as unknown;
      },
    });
    (lod as unknown as { positions: Float32Array }).positions = read;
    expect(() => lod.update(camera, 1)).not.toThrow();
    (lod as unknown as { positions: Float32Array }).positions = positions;

    // New thresholds (e.g. another pixelError) with the same camera.
    lod.levels[1]!.distance = 1;
    lod.levels[2]!.distance = 2;
    lod.update(camera, 2);
    expect([0, 1, 2, 3, 4].map((i) => lod.getLevelAt(i))).toEqual([2, 2, 2, 2, 2]);

    // The camera moves.
    lod.levels[1]!.distance = 15;
    lod.levels[2]!.distance = 35;
    lod.update(camera, 3);
    expect([0, 1, 2, 3, 4].map((i) => lod.getLevelAt(i))).toEqual(levels);
    lod.update(createCamera(40), 4);
    expect(lod.getLevelAt(4)).toBe(0);
    expect(lod.getLevelAt(0)).toBe(2);
  });

  it('takes the instance scale into account', () => {
    const { lod } = build(1);
    lod.fadeDuration = 0;
    const camera = createCamera(0);
    camera.position.set(0, 0, 60);
    camera.updateMatrixWorld();
    lod.update(camera, 0);
    const small = lod.getLevelAt(0);
    lod.setMatrixAt(0, new Matrix4().makeScale(20, 20, 20));
    lod.update(camera, 1);
    expect(lod.getLevelAt(0)).toBeLessThan(small);
  });

  it('sizes the buffers of each level to its instances', () => {
    const { lod } = build(1000);
    lod.fadeDuration = 0;
    // Before the first update, no level holds more than the smallest buffers.
    for (const level of lod.levels) expect(level.object.instanceMatrix.count).toBe(64);
    const first = lod.levels.map((l) => l.object);
    const disposed: Object3D[] = [];
    for (const mesh of first) mesh.addEventListener('dispose', () => disposed.push(mesh));

    lod.update(createCamera(0), 0);
    expect(levelCounts(lod)).toEqual([2, 2, 996]);
    const sizes = (): number[] => lod.levels.map((l) => l.object.instanceMatrix.count);
    expect(sizes()).toEqual([64, 64, 1000]);
    // The level 2 mesh was replaced in place: same position among the children, old one disposed.
    expect(lod.levels[2]!.object).not.toBe(first[2]);
    expect(disposed).toEqual([first[2]]);
    expect(lod.children).toEqual(lod.levels.map((l) => l.object));
    expect(lod.levels[2]!.object.geometry).toBe(first[2]!.geometry);
    expect(lod.levels[2]!.object.material).toBe(lod.source.material);
    expect(lod.levels[2]!.object.name).toBe('spheres_lod2');
    expect(lod.levels[2]!.object.castShadow).toBe(lod.source.castShadow);

    // Moving along the row keeps the few instances near the camera in levels 0 and 1.
    const matrix = new Matrix4();
    lod.update(createCamera(5000), 1);
    expect(levelCounts(lod)).toEqual([3, 4, 993]);
    lod.update(createCamera(9990), 2);
    expect(levelCounts(lod)).toEqual([2, 2, 996]);
    const last = lod.levels[0]!.object;
    const xs = Array.from({ length: last.count }, (_, j) => {
      last.getMatrixAt(j, matrix);
      return new Vector3().setFromMatrixPosition(matrix).x;
    });
    expect(xs.sort((a, b) => a - b)).toEqual([9980, 9990]);
    expect(sizes().every((size) => size <= 1000)).toBe(true);
    expect(sizes().reduce((a, b) => a + b)).toBeLessThan(1500);
  });

  it('shrinks a level that empties', () => {
    // Every instance shows level 0, then (camera far away) level 2.
    const { lod } = build(1000);
    lod.fadeDuration = 0;
    lod.levels[1]!.distance = 1e6;
    lod.levels[2]!.distance = 2e6;
    lod.update(createCamera(0), 0);
    expect(lod.levels[0]!.object.instanceMatrix.count).toBe(1000);
    lod.levels[1]!.distance = 15;
    lod.levels[2]!.distance = 35;
    const camera = createCamera(0);
    camera.position.set(0, 1e5, 0);
    camera.updateMatrixWorld();
    lod.update(camera, 1);
    expect(levelCounts(lod)).toEqual([0, 0, 1000]);
    expect(lod.levels.map((l) => l.object.instanceMatrix.count)).toEqual([64, 64, 1000]);
  });

  describe('while the camera moves', () => {
    /** A 30 x 30 grid of boxes, scaled 0.5–1.5, 3 levels at fixed distances. */
    const grid = (): InstancedLod => {
      const mesh = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 900);
      for (let i = 0; i < 900; i++) {
        const s = 0.5 + ((i * 7) % 11) / 10;
        mesh.setMatrixAt(
          i,
          new Matrix4()
            .makeTranslation((i % 30) * 3, 0, Math.floor(i / 30) * 3)
            .scale(new Vector3(s, s, s)),
        );
        mesh.setColorAt(i, new Color(i / 900, 0, 0));
      }
      const lod = new InstancedLod(mesh, [
        { geometry: new BoxGeometry(), error: 1 },
        { geometry: new BoxGeometry(), error: 2 },
      ]);
      lod.levels[1]!.distance = 12;
      lod.levels[2]!.distance = 30;
      return lod;
    };
    /** What each level draws: instance color, opacity and fade mode per slot, sorted. */
    const drawn = (lod: InstancedLod): string[][] =>
      lod.levels.map((level) => {
        const mesh = level.object;
        const fade = mesh.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE);
        const rows: string[] = [];
        for (let j = 0; j < (mesh.visible ? mesh.count : 0); j++) {
          const m = new Matrix4().fromArray(mesh.instanceMatrix.array, j * 16);
          const p = new Vector3().setFromMatrixPosition(m);
          const c = mesh.instanceColor!.array[j * 3]!.toFixed(4);
          rows.push(`${p.x},${p.z},${c},${fade.getX(j).toFixed(4)},${fade.getY(j)}`);
        }
        return rows.sort();
      });
    /** Selects every instance again and rewrites every slot on the next update. */
    const forceAll = (lod: InstancedLod): void => {
      Object.assign(lod, { reference: null, needsRebuild: true });
    };

    it.each([
      ['without fades', 0, false],
      ['with fades', 0.5, false],
      ['with frustum culling', 0.5, true],
    ])('draws the same as selecting every instance each frame (%s)', (_, duration, culling) => {
      const lod = grid();
      const reference = grid();
      for (const l of [lod, reference]) {
        l.fadeDuration = duration;
        l.frustumCulling = culling;
      }
      const camera = new PerspectiveCamera(60, 1, 0.1, 1000);
      // Back and forth along the grid, turning, at changing speeds (and once still).
      for (let f = 0; f < 240; f++) {
        const t = f < 120 ? f : 240 - f;
        camera.position.set(t * 0.6 * (1 + Math.sin(f / 9) * 0.5), 2, 45 + Math.sin(f / 13) * 20);
        if (f === 100) camera.position.copy(camera.position);
        camera.rotation.y = Math.sin(f / 20);
        camera.updateMatrixWorld();
        forceAll(reference);
        lod.update(camera, f / 30);
        reference.update(camera, f / 30);
        expect(drawn(lod)).toEqual(drawn(reference));
        expect(lod.fadingCount).toBe(reference.fadingCount);
        expect(lod.culledCount).toBe(reference.culledCount);
      }
      // Only some of the frames selected every instance.
      expect((lod as unknown as { nearRange: number }).nearRange).toBeGreaterThan(0);
    });

    it('checks only the instances near a switch between full selections', () => {
      const lod = grid();
      lod.fadeDuration = 0;
      const camera = createCamera(0);
      camera.position.set(0, 2, 45);
      for (let f = 0; f < 10; f++) {
        camera.position.x = f * 0.2;
        camera.updateMatrixWorld();
        lod.update(camera, f);
      }
      const near = (lod as unknown as { nearCount: number }).nearCount;
      expect(near).toBeGreaterThan(0);
      expect(near).toBeLessThan(900 / 2);
    });
  });

  describe('frustumCulling', () => {
    /** A camera at (x, 0, z) looking along -z (or +z with `away`). */
    const view = (x: number, z: number, away = false): PerspectiveCamera => {
      const camera = new PerspectiveCamera(50, 1, 0.1, 10000);
      camera.position.set(x, 0, z);
      if (away) camera.rotation.y = Math.PI;
      camera.updateMatrixWorld();
      return camera;
    };
    const drawn = (lod: InstancedLod): number => levelCounts(lod).reduce((a, b) => a + b, 0);

    it('is off by default and draws only the instances in view when on', () => {
      const { lod } = build();
      lod.fadeDuration = 0;
      expect(lod.frustumCulling).toBe(false);
      // From (0, 0, 5) only the instance at x = 0 is in view.
      lod.update(createCamera(0), 0);
      expect(drawn(lod)).toBe(5);
      lod.frustumCulling = true;
      lod.update(createCamera(0), 1);
      expect(drawn(lod)).toBe(1);
      expect(lod.culledCount).toBe(4);
      expect(lod.levels[0]!.object.count).toBe(1);
      // Levels are still selected for culled instances.
      expect(lod.getLevelAt(4)).toBe(2);
      lod.frustumCulling = false;
      lod.update(createCamera(0), 2);
      expect(drawn(lod)).toBe(5);
      expect(lod.culledCount).toBe(0);
    });

    it('rewrites the instances only when a culled instance comes into view', () => {
      const { lod } = build();
      lod.fadeDuration = 0;
      lod.frustumCulling = true;
      const camera = createCamera(0);
      lod.update(camera, 0);
      const matrices = lod.levels[0]!.object.instanceMatrix;
      const version = matrices.version;
      // Turning a little (less than the margin) changes nothing.
      camera.rotation.y = 0.1;
      camera.updateMatrixWorld();
      lod.update(camera, 1);
      expect(matrices.version).toBe(version);
      // Looking at the instance at x = 10 draws it.
      camera.lookAt(10, 0, 0);
      camera.updateMatrixWorld();
      lod.update(camera, 2);
      expect(lod.levels[0]!.object.instanceMatrix.version).toBeGreaterThan(version);
      expect(drawn(lod)).toBeGreaterThanOrEqual(2);
    });

    it('culls again when the instances move under the same camera', () => {
      const { lod } = build();
      lod.fadeDuration = 0;
      lod.frustumCulling = true;
      const camera = createCamera(0);
      lod.update(camera, 0);
      expect(drawn(lod)).toBe(1);
      // Move the instance at x = 10 in front of the camera.
      const matrix = new Matrix4();
      lod.source.getMatrixAt(1, matrix);
      matrix.setPosition(0, 0, -5);
      lod.source.setMatrixAt(1, matrix);
      lod.source.instanceMatrix.needsUpdate = true;
      lod.update(camera, 1);
      expect(drawn(lod)).toBe(2);
      expect(lod.culledCount).toBe(3);
    });

    it('includes instances within the margin', () => {
      const { lod } = build();
      lod.fadeDuration = 0;
      lod.frustumCulling = true;
      // From (-10, 0, 5) the instance at x = 0 is just outside the view (25 degrees each side).
      lod.cullingMargin = 0;
      lod.update(createCamera(-10), 0);
      expect(drawn(lod)).toBe(0);
      lod.cullingMargin = 0.6;
      lod.update(createCamera(-10), 1);
      expect(drawn(lod)).toBe(1);
    });

    it('switches culled instances without a fade and ends the fades of culled instances', () => {
      const { lod } = build();
      lod.fadeDuration = 1;
      lod.frustumCulling = true;
      lod.levels[1]!.distance = 1000;
      lod.levels[2]!.distance = 2000;
      // From (20, 0, 60) all instances are in view at level 0.
      lod.update(view(20, 60), 0);
      lod.update(view(20, 60), 10);
      expect(drawn(lod)).toBe(5);
      expect(lod.levels[0]!.object.count).toBe(5);

      // Far away (level 1) and in view: they fade.
      lod.update(view(20, 1500), 10);
      lod.update(view(20, 1500), 10.5);
      expect(lod.fadingCount).toBe(5);
      expect(drawn(lod)).toBe(10);
      // Turning away culls them: the fades end.
      lod.update(view(20, 1500, true), 10.6);
      expect(lod.isFading).toBe(false);
      expect(drawn(lod)).toBe(0);
      for (const level of lod.levels) expect(level.object.material).toBe(lod.source.material);
      // Farther away (level 2) while culled: no fade.
      lod.update(view(20, 3000, true), 10.7);
      expect(lod.isFading).toBe(false);
      expect([0, 1, 2, 3, 4].map((i) => lod.getLevelAt(i))).toEqual([2, 2, 2, 2, 2]);
      // Back in view: drawn at their level without a fade.
      lod.update(view(20, 3000), 10.8);
      expect(lod.isFading).toBe(false);
      expect(levelCounts(lod)).toEqual([0, 0, 5]);
      const fade = lod.levels[2]!.object.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE);
      for (let j = 0; j < 5; j++) expect(fade.getX(j)).toBe(1);
    });

    it('is copied by clone', () => {
      const { lod } = build();
      lod.frustumCulling = true;
      lod.cullingMargin = 0.3;
      const copy = lod.clone();
      expect(copy.frustumCulling).toBe(true);
      expect(copy.cullingMargin).toBe(0.3);
    });
  });

  it('raycasts the source instances', () => {
    const { root, lod } = build();
    root.updateMatrixWorld();
    const raycaster = new Raycaster(new Vector3(40, 0, 10), new Vector3(0, 0, -1));
    const hits = raycaster.intersectObject(root, true);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.object).toBe(lod);
    expect(hits[0]!.instanceId).toBe(4);
  });

  it('clones', () => {
    const { lod } = build();
    const copy = lod.clone();
    expect(copy).toBeInstanceOf(InstancedLod);
    expect(copy.levels).toHaveLength(3);
    expect(copy.levelErrors).toEqual(lod.levelErrors);
    expect(copy.source).not.toBe(lod.source);
    copy.update(createCamera(0), 0);
    expect(levelCounts(copy).reduce((a, b) => a + b, 0)).toBe(5);
  });

  it('gives the same result with buildLodAsync and through saved data', async () => {
    const createRoot = (): Group => new Group().add(createInstanced());
    const sync = buildLod(createRoot(), { ratios: [0.25] });
    const pool = new SimplifyWorkerPool({ createWorker: () => new FakeWorker(), size: 2 });
    const async = await buildLodAsync(createRoot(), { ratios: [0.25], pool });
    pool.dispose();
    const imported = await importLod(createRoot(), await exportLod(sync));
    const indexOf = (lod: InstancedLod): number[] => [
      ...(lod.levels[1]!.object.geometry.getIndex()!.array as Uint16Array),
    ];
    expect(indexOf(async.instancedLods[0]!)).toEqual(indexOf(sync.instancedLods[0]!));
    expect(indexOf(imported.instancedLods[0]!)).toEqual(indexOf(sync.instancedLods[0]!));
    expect(sync.stats.originalTriangles).toBe(5 * 64 * 32 * 2 - 2 * 64 * 5);
  });
});

describe('InstancedLod defaults', () => {
  it('uses default thresholds and hysteresis before updateLodThresholds', () => {
    const source = new InstancedMesh(new SphereGeometry(), new MeshStandardMaterial(), 2);
    const lod = new InstancedLod(source, [{ geometry: new SphereGeometry(1, 8, 4), error: 0.1 }]);
    const k = distanceFactor({ fov: 50, viewportHeight: 1080, pixelError: 2 });
    expect(lod.levels.map((l) => l.distance)).toEqual([0, 0.1 * k]);
    expect(lod.levels.map((l) => l.hysteresis)).toEqual([0.1, 0.1]);
    lod.dispose();
  });
});
