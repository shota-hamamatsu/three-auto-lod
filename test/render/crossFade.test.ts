import {
  BackSide,
  FrontSide,
  Mesh,
  MeshDepthMaterial,
  MeshDistanceMaterial,
  MeshStandardMaterial,
  Plane,
  ShaderMaterial,
  SphereGeometry,
  Texture,
  Vector3,
  type Material,
  type Vector2,
} from 'three';
import { describe, expect, it } from 'vitest';
import {
  FADE_STEPS,
  FADE_UNIFORM,
  FadeMaterialCache,
  FadeMaterials,
  INSTANCED_FADE_ATTRIBUTE,
  copyShadowState,
  fadeLevel,
  injectFade,
  injectInstancedFadeFragment,
  injectInstancedFadeVertex,
  shadowVariantOf,
  type FadeSpec,
} from '../../src/render/crossFade.js';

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

describe('fadeLevel', () => {
  it('quantizes opacity to FADE_STEPS and keeps partly faded objects partly visible', () => {
    expect(fadeLevel(0.5, 'in')).toBe(FADE_STEPS / 2);
    expect(fadeLevel(0.001, 'in')).toBe(1);
    expect(fadeLevel(0.999, 'out')).toBe(FADE_STEPS - 1);
  });

  it('gives complementary levels to objects fading in at p and out at 1 - p', () => {
    for (let i = 1; i < 200; i++) {
      const p = i / 200;
      expect(fadeLevel(p, 'in') + fadeLevel(1 - p, 'out')).toBe(FADE_STEPS);
    }
  });
});

describe('FadeMaterialCache', () => {
  it('shares one clone per material, level and direction', () => {
    const cache = new FadeMaterialCache();
    const material = new MeshStandardMaterial({ color: '#ff0000' });
    const clones = cache.all(material);
    expect(clones).toHaveLength(2 * (FADE_STEPS - 1));
    expect(new Set(clones).size).toBe(clones.length);
    expect(cache.clone(material, { opacity: 0.5, mode: 'in' })).toBe(
      cache.clone(material, { opacity: 0.51, mode: 'in' }),
    );
    expect(cache.clone(material, { opacity: 0.5, mode: 'in' })).not.toBe(
      cache.clone(material, { opacity: 0.5, mode: 'out' }),
    );
    expect(cache.sourceOf(clones[3]!)).toBe(material);
    expect(cache.sourceOf(material)).toBe(material);
    // All clones share one program.
    expect(new Set(clones.map((c) => c.customProgramCacheKey())).size).toBe(1);
  });

  it('disposes the clones of a material when it is disposed', () => {
    const cache = new FadeMaterialCache();
    const material = new MeshStandardMaterial();
    const clones = cache.all(material);
    let disposed = 0;
    for (const clone of clones) clone.addEventListener('dispose', () => disposed++);
    material.dispose();
    expect(disposed).toBe(clones.length);
    expect(cache.all(material)).not.toBe(clones);
  });

  it('shares the clipping planes of the source so moving them affects fading meshes', () => {
    const cache = new FadeMaterialCache();
    const plane = new Plane(new Vector3(1, 0, 0), 0);
    const material = new MeshStandardMaterial({ clippingPlanes: [plane] });
    const clones = [...cache.all(material), cache.clone(material, 'instanced')];
    for (const clone of clones) expect(clone.clippingPlanes).toBe(material.clippingPlanes);
    plane.constant = 2;
    expect(cache.clone(material, { opacity: 0.5, mode: 'in' }).clippingPlanes?.[0]?.constant).toBe(
      2,
    );
    // Materials without clipping keep none.
    expect(
      cache.clone(new MeshStandardMaterial(), { opacity: 0.5, mode: 'in' }).clippingPlanes,
    ).toBeNull();
  });

  it('follows later changes of the source material', () => {
    const cache = new FadeMaterialCache();
    const material = new MeshStandardMaterial({ color: 0xff0000 });
    const clone = cache.clone(material, { opacity: 0.5, mode: 'in' }) as MeshStandardMaterial;
    material.color.set(0x00ff00); // e.g. a hover highlight
    material.map = new Texture();
    const planes = [new Plane()];
    material.clippingPlanes = planes; // a new array, not only moved planes
    expect(clone.color.getHex()).toBe(0x00ff00);
    expect(clone.map).toBe(material.map);
    expect(clone.clippingPlanes).toBe(planes);
    // A program change of the source (needsUpdate) rebuilds the clone too, not the other way.
    const version = clone.version;
    material.needsUpdate = true;
    expect(clone.version).toBe(version + 1);
    const sourceVersion = material.version;
    clone.needsUpdate = true;
    expect(clone.version).toBe(version + 2);
    expect(material.version).toBe(sourceVersion);
  });

  it('gives each clone its own identity and events', () => {
    const cache = new FadeMaterialCache();
    const material = new MeshStandardMaterial();
    const clones = cache.all(material);
    const ids = new Set([material.id, ...clones.map((c) => c.id)]);
    expect(ids.size).toBe(clones.length + 1);
    expect(new Set([material.uuid, ...clones.map((c) => c.uuid)]).size).toBe(clones.length + 1);
    let cloneDisposed = 0;
    clones[0]!.addEventListener('dispose', () => cloneDisposed++);
    expect(material.hasEventListener('dispose', () => undefined)).toBe(false);
    clones[1]!.dispose(); // fires on the clone only
    expect(cloneDisposed).toBe(0);
    material.dispose(); // releases (disposes) every clone
    expect(cloneDisposed).toBe(1);
  });

  it('keeps the fade uniform of a ShaderMaterial clone out of the source', () => {
    const cache = new FadeMaterialCache();
    const material = new ShaderMaterial({ uniforms: { tint: { value: 1 } } });
    const clone = cache.clone(material, { opacity: 0.5, mode: 'in' }) as ShaderMaterial;
    const shader = { uniforms: clone.uniforms, vertexShader: '', fragmentShader: 'void main() {}' };
    clone.onBeforeCompile(shader as never, null as never);
    expect(FADE_UNIFORM in clone.uniforms).toBe(true);
    expect(FADE_UNIFORM in material.uniforms).toBe(false);
    expect(clone.uniforms.tint).toBe(material.uniforms.tint); // the same values
  });
});

