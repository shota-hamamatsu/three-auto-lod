// Internal helpers of the `three-auto-lod/webgpu` entry that do not need three's node system
// (kept out of `src/webgpu.ts` so that they are not part of its public exports).
import { Vector2 } from 'three';
import type { Material, Texture } from 'three';

/**
 * Material property holding a clone's fade (`Vector2`: opacity, 1 = fading in / 0 = out).
 * Read through `materialReference`, so that all clones of a material share one program
 * (they have the same cache key) and differ only in this uniform.
 */
export const FADE_PROPERTY = 'lodFade';

/** Stands in when no fade can be found: fully shown (opacity 1, fading in). */
const NO_FADE = { [FADE_PROPERTY]: new Vector2(1, 1) };

export type FadeHolder = Record<string, unknown> | null | undefined;
const hasFade = (material: FadeHolder): boolean => material?.[FADE_PROPERTY] !== undefined;

/**
 * The material whose {@link FADE_PROPERTY} a fade mask reads while drawing `state.object`.
 * Normally the material being drawn (the fade clone). In the shadow pass, `WebGPURenderer`
 * draws with its shared shadow material (`scene.overrideMaterial`) and only copies the mask
 * into it, so the fade is read from the mesh's own material, which is still the clone (all
 * clones of a mesh with a material array show the same fade).
 * @internal
 */
export function fadeSourceOf(state: { material?: unknown; object?: unknown }): FadeHolder {
  const material = state.material as FadeHolder;
  if (hasFade(material)) return material;
  const own = (state.object as { material?: unknown } | undefined)?.material;
  const candidates = (Array.isArray(own) ? own : [own]) as FadeHolder[];
  return candidates.find(hasFade) ?? NO_FADE;
}

/** Number properties whose value (not only whether it is 0) decides the shader. */
const ENUMS = /^(side|blending|combine|normalMapType)$/;

/**
 * What decides the node shader of `material`, as coarsely as three.js's own cache key (numbers
 * count as zero or not). three.js builds that key from a material's own properties, but a fade
 * clone inherits them from its source (see `createLiveClone`): without this, clones of
 * materials with and without a texture would share one shader.
 * @internal
 */
export function materialStateKey(material: Material): string {
  let key = '';
  for (const [name, value] of Object.entries(material) as [string, unknown][]) {
    if (/^(is[A-Z]|_)|^(visible|version|uuid|name|opacity|userData)$/.test(name)) continue;
    key += `${name}:${valueKey(name, value)},`;
  }
  return key;
}

function valueKey(name: string, value: unknown): string {
  if (typeof value === 'number') return ENUMS.test(name) ? String(value) : value === 0 ? '0' : '1';
  if (typeof value === 'function') return '';
  if (typeof value !== 'object' || value === null) return String(value);
  if (!(value as Partial<Texture>).isTexture) return '{}';
  const t = value as Texture;
  return [t.mapping, t.channel, t.format, t.magFilter, t.minFilter, t.wrapS, t.wrapT].join(' ');
}
