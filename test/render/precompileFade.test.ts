import {
  BoxGeometry,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  type Material,
  type Object3D,
} from 'three';
import { describe, expect, it } from 'vitest';
import { AutoLod, updateLodThresholds } from '../../src/lod/AutoLod.js';
import { FADE_STEPS, fadeMaterialCache } from '../../src/render/crossFade.js';
import { isFadeSource, precompileFade } from '../../src/render/precompileFade.js';

const CLONES_PER_MATERIAL = 2 * (FADE_STEPS - 1);
const isFaded = (material: Material): boolean => material.name.endsWith('(fade)');

/** Records the materials of all meshes in the scene at compile time (like `renderer.compile`). */
class FakeCompiler {
  compiled: { material: Material; mesh: Mesh }[] = [];
  compile(scene: Object3D): void {
    scene.traverse((object) => {
      if (!(object instanceof Mesh)) return;
      const mesh = object as Mesh;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of materials) this.compiled.push({ material, mesh });
    });
  }
  compileAsync(scene: Object3D): Promise<Object3D> {
    this.compile(scene);
    return Promise.resolve(scene);
  }
  get clones(): { material: Material; mesh: Mesh }[] {
    return this.compiled.filter((c) => isFaded(c.material));
  }
}

function createScene() {
  const scene = new Scene();
  const material = new MeshStandardMaterial();
  const lod = new AutoLod()
    .addErrorLevel(new Mesh(new BoxGeometry(), material), 0)
    .addErrorLevel(new Mesh(new BoxGeometry(), material), 0.01);
  const plain = new Mesh(new BoxGeometry(), new MeshStandardMaterial());
  scene.add(lod, plain);
  return { scene, lod, plain, material };
}

describe('precompileFade', () => {
  it('compiles every fade clone once per material and vertex layout', async () => {
    const { scene, lod, plain, material } = createScene();
    // A level with another vertex layout is a separate variant.
    const noUv = new BoxGeometry().deleteAttribute('uv');
    lod.addErrorLevel(new Mesh(noUv, material), 0.1);
    expect(isFadeSource(lod)).toBe(true);
    expect(isFadeSource(plain)).toBe(false);

    const compiler = new FakeCompiler();
    const result = await precompileFade(compiler, scene, new PerspectiveCamera());
    expect(result).toEqual({ variants: 2, materials: 2 * CLONES_PER_MATERIAL });
    const clones = compiler.clones;
    expect(new Set(clones.map((c) => c.material))).toEqual(
      new Set(fadeMaterialCache.all(material)),
    );
    expect(clones.filter((c) => c.mesh.geometry === noUv)).toHaveLength(CLONES_PER_MATERIAL);
    // The scene's own materials are compiled too; the temporary meshes are gone afterwards.
    expect(compiler.compiled.some((c) => c.material === plain.material)).toBe(true);
    expect(scene.getObjectByName('fade-precompile')).toBeUndefined();
    expect(lod.levels.every((l) => (l.object as Mesh).material === material)).toBe(true);
  });

  it('uses the precompiled clones when the LoD fades', async () => {
    const { scene, lod, material } = createScene();
    const compiler = new FakeCompiler();
    await precompileFade(compiler, scene, new PerspectiveCamera());
    const compiled = new Set(compiler.clones.map((c) => c.material));

    const camera = new PerspectiveCamera(50, 1, 0.1, 1e6);
    updateLodThresholds(lod, camera, 800, 1);
    lod.fadeDuration = 1;
    const at = (distance: number, time: number): void => {
      camera.position.set(0, 0, distance);
      camera.updateMatrixWorld();
      lod.update(camera, time);
    };
    const d1 = lod.levels[1]!.distance;
    at(d1 * 2, 0); // level 1
    at(d1 * 0.5, 0.3); // fading to level 0
    for (const level of lod.levels) {
      const shown = (level.object as Mesh).material as Material;
      expect(shown).not.toBe(material);
      expect(compiled.has(shown)).toBe(true);
    }
  });

  it('stages the own materials of meshes that are fading', async () => {
    const { scene, lod, material } = createScene();
    lod.fadeDuration = 1;
    const camera = new PerspectiveCamera(50, 1, 0.1, 1e6);
    updateLodThresholds(lod, camera, 800, 1);
    camera.updateMatrixWorld();
    lod.update(camera, 0);
    camera.position.set(0, 0, lod.levels[1]!.distance * 2);
    camera.updateMatrixWorld();
    lod.update(camera, 0.5);
    expect(lod.isFading).toBe(true);

    const result = await precompileFade(new FakeCompiler(), scene, camera);
    expect(result.variants).toBe(1);
    expect(fadeMaterialCache.sourceOf((lod.levels[0]!.object as Mesh).material as Material)).toBe(
      material,
    );
  });

  it('falls back to compile and removes the temporary meshes when compiling throws', async () => {
    const { scene, lod } = createScene();
    const sync = { compile: (): void => undefined };
    const result = await precompileFade(sync, scene, new PerspectiveCamera(), [lod]);
    expect(result.variants).toBe(1);

    const failing = {
      compile: (): never => {
        throw new Error('boom');
      },
    };
    await expect(precompileFade(failing, scene, new PerspectiveCamera(), [lod])).rejects.toThrow(
      'boom',
    );
    expect(scene.getObjectByName('fade-precompile')).toBeUndefined();
  });
});
