import {
  Group,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  SphereGeometry,
  type Material,
  type Vector2,
} from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildHlod } from '../../src/hlod/buildHlod.js';
import { FADE_UNIFORM, FadeMaterials, injectFade } from '../../src/hlod/crossFade.js';
import type { Hlod } from '../../src/hlod/Hlod.js';
import { initSimplifier } from '../../src/simplify/simplifyCore.js';
import { SimplifyWorkerPool } from '../../src/worker/SimplifyWorkerPool.js';
import { FakeWorker } from '../helpers/FakeWorker.js';

beforeAll(async () => {
  await initSimplifier();
});

/** Runs a material's onBeforeCompile on a minimal shader and returns the result. */
function compile(
  material: Material,
  fragmentShader = 'void main() {\n  gl_FragColor = vec4(1.0);\n}',
) {
  const shader = {
    uniforms: {} as Record<string, { value: unknown }>,
    vertexShader: '',
    fragmentShader,
  };
  material.onBeforeCompile(shader as never, null as never);
  return shader;
}

describe('injectFade', () => {
  it('declares the uniform and discards at the start of main', () => {
    const out = injectFade('#define X\nvoid main() {\n  gl_FragColor = vec4(1.0);\n}');
    expect(out.startsWith(`uniform vec2 ${FADE_UNIFORM};`)).toBe(true);
    expect(out.indexOf('discard')).toBeGreaterThan(out.indexOf('void main() {'));
    expect(out.indexOf('discard')).toBeLessThan(out.indexOf('gl_FragColor'));
  });

  it('leaves shaders without main untouched', () => {
    expect(injectFade('float f() { return 1.0; }')).toBe('float f() { return 1.0; }');
  });
});

describe('FadeMaterials', () => {
  it('swaps in dithering clones and restores the original materials', () => {
    const fade = new FadeMaterials();
    const material = new MeshStandardMaterial({ color: '#ff0000' });
    const mesh = new Mesh(new SphereGeometry(), material);

    fade.apply(mesh, 0.25, 'in');
    const clone = mesh.material;
    expect(clone).not.toBe(material);
    expect(clone.color.getHexString()).toBe('ff0000');
    expect(fade.isFading(mesh)).toBe(true);

    const shader = compile(clone);
    expect(shader.fragmentShader).toContain('discard');
    const uniform = shader.uniforms[FADE_UNIFORM] as { value: Vector2 };
    expect(uniform.value.toArray()).toEqual([0.25, 1]);
    expect(clone.customProgramCacheKey()).not.toBe(material.customProgramCacheKey());

    fade.apply(mesh, 0.75, 'out');
    expect(mesh.material).toBe(clone); // reused
    expect(uniform.value.toArray()).toEqual([0.75, 0]);

    fade.restore(mesh);
    expect(mesh.material).toBe(material);
    expect(fade.isFading(mesh)).toBe(false);
    // The original material is untouched.
    expect(compile(material).fragmentShader).not.toContain('discard');
  });

  it('handles material arrays and chains an existing onBeforeCompile', () => {
    const fade = new FadeMaterials();
    const custom = new MeshStandardMaterial();
    custom.onBeforeCompile = (shader) => {
      shader.fragmentShader = '// custom\n' + shader.fragmentShader;
    };
    const plain = new MeshStandardMaterial();
    const mesh = new Mesh(new SphereGeometry(), [custom, plain]);
    fade.apply(mesh, 0.5, 'in');
    const clones = mesh.material as Material[];
    expect(clones).toHaveLength(2);
    expect(clones[0]).not.toBe(custom);
    const out = compile(clones[0]!).fragmentShader;
    expect(out).toContain('// custom');
    expect(out).toContain('discard');
    fade.dispose();
    expect(mesh.material).toEqual([custom, plain]);
  });
});

