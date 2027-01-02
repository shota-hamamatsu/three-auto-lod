import type { WebGLRenderTarget } from 'three';
import {
  BackSide,
  BoxGeometry,
  DirectionalLight,
  Fog,
  FrontSide,
  type FogExp2,
  InstancedMesh,
  Mesh,
  MeshDepthMaterial,
  MeshDistanceMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  PointLight,
  Scene,
  Texture,
  VSMShadowMap,
  type Material,
  type Object3D,
} from 'three';
import { describe, expect, it } from 'vitest';
import { AutoLod } from '../../src/lod/AutoLod.js';
import { updateLodThresholds } from '../../src/lod/screenSpaceError.js';
import { InstancedLod } from '../../src/lod/InstancedLod.js';
import { FADE_STEPS, fadeMaterialCache } from '../../src/render/crossFade.js';
import { isFadeSource, precompileFade } from '../../src/render/precompileFade.js';

const CLONES_PER_MATERIAL = 2 * (FADE_STEPS - 1);
const isFaded = (material: Material): boolean => material.name.endsWith('(fade)');

interface Compiled {
  material: Material;
  mesh: Mesh;
  /** Scene that provided lights, fog and environment. */
  target: Scene | null;
  /** Whether a render target was bound (as in the shadow pass). */
  offscreen: boolean;
}

