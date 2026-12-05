// Internal helpers of the `three-auto-lod/webgpu` entry that do not need three's node system
// (kept out of `src/webgpu.ts` so that they are not part of its public exports).
import { Vector2 } from 'three';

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