describe('FadeMaterials', () => {
  it('swaps in dithering clones and restores the original materials', () => {
    const fade = new FadeMaterials(new FadeMaterialCache());
    const material = new MeshStandardMaterial({ color: '#ff0000' });
    const mesh = new Mesh(new SphereGeometry(), material);

    fade.apply(mesh, 0.25, 'in');
    const clone = mesh.material;
    expect(clone).not.toBe(material);
    expect(clone.color.getHexString()).toBe('ff0000');

    const shader = compile(clone);
    expect(shader.fragmentShader).toContain('discard');
    const uniform = shader.uniforms[FADE_UNIFORM] as { value: Vector2 };
    expect(uniform.value.toArray()).toEqual([0.25, 1]);
    expect(clone.customProgramCacheKey()).not.toBe(material.customProgramCacheKey());

    fade.apply(mesh, 0.75, 'out');
    expect(mesh.material).not.toBe(clone);
    const out = compile(mesh.material).uniforms[FADE_UNIFORM] as { value: Vector2 };
    expect(out.value.toArray()).toEqual([0.75, 0]);
    expect(uniform.value.toArray()).toEqual([0.25, 1]); // shared clones are never changed

    fade.restore(mesh);
    expect(mesh.material).toBe(material);
    fade.restore(mesh); // no-op once restored
    expect(mesh.material).toBe(material);
    // The original material is untouched.
    expect(compile(material).fragmentShader).not.toContain('discard');
  });

  it('shares clones between meshes', () => {
    const fade = new FadeMaterials(new FadeMaterialCache());
    const material = new MeshStandardMaterial();
    const [a, b] = [
      new Mesh(new SphereGeometry(), material),
      new Mesh(new SphereGeometry(), material),
    ];
    fade.apply(a, 0.5, 'in');
    fade.apply(b, 0.5, 'in');
    expect(a.material).toBe(b.material);
  });

  it('handles material arrays and chains an existing onBeforeCompile', () => {
    const fade = new FadeMaterials(new FadeMaterialCache());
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

  it('dithers shadows with stand-ins for the depth materials and restores them', () => {
    const cache = new FadeMaterialCache();
    const fade = new FadeMaterials(cache);
    const plain = new Mesh(new SphereGeometry(), new MeshStandardMaterial());
    fade.apply(plain, 0.25, 'in');
    expect(plain.customDepthMaterial).toBe(cache.allShadow('depth', null)[cloneOf(0.25, 'in')]);
    expect(plain.customDepthMaterial).toBeInstanceOf(MeshDepthMaterial);
    expect(plain.customDistanceMaterial).toBeInstanceOf(MeshDistanceMaterial);
    expect(compile(plain.customDepthMaterial!).fragmentShader).toContain('discard');
    fade.restore(plain);
    expect(plain.customDepthMaterial).toBeUndefined();
    expect(plain.customDistanceMaterial).toBeUndefined();

    // A mesh's own depth material is dithered itself and given back afterwards.
    const ownDepth = new MeshDepthMaterial();
    const custom = Object.assign(new Mesh(new SphereGeometry(), new MeshStandardMaterial()), {
      customDepthMaterial: ownDepth,
    });
    fade.apply(custom, 0.5, 'out');
    expect(cache.sourceOf(custom.customDepthMaterial)).toBe(ownDepth);
    fade.restore(custom);
    expect(custom.customDepthMaterial).toBe(ownDepth);
  });
});

describe('shadowVariantOf', () => {
  it('separates materials whose shadow needs its own program, like three.js', () => {
    expect(shadowVariantOf(new MeshStandardMaterial())).toBeNull();
    expect(shadowVariantOf(new MeshStandardMaterial({ map: new Texture() }))).toBeNull();
    const cutout = new MeshStandardMaterial({ map: new Texture(), alphaTest: 0.5 });
    expect(shadowVariantOf(cutout)).toBe(cutout);
    const cache = new FadeMaterialCache();
    const depth = cache.shadowClone('depth', cutout, { opacity: 0.5, mode: 'in' });
    expect(cache.isShadowClone(depth)).toBe(true);
    expect(cache.allShadow('depth', cutout)).not.toBe(cache.allShadow('depth', null));
    // The shared set ignores maps (no alpha test), so its program does not depend on them.
    const shared = cache.shadowClone('depth', new MeshStandardMaterial(), {
      opacity: 0.5,
      mode: 'in',
    });
    copyShadowState(shared, new MeshStandardMaterial({ map: new Texture() }));
    expect((shared as MeshDepthMaterial).map).toBeNull();
    copyShadowState(depth, cutout);
    expect(depth.side).toBe(BackSide); // flipped, like three.js for non-VSM shadow maps
    copyShadowState(depth, cutout, true);
    expect(depth.side).toBe(FrontSide); // VSM keeps the side
    expect((depth as MeshDepthMaterial).map).toBe(cutout.map);
    cutout.dispose(); // releases its own shadow materials
    expect(cache.allShadow('depth', cutout)).not.toContain(depth);
  });
});

/** Index of the clone for `opacity` in `mode` (order of FadeMaterialCache.all). */
function cloneOf(opacity: number, mode: 'in' | 'out'): number {
  return (mode === 'in' ? 0 : FADE_STEPS - 1) + fadeLevel(opacity, mode) - 1;
}

describe('instanced fade clones', () => {
  it('read the fade per instance from an attribute', () => {
    const vertex = injectInstancedFadeVertex('void main() {\n  gl_Position = vec4(0.0);\n}');
    expect(vertex).toContain(`attribute vec2 ${INSTANCED_FADE_ATTRIBUTE};`);
    expect(vertex).toMatch(/void main\(\) \{\s*vLodFade = lodFade;/);
    const fragment = injectInstancedFadeFragment('void main() {\n}');
    expect(fragment).toContain('varying vec2 vLodFade;');
    expect(fragment).toContain('vLodFade.y > 0.5');
    expect(fragment).not.toContain(FADE_UNIFORM);
  });

  it('are one shared clone per material, released with it', () => {
    const cache = new FadeMaterialCache();
    const material = new MeshStandardMaterial();
    const clone = cache.clone(material, 'instanced');
    expect(cache.clone(material, 'instanced')).toBe(clone);
    expect(cache.sourceOf(clone)).toBe(material);
    expect(clone.customProgramCacheKey()).toContain('hlod-fade-instanced');
    expect(cache.shadowClone('depth', material, 'instanced')).toBe(
      cache.shadowClone('depth', material, 'instanced'),
    );
    expect(cache.shadowClone('depth', material, 'instanced')).not.toBe(
      cache.shadowClone('depth', material, { opacity: 0.5, mode: 'in' }),
    );
    let disposed = false;
    clone.addEventListener('dispose', () => (disposed = true));
    material.dispose();
    expect(disposed).toBe(true);
    expect(cache.clone(material, 'instanced')).not.toBe(clone);
  });
});

describe('setNodeFade', () => {
  it('applies to existing and new clones with their spec', () => {
    const cache = new FadeMaterialCache();
    const a = new MeshStandardMaterial();
    const existing = cache.clone(a, { opacity: 0.25, mode: 'out' });
    const seen = new Map<unknown, FadeSpec>();
    cache.setNodeFade((clone, spec) => seen.set(clone, spec));
    expect(seen.get(existing)).toEqual({ opacity: 0.25, mode: 'out' });
    expect(seen.size).toBe(2 * (FADE_STEPS - 1));
    const instanced = cache.clone(new MeshStandardMaterial(), 'instanced');
    expect(seen.get(instanced)).toBe('instanced');
  });
});
