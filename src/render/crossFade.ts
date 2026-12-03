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

/**
 * Number of opacity steps of a fade. Opacity is quantized to `1 / FADE_STEPS` so that a few
 * clones per material (one per step and direction) can be shared by all fading meshes.
 */
export const FADE_STEPS = 16;

/**
 * Quantized fade level (1 .. FADE_STEPS - 1) of a partly faded object: the clone keeps
 * `level / FADE_STEPS` of the pixels. Fading out is quantized from the complementary side,
 * so an object fading in at `p` and one fading out at `1 - p` keep complementary pixels.
 */
export function fadeLevel(opacity: number, mode: FadeMode): number {
  const n = FADE_STEPS;
  const level = mode === 'in' ? Math.round(opacity * n) : n - Math.round((1 - opacity) * n);
  return Math.min(n - 1, Math.max(1, level));
}

/**
 * Dithering clones of materials, shared by all meshes: per source material one clone per
 * fade level and direction (`2 * (FADE_STEPS - 1)`), created on first use. They share one
 * shader program per source material (their fade value is a uniform), and since three.js sets
 * up each material once, sharing them keeps fading cheap for meshes that fade for the first
 * time. Clones of a material are disposed when it is disposed (its `dispose` event).
 */
export class FadeMaterialCache {
  private readonly clones = new Map<Material, Material[]>();
  private readonly sources = new WeakMap<Material, Material>();

  /** The clone of `material` showing `opacity` (quantized) in `mode`. */
  get(material: Material, opacity: number, mode: FadeMode): Material {
    const index = (mode === 'in' ? 0 : FADE_STEPS - 1) + fadeLevel(opacity, mode) - 1;
    return this.all(material)[index] as Material;
  }

  /** All clones of `material` (created if needed), e.g. to precompile them. */
  all(material: Material): Material[] {
    const existing = this.clones.get(material);
    if (existing) return existing;
    const clones: Material[] = [];
    for (const mode of ['in', 'out'] as const) {
      for (let level = 1; level < FADE_STEPS; level++) {
        const clone = createFadeClone(material, level / FADE_STEPS, mode);
        this.sources.set(clone, material);
        clones.push(clone);
      }
    }
    this.clones.set(material, clones);
    const onDispose = (): void => {
      material.removeEventListener('dispose', onDispose);
      this.release(material);
    };
    material.addEventListener('dispose', onDispose);
    return clones;
  }

  /** The source material of a fade clone, or `material` itself if it is not a clone. */
  sourceOf(material: Material): Material {
    return this.sources.get(material) ?? material;
  }

  /** Number of source materials that have clones. */
  get size(): number {
    return this.clones.size;
  }

  /** Disposes all clones (meshes still showing them must be restored first). */
  dispose(): void {
    for (const material of [...this.clones.keys()]) this.release(material);
  }

  private release(material: Material): void {
    for (const clone of this.clones.get(material) ?? []) clone.dispose();
    this.clones.delete(material);
  }
}

/** The cache used by all fades (`FadeController`, `Hlod`, `AutoLod`). */
export const fadeMaterialCache = new FadeMaterialCache();

/**
 * Temporarily swaps the materials of fading meshes for shared dithering clones (see
 * {@link FadeMaterialCache}). The original materials are never modified; {@link restore}
 * gives them back.
 */
export class FadeMaterials {
  /** Materials of meshes that are currently showing clones. */
  private readonly originals = new Map<Mesh, Material | Material[]>();

  constructor(readonly cache: FadeMaterialCache = fadeMaterialCache) {}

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
    const swap = (material: Material): Material => this.cache.get(material, opacity, mode);
    mesh.material = Array.isArray(base) ? base.map(swap) : swap(base);
  }

  /** Gives `mesh` its own materials back (no-op if it is not fading). */
  restore(mesh: Mesh): void {
    const base = this.originals.get(mesh);
    if (base === undefined) return;
    mesh.material = base;
    this.originals.delete(mesh);
  }

  /** Restores all meshes. The shared clones stay in the cache. */
  dispose(): void {
    for (const mesh of [...this.originals.keys()]) this.restore(mesh);
  }
}

function createFadeClone(material: Material, opacity: number, mode: FadeMode): Material {
  const clone = material.clone();
  const uniform = { value: new Vector2(opacity, mode === 'in' ? 1 : 0) };
  const baseCompile = material.onBeforeCompile.bind(material);
  const baseKey = material.customProgramCacheKey.bind(material);
  clone.onBeforeCompile = (shader: CompileShader, renderer: WebGLRenderer) => {
    baseCompile(shader as never, renderer);
    shader.uniforms[FADE_UNIFORM] = uniform;
    shader.fragmentShader = injectFade(shader.fragmentShader);
  };
  clone.customProgramCacheKey = () => `${baseKey()}|hlod-fade`;
  clone.name = material.name ? `${material.name} (fade)` : '(fade)';
  return clone;
}