/** Records the materials of all meshes it is asked to compile (like `renderer.compile`). */
class FakeCompiler {
  compiled: Compiled[] = [];
  shadowMap: { enabled: boolean; type?: number | undefined } = { enabled: false };
  private target: WebGLRenderTarget | null = null;
  compile(objects: Object3D, _camera: unknown, target: Scene | null = null): void {
    objects.traverse((object) => {
      if (!(object instanceof Mesh)) return;
      const mesh = object as Mesh;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of materials) {
        this.compiled.push({ material, mesh, target, offscreen: this.target !== null });
      }
    });
  }
  compileAsync(objects: Object3D, camera: unknown, target: Scene | null = null): Promise<Object3D> {
    this.compile(objects, camera, target);
    return Promise.resolve(objects);
  }
  getRenderTarget(): WebGLRenderTarget | null {
    return this.target;
  }
  setRenderTarget(target: WebGLRenderTarget | null): void {
    this.target = target;
  }
  get clones(): Compiled[] {
    return this.compiled.filter((c) => isFaded(c.material) && !c.offscreen);
  }
  get shadowClones(): Compiled[] {
    return this.compiled.filter((c) => isFaded(c.material) && c.offscreen);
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
  it('leaves out materials that no group of the geometry uses', async () => {
    const { scene, lod } = createScene();
    const [used, unused] = [new MeshStandardMaterial(), new MeshStandardMaterial()];
    const geometry = new BoxGeometry();
    geometry.clearGroups();
    geometry.addGroup(0, 36, 0);
    lod.addErrorLevel(new Mesh(geometry, [used, unused]), 0.1);
    const compiler = new FakeCompiler();
    await precompileFade(compiler, scene, new PerspectiveCamera());
    const sources = compiler.compiled.map((c) => fadeMaterialCache.sourceOf(c.material));
    expect(sources).toContain(used);
    expect(sources).not.toContain(unused);
  });

  it('compiles hidden and out-of-view meshes (WebGPURenderer skips what it would not draw)', async () => {
    const { scene, lod, material } = createScene();
    const source = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 2);
    const instanced = new InstancedLod(source, [{ geometry: new BoxGeometry(), error: 0.01 }]);
    scene.add(instanced);
    const meshes = [...lod.levels, ...instanced.levels].map((l) => l.object);
    for (const mesh of meshes) mesh.visible = false;
    const culled = meshes.map((m) => m.frustumCulled);

    const compiler = new FakeCompiler();
    await precompileFade(compiler, scene, new PerspectiveCamera());
    expect(compiler.compiled.some((c) => c.material === material)).toBe(true);
    expect(compiler.compiled.some((c) => c.mesh instanceof InstancedMesh)).toBe(true);
    expect(compiler.compiled.every((c) => c.mesh.visible && !c.mesh.frustumCulled)).toBe(true);
    // The meshes themselves are left as they were.
    expect(meshes.every((m) => !m.visible)).toBe(true);
    expect(meshes.map((m) => m.frustumCulled)).toEqual(culled);
  });

  it('compiles every fade clone once per material and vertex layout', async () => {
    const { scene, lod, plain, material } = createScene();
    // A level with another vertex layout is a separate variant.
    const noUv = new BoxGeometry().deleteAttribute('uv');
    lod.addErrorLevel(new Mesh(noUv, material), 0.1);
    expect(isFadeSource(lod)).toBe(true);
    expect(isFadeSource(plain)).toBe(false);

    const compiler = new FakeCompiler();
    const result = await precompileFade(compiler, scene, new PerspectiveCamera());
    expect(result).toEqual({
      variants: 2,
      materials: 2 * CLONES_PER_MATERIAL,
      baseMaterials: 2,
      shadowMaterials: 0,
      baseShadowMaterials: 0,
    });
    const clones = compiler.clones;
    expect(new Set(clones.map((c) => c.material))).toEqual(
      new Set(fadeMaterialCache.all(material)),
    );
    expect(clones.filter((c) => c.mesh.geometry === noUv)).toHaveLength(CLONES_PER_MATERIAL);
    // Only the temporary meshes are compiled, with the scene's lights; the scene is unchanged.
    expect(compiler.compiled.every((c) => c.target === scene)).toBe(true);
    expect(compiler.compiled.some((c) => c.material === plain.material)).toBe(false);
    expect(scene.children).toHaveLength(2);
    expect(lod.levels.every((l) => (l.object as Mesh).material === material)).toBe(true);
  });

  it('also compiles the own material of each variant (levels not drawn yet)', async () => {
    const { scene, lod, material } = createScene();
    const coarse = new MeshStandardMaterial({ name: 'coarse' });
    lod.addErrorLevel(new Mesh(new BoxGeometry().deleteAttribute('uv'), coarse), 0.1);
    const compiler = new FakeCompiler();
    await precompileFade(compiler, scene, new PerspectiveCamera());
    const own = compiler.compiled.filter((c) => !isFaded(c.material) && !c.offscreen);
    expect(own.map((c) => c.material)).toEqual([material, coarse]);
    expect(own.every((c) => c.target === scene && c.mesh.parent?.parent == null)).toBe(true);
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
    expect(scene.children).toHaveLength(2);
  });

  describe('shadow-pass materials', () => {
    function shadowScene(light: DirectionalLight | PointLight) {
      const { scene, lod, material } = createScene();
      light.castShadow = true;
      scene.add(light);
      for (const level of lod.levels) level.object.castShadow = true;
      const compiler = new FakeCompiler();
      compiler.shadowMap.enabled = true;
      return { scene, lod, material, compiler };
    }

    it('compiles dithering depth materials offscreen, with lights but without fog', async () => {
      const { scene, compiler } = shadowScene(new DirectionalLight());
      scene.fog = new Fog(0xffffff);
      const fogs: (Fog | FogExp2 | null)[] = [];
      const compile = compiler.compile.bind(compiler);
      compiler.compile = (objects, camera, target = null) => {
        if (compiler.getRenderTarget()) fogs.push(target?.fog ?? null);
        compile(objects, camera, target);
      };
      const result = await precompileFade(compiler, scene, new PerspectiveCamera());
      expect(result.shadowMaterials).toBe(CLONES_PER_MATERIAL);
      const shadow = compiler.shadowClones;
      expect(new Set(shadow.map((c) => c.material))).toEqual(
        new Set(fadeMaterialCache.allShadow('depth', null)),
      );
      expect(shadow.every((c) => c.target === scene)).toBe(true); // lights of the scene
      expect(fogs).toEqual([null]); // but no fog, like the shadow pass
      expect(scene.fog).toBeInstanceOf(Fog); // restored
      expect(compiler.getRenderTarget()).toBeNull(); // restored
    });

    it('compiles the plain shadow materials three.js draws non-fading shadows with', async () => {
      const { scene, lod, compiler } = shadowScene(new DirectionalLight());
      const textured = new MeshStandardMaterial({ map: new Texture() });
      lod.addErrorLevel(
        Object.assign(new Mesh(new BoxGeometry(), textured), { castShadow: true }),
        0.1,
      );
      const result = await precompileFade(compiler, scene, new PerspectiveCamera());
      const plain = compiler.compiled.filter((c) => c.offscreen && !isFaded(c.material));
      // One per shadow state: without a map and with one (three copies `map` into its material).
      expect(result.baseShadowMaterials).toBe(2);
      expect(plain).toHaveLength(2);
      expect(plain.every((c) => c.material instanceof MeshDepthMaterial)).toBe(true);
      expect(plain.every((c) => c.material.side === BackSide)).toBe(true);
      // The compiled programs stay with the cached materials, which keep no textures.
      expect(plain.every((c) => (c.material as MeshDepthMaterial).map === null)).toBe(true);

      // Shared by later calls and other scenes in the same state.
      const again = new FakeCompiler();
      again.shadowMap.enabled = true;
      await precompileFade(again, scene, new PerspectiveCamera());
      const plainAgain = again.compiled.filter((c) => c.offscreen && !isFaded(c.material));
      expect(new Set(plainAgain.map((c) => c.material))).toEqual(
        new Set(plain.map((c) => c.material)),
      );
    });

    it('uses distance materials for point lights and nothing without shadows', async () => {
      const point = shadowScene(new PointLight());
      await precompileFade(point.compiler, point.scene, new PerspectiveCamera());
      expect(new Set(point.compiler.shadowClones.map((c) => c.material))).toEqual(
        new Set(fadeMaterialCache.allShadow('distance', null)),
      );

      const off = shadowScene(new DirectionalLight());
      off.compiler.shadowMap.enabled = false;
      expect(
        (await precompileFade(off.compiler, off.scene, new PerspectiveCamera())).shadowMaterials,
      ).toBe(0);
    });

    it('gives alpha-tested materials their own depth materials with copied state', async () => {
      const { scene, lod, compiler } = shadowScene(new DirectionalLight());
      const cutout = new MeshStandardMaterial({ map: new Texture(), alphaTest: 0.5 });
      lod.addErrorLevel(
        Object.assign(new Mesh(new BoxGeometry(), cutout), { castShadow: true }),
        0.1,
      );
      await precompileFade(compiler, scene, new PerspectiveCamera());
      const own = new Set(fadeMaterialCache.allShadow('depth', cutout));
      const compiled = compiler.shadowClones.filter((c) => own.has(c.material));
      expect(compiled).toHaveLength(CLONES_PER_MATERIAL);
      const sample = compiled[0]!.material as Material & { map: Texture | null };
      expect(sample.map).toBe(cutout.map);
      expect(sample.alphaTest).toBe(0.5);
    });

    it('copies the mesh material state into fade clones of a custom depth material', async () => {
      const { scene, lod, material, compiler } = shadowScene(new DirectionalLight());
      // three.js overwrites side and alphaTest of custom shadow materials before drawing.
      const custom = new MeshDepthMaterial({ alphaTest: 0.5 });
      for (const level of lod.levels) (level.object as Mesh).customDepthMaterial = custom;
      await precompileFade(compiler, scene, new PerspectiveCamera());
      const own = new Set(fadeMaterialCache.all(custom));
      const compiled = compiler.shadowClones.filter((c) => own.has(c.material));
      expect(compiled).toHaveLength(CLONES_PER_MATERIAL);
      expect(compiled.every((c) => c.material.side === BackSide)).toBe(true);
      expect(compiled.every((c) => c.material.alphaTest === material.alphaTest)).toBe(true);
      // The user's own custom material is compiled as it is.
      expect(custom.alphaTest).toBe(0.5);
      expect(custom.side).toBe(FrontSide);
    });

    it('follows VSMShadowMap: unflipped side, receivers too, no point lights', async () => {
      const { scene, lod, compiler } = shadowScene(new DirectionalLight());
      scene.add(Object.assign(new PointLight(), { castShadow: true }));
      compiler.shadowMap.type = VSMShadowMap;
      // A level that only receives shadows is drawn into the VSM shadow map too (another vertex
      // layout, so that it is a variant of its own).
      const receiver = new MeshStandardMaterial();
      lod.addErrorLevel(
        Object.assign(new Mesh(new BoxGeometry().deleteAttribute('uv'), receiver), {
          receiveShadow: true,
        }),
        0.1,
      );
      await precompileFade(compiler, scene, new PerspectiveCamera());
      const shadow = compiler.shadowClones;
      expect(shadow.length).toBeGreaterThan(0);
      expect(shadow.every((c) => c.material instanceof MeshDepthMaterial)).toBe(true);
      expect(shadow.every((c) => c.material.side === FrontSide)).toBe(true);
      expect(
        shadow.some(
          (c) => c.mesh.material === c.material && c.mesh.receiveShadow && !c.mesh.castShadow,
        ),
      ).toBe(true);

      compiler.shadowMap.type = undefined; // PCF: flipped, receivers skipped
      compiler.compiled = [];
      await precompileFade(compiler, scene, new PerspectiveCamera());
      expect(compiler.shadowClones.some((c) => c.material instanceof MeshDistanceMaterial)).toBe(
        true,
      );
      expect(
        compiler.shadowClones
          .filter((c) => c.material instanceof MeshDepthMaterial)
          .every((c) => c.material.side === BackSide),
      ).toBe(true);
      expect(compiler.shadowClones.some((c) => c.mesh.receiveShadow && !c.mesh.castShadow)).toBe(
        false,
      );
    });
  });
});

