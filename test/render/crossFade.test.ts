import { Mesh, MeshStandardMaterial, SphereGeometry, type Material, type Vector2 } from 'three';
import { describe, expect, it } from 'vitest';
import { FADE_UNIFORM, FadeMaterials, injectFade } from '../../src/render/crossFade.js';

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