describe('Hlod cross-fade', () => {
  async function buildScene(): Promise<Hlod> {
    const root = new Group();
    const material = new MeshStandardMaterial();
    const geometry = new SphereGeometry(1, 24, 12);
    for (let i = 0; i < 4; i++) {
      const mesh = new Mesh(geometry, material);
      mesh.position.set(i * 4, 0, 0);
      root.add(mesh);
    }
    const pool = new SimplifyWorkerPool({ size: 1, createWorker: () => new FakeWorker() });
    const { hlod } = await buildHlod(root, { pool, maxMeshesPerLeaf: 4 }); // a single leaf
    pool.dispose();
    return hlod;
  }

  const camera = new PerspectiveCamera(50, 1, 0.01, 1e6);
  const look = (distance: number): void => {
    camera.position.set(6, 0, distance);
    camera.lookAt(6, 0, 0);
    camera.updateMatrixWorld();
  };
  const isFaded = (mesh: Mesh): boolean => {
    const material = mesh.material;
    return (Array.isArray(material) ? material : [material]).some((m) => m.name.endsWith('(fade)'));
  };

  it('switches instantly on the first update, then cross-fades over fadeDuration', async () => {
    const hlod = await buildScene();
    hlod.fadeDuration = 1;
    const proxy = hlod.root.proxy!;
    const originals = hlod.root.originals;

    look(100000); // far: proxy
    hlod.update(camera, 800, 10);
    expect(proxy.visible).toBe(true);
    expect(isFaded(proxy)).toBe(false);
    expect(originals.every((m) => !m.visible)).toBe(true);

    look(3); // near: originals
    hlod.update(camera, 800, 10.5);
    expect(hlod.selection.fading).toBe(5);
    expect(proxy.visible).toBe(true);
    expect(isFaded(proxy)).toBe(true);
    expect(originals.every((m) => m.visible && isFaded(m))).toBe(true);

    hlod.update(camera, 800, 11.1);
    expect(proxy.visible).toBe(false);
    expect(isFaded(proxy)).toBe(false);
    expect(originals.every((m) => m.visible && !isFaded(m))).toBe(true);
    expect(hlod.selection.fading).toBe(0);
  });

  it('keeps settled meshes visible over repeated updates', async () => {
    for (const fadeDuration of [0, 1]) {
      const hlod = await buildScene();
      hlod.fadeDuration = fadeDuration;
      const proxy = hlod.root.proxy!;
      look(100000);
      for (const time of [0, 0.5, 5, 10, 10.01]) {
        hlod.update(camera, 800, time);
        expect(proxy.visible).toBe(true);
        expect(isFaded(proxy)).toBe(false);
        expect(hlod.selection.fading).toBe(0);
      }
      look(3);
      for (const time of [20, 21.5, 30, 30.01]) hlod.update(camera, 800, time);
      expect(hlod.root.originals.every((m) => m.visible && !isFaded(m))).toBe(true);
      expect(proxy.visible).toBe(false);
    }
  });

  it('reverses a fade from its current opacity', async () => {
    const hlod = await buildScene();
    hlod.fadeDuration = 1;
    const proxy = hlod.root.proxy!;
    look(100000);
    hlod.update(camera, 800, 0);
    look(3);
    hlod.update(camera, 800, 0.25); // proxy at 0.75, originals at 0.25
    look(100000);
    hlod.update(camera, 800, 0.5); // back: proxy 1.0, originals 0.0
    expect(proxy.visible).toBe(true);
    expect(isFaded(proxy)).toBe(false);
    expect(hlod.root.originals.every((m) => !m.visible)).toBe(true);
  });

  it('switches instantly with fadeDuration 0 and restores materials on dispose', async () => {
    const hlod = await buildScene();
    hlod.fadeDuration = 0;
    look(100000);
    hlod.update(camera, 800, 0);
    look(3);
    hlod.update(camera, 800, 0.01);
    expect(hlod.root.proxy!.visible).toBe(false);
    expect(hlod.selection.fading).toBe(0);

    hlod.fadeDuration = 1;
    look(100000);
    hlod.update(camera, 800, 0.02);
    expect(hlod.root.originals.some(isFaded)).toBe(true);
    hlod.dispose();
    expect(hlod.root.originals.some(isFaded)).toBe(false);
  });
});
