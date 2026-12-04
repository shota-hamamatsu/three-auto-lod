// Entry point `three-auto-lod/webgpu`: cross-fades on WebGPURenderer (TSL). Kept separate so
// that WebGL users do not bundle three's node system.
import { Vector2 } from 'three';
import type { Material } from 'three';
import {
  attribute,
  dot,
  float,
  fract,
  materialReference,
  screenCoordinate,
  select,
  vec2,
} from 'three/tsl';
import type { Node } from 'three/webgpu';
import {
  fadeMaterialCache,
  INSTANCED_FADE_ATTRIBUTE,
  type FadeMaterialCache,
  type FadeSpec,
} from './render/crossFade.js';

type MaskedMaterial = Material & { maskNode?: Node | null };

/** The mask a clone had before the fade was added (its source's `maskNode`). */
const baseMasks = new WeakMap<Material, Node | null>();

/**
 * Interleaved gradient noise in screen space, the same function as the WebGL dither
 * (`gl_FragCoord` there, `screenCoordinate` here).
 */
function ditherNoise() {
  const position = screenCoordinate.xy;
  return fract(float(52.9829189).mul(fract(dot(position, vec2(0.06711056, 0.00583715)))));
}

/**
 * Material property holding a clone's fade (`Vector2`: opacity, 1 = fading in / 0 = out).
 * Read through `materialReference`, so that all clones of a material share one program
 * (they have the same cache key) and differ only in this uniform.
 */
export const FADE_PROPERTY = 'lodFade';

/** Keeps a fragment of the dither, given a `vec2` fade (opacity, direction). */
function keep(fade: ReturnType<typeof vec2>): Node {
  const noise = ditherNoise();
  return select(
    fade.y.greaterThan(0.5),
    noise.lessThan(fade.x),
    noise.greaterThanEqual(fade.x.oneMinus()),
  );
}

/** The TSL condition for keeping a fragment of a clone showing `spec`. */
export function fadeMaskNode(spec: FadeSpec): Node {
  return keep(
    spec === 'instanced'
      ? (attribute(INSTANCED_FADE_ATTRIBUTE, 'vec2') as unknown as ReturnType<typeof vec2>)
      : (materialReference(FADE_PROPERTY, 'vec2') as unknown as ReturnType<typeof vec2>),
  );
}

/**
 * Makes cross-fades work on `WebGPURenderer`: the dithering clones of materials (used by
 * `AutoLod`, `InstancedLod` and `Hlod` while fading) get their dither as a TSL `maskNode`,
 * which the renderer also applies in the shadow pass. Classic materials (converted by the
 * renderer) and node materials both work; an existing `maskNode` is kept (both must pass).
 *
 * Call it once, before rendering. Without it, use `fadeDuration = 0` on WebGPU (switches
 * then are instant). The WebGL dither of the clones is unaffected, so the same clones work
 * with both renderers.
 *
 * Needs a three.js version whose node materials have `maskNode` (tested with r187).
 */
export function enableWebGPUFade(cache: FadeMaterialCache = fadeMaterialCache): void {
  cache.setNodeFade((clone, spec) => {
    const material = clone as MaskedMaterial;
    if (!baseMasks.has(clone)) baseMasks.set(clone, material.maskNode ?? null);
    const base = baseMasks.get(clone) ?? null;
    if (spec !== 'instanced') {
      (material as MaskedMaterial & Record<string, unknown>)[FADE_PROPERTY] = new Vector2(
        spec.opacity,
        spec.mode === 'in' ? 1 : 0,
      );
    }
    const mask = fadeMaskNode(spec);
    material.maskNode = base ? (base as unknown as { and(n: Node): Node }).and(mask) : mask;
    material.needsUpdate = true;
  });
}