describe('precompileFade with InstancedLod', () => {
  it('compiles one instanced clone per material, and its shadow material', async () => {
    const material = new MeshStandardMaterial();
    const source = new InstancedMesh(new BoxGeometry(), material, 3);
    source.castShadow = true;
    const lod = new InstancedLod(source, [{ geometry: new BoxGeometry(), error: 0.1 }]);
    const scene = new Scene().add(lod);
    const light = new DirectionalLight();
    light.castShadow = true;
    scene.add(light);
    const compiler = new FakeCompiler();
    compiler.shadowMap = { enabled: true };
    const result = await precompileFade(compiler, scene, new PerspectiveCamera());
    expect(result.variants).toBe(1);
    expect(compiler.clones.map((c) => c.material)).toEqual([
      fadeMaterialCache.clone(material, 'instanced'),
    ]);
    expect((compiler.clones[0]!.mesh as InstancedMesh).isInstancedMesh).toBe(true);
    expect(compiler.shadowClones.map((c) => c.material)).toEqual([
      fadeMaterialCache.shadowClone('depth', material, 'instanced'),
    ]);
  });

  it('skips shadow materials on WebGPURenderer', async () => {
    const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial());
    mesh.castShadow = true;
    const lod = new AutoLod().addErrorLevel(mesh, 0).addErrorLevel(mesh.clone(), 0.1);
    const scene = new Scene().add(lod);
    const light = new DirectionalLight();
    light.castShadow = true;
    scene.add(light);
    const compiler = Object.assign(new FakeCompiler(), { isWebGPURenderer: true });
    compiler.shadowMap = { enabled: true };
    const result = await precompileFade(compiler, scene, new PerspectiveCamera());
    expect(result.materials).toBe(CLONES_PER_MATERIAL);
    expect(result.shadowMaterials).toBe(0);
  });
});
