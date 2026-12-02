import { Vector2 } from 'three';
import type { Material, Mesh, WebGLRenderer } from 'three';

/** Direction of a dithered fade. */
export type FadeMode = 'in' | 'out';

/** Shader parameters as passed to `Material.onBeforeCompile`. */
interface CompileShader {
  uniforms: Record<string, { value: unknown }>;
  fragmentShader: string;
}

const MAIN = /void\s+main\s*\(\s*\)\s*\{/;

/**
 * GLSL injected into faded materials. A per-pixel threshold from interleaved gradient noise
 * (stable in screen space) decides which fragments are kept:
 * - fading in with progress `p`: keep where noise < p
 * - fading out with remaining opacity `p`: keep where noise >= 1 - p
 * With the same progress, an object fading in and one fading out keep complementary pixel
 * sets, so every pixel shows exactly one of them (opaque, depth-correct, no sorting).
 */
export const FADE_UNIFORM = 'hlodFade';
const FADE_DECLARATION = `uniform vec2 ${FADE_UNIFORM};\n`;
const FADE_CODE = `
  {
    float hlodNoise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if (${FADE_UNIFORM}.y > 0.5 ? hlodNoise >= ${FADE_UNIFORM}.x : hlodNoise < 1.0 - ${FADE_UNIFORM}.x) discard;
  }
`;

/** Injects the dither fade into a fragment shader; returns it unchanged if `main` is not found. */
export function injectFade(fragmentShader: string): string {
  if (!MAIN.test(fragmentShader)) return fragmentShader;
  return FADE_DECLARATION + fragmentShader.replace(MAIN, (match) => match + FADE_CODE);
}

interface FadeClone {
  material: Material;
  uniform: { value: Vector2 };
}

/**
 * Temporarily swaps the materials of fading meshes for clones that dither by a fade value.
 * Clones are created per (mesh, material) and reused across fades; the original materials
 * are never modified. Call {@link dispose} when the meshes are no longer used.
 */
export class FadeMaterials {
  private readonly clones = new Map<Mesh, Map<Material, FadeClone>>();
  /** Materials of meshes that are currently showing clones. */
  private readonly originals = new Map<Mesh, Material | Material[]>();

  /** Whether `mesh` currently shows fade clones. */
  isFading(mesh: Mesh): boolean {
    return this.originals.has(mesh);
  }

  /**
   * Shows `mesh` with fade clones of its materials, at `opacity` (0..1) in `mode`.
   * The mesh's own materials are remembered and restored by {@link restore}.
   */
  apply(mesh: Mesh, opacity: number, mode: FadeMode): void {
    let base = this.originals.get(mesh);
    if (base === undefined) {
      base = mesh.material;
      this.originals.set(mesh, base);
    }
    const value = mode === 'in' ? 1 : 0;
    const swap = (material: Material): Material => {
      const clone = this.cloneOf(mesh, material);
      clone.uniform.value.set(opacity, value);
      return clone.material;
    };
    mesh.material = Array.isArray(base) ? base.map(swap) : swap(base);
  }

  /** Gives `mesh` its own materials back (no-op if it is not fading). */
  restore(mesh: Mesh): void {
    const base = this.originals.get(mesh);
    if (base === undefined) return;
    mesh.material = base;
    this.originals.delete(mesh);
  }

  /** Restores all meshes and disposes all clones (their GPU programs are released). */
  dispose(): void {
    for (const mesh of [...this.originals.keys()]) this.restore(mesh);
    for (const perMesh of this.clones.values()) {
      for (const clone of perMesh.values()) clone.material.dispose();
    }
    this.clones.clear();
  }

  private cloneOf(mesh: Mesh, material: Material): FadeClone {
    let perMesh = this.clones.get(mesh);
    if (!perMesh) this.clones.set(mesh, (perMesh = new Map<Material, FadeClone>()));
    let clone = perMesh.get(material);
    if (!clone) {
      clone = createFadeClone(material);
      perMesh.set(material, clone);
    }
    return clone;
  }
}

function createFadeClone(material: Material): FadeClone {
  const clone = material.clone();
  const uniform = { value: new Vector2(1, 1) };
  const baseCompile = material.onBeforeCompile.bind(material);
  const baseKey = material.customProgramCacheKey.bind(material);
  clone.onBeforeCompile = (shader: CompileShader, renderer: WebGLRenderer) => {
    baseCompile(shader as never, renderer);
    shader.uniforms[FADE_UNIFORM] = uniform;
    shader.fragmentShader = injectFade(shader.fragmentShader);
  };
  clone.customProgramCacheKey = () => `${baseKey()}|hlod-fade`;
  clone.name = material.name ? `${material.name} (fade)` : '(fade)';
  return { material: clone, uniform };
}
