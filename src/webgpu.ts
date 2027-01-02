// Entry point `three-auto-lod/webgpu`: cross-fades on WebGPURenderer (TSL). Kept separate so
// that WebGL users do not bundle three's node system.
import { REVISION, Vector2 } from 'three';
import type { Material } from 'three';
import {
  abs,
  attribute,
  clamp,
  dFdx,
  dFdy,
  dot,
  float,
  floor,
  fract,
  length,
  log2,
  materialColor,
  materialReference,
  max,
  min,
  mod,
  screenCoordinate,
  select,
  texture,
  uv,
  varying,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import type { Node } from 'three/webgpu';
import {
  fadeMaterialCache,
  INSTANCED_FADE_ATTRIBUTE,
  type FadeMaterialCache,
  type FadeSpec,
} from './render/crossFade.js';
import { FADE_PROPERTY, fadeSourceOf, materialStateKey } from './render/webgpuFadeSource.js';

export type { FadeSpec } from './render/crossFade.js';
import { setPositionPacking } from './hlod/proxyPositions.js';
import { setHalfFloatBits } from './utils/halfFloat.js';
import { ATLAS_TILE } from './simplify/mergeCore.js';
import { atlasInputsOf, setAtlasNodeApplier, type AtlasShaderInputs } from './hlod/textureAtlas.js';

type MaskedMaterial = Material & { maskNode?: Node | null; colorNode?: Node | null };

/** The mask a clone had before the fade was added (its source's `maskNode`). */
const baseMasks = new WeakMap<Material, Node | null>();
/** The program cache key a clone had before its source's state was added. */
const baseKeys = new WeakMap<Material, () => string>();

/**
 * Interleaved gradient noise in screen space, the same function as the WebGL dither
 * (`gl_FragCoord` there, `screenCoordinate` here).
 */
function ditherNoise() {
  const position = screenCoordinate.xy;
  return fract(float(52.9829189).mul(fract(dot(position, vec2(0.06711056, 0.00583715)))));
}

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
      : fadeReference(),
  );
}

/** `materialReference(FADE_PROPERTY)` that also works in the shadow pass (see {@link fadeSourceOf}). */
function fadeReference(): ReturnType<typeof vec2> {
  const node = materialReference(FADE_PROPERTY, 'vec2') as unknown as {
    reference: unknown;
    updateReference(state: unknown): unknown;
  };
  node.updateReference = function (state) {
    this.reference = fadeSourceOf(state as Parameters<typeof fadeSourceOf>[0]);
    return this.reference;
  };
  return node as unknown as ReturnType<typeof vec2>;
}

type Vec2Node = ReturnType<typeof vec2>;
type FloatNode = ReturnType<typeof float>;

/** Wraps a texture coordinate like `RepeatWrapping` (0), `ClampToEdgeWrapping` (1), `MirroredRepeatWrapping` (2). */
function wrapCoordinate(x: FloatNode, mode: FloatNode): FloatNode {
  return select(
    mode.lessThan(0.5),
    fract(x),
    select(mode.lessThan(1.5), clamp(x, 0, 1), float(1).sub(abs(mod(x, 2).sub(1)))),
  ) as unknown as FloatNode;
}

/**
 * The atlas shader of an HLOD atlas proxy in TSL: the same sampling as the WebGL version
 * (`textureAtlas.ts`). The vertex color holds the material color times the texture's average,
 * so the tile sample is divided by the tile's average (its last mip level).
 */
function atlasColorNode(inputs: AtlasShaderInputs): Node {
  const tileVarying = varying(vec4(attribute(ATLAS_TILE, 'uvec4')));
  // `setInterpolation` does not exist in three r170. The tile is the same at the three vertices
  // of a triangle, so an interpolated varying gives the same value up to rounding.
  const tile =
    typeof (tileVarying as Partial<typeof tileVarying>).setInterpolation === 'function'
      ? tileVarying.setInterpolation('flat')
      : tileVarying;
  const tileSize = float(inputs.tileSize);
  const atlasSize = vec2(inputs.size.x, inputs.size.y);
  const coordinate = uv() as unknown as Vec2Node;
  const wrapT = floor(tile.z.add(0.5).div(3));
  const wrapS = tile.z.sub(wrapT.mul(3));
  const local = vec2(
    wrapCoordinate(coordinate.x as unknown as FloatNode, wrapS as unknown as FloatNode),
    wrapCoordinate(coordinate.y as unknown as FloatNode, wrapT as unknown as FloatNode),
  );
  const dx = dFdx(coordinate).mul(tileSize);
  const dy = dFdy(coordinate).mul(tileSize);
  const footprint = max(length(dx), length(dy));
  // Limit the footprint to the tile (at most its 1-texel mip).
  const shrink = min(float(1), tileSize.div(max(footprint, 1e-8)));
  const inset = max(min(footprint, tileSize), 1).mul(0.5);
  const origin = tile.xy.mul(tileSize);
  const texel = origin.add(clamp(local.mul(tileSize), vec2(inset), vec2(tileSize.sub(inset))));
  const sample = texture(inputs.texture, texel.div(atlasSize)).grad(
    dx.mul(shrink).div(atlasSize),
    dy.mul(shrink).div(atlasSize),
  );
  const average = texture(inputs.texture, origin.add(tileSize.mul(0.5)).div(atlasSize)).level(
    log2(tileSize),
  );
  const factor = select(
    tile.w.greaterThan(0.5),
    sample.rgb.div(max(average.rgb, vec3(0.004))),
    vec3(1),
  );
  return materialColor.mul(factor);
}

function applyAtlasNode(material: Material, inputs: AtlasShaderInputs): void {
  (material as MaskedMaterial).colorNode = atlasColorNode(inputs);
  material.needsUpdate = true;
}

/**
 * Makes everything that needs shader changes work on `WebGPURenderer`:
 *
 * - Cross-fades: the dithering clones of materials (used by `AutoLod`, `InstancedLod` and `Hlod`
 *   while fading) get their dither as a TSL `maskNode`, which the renderer also applies in the
 *   shadow pass. Classic materials (converted by the renderer) and node materials both work; an
 *   existing `maskNode` is kept (both must pass). Without it, use `fadeDuration = 0` on WebGPU.
 * - The texture atlas of HLOD atlas proxies (`textureAtlas`), which otherwise draw with the
 *   textures' average colors only.
 *
 * `WebGPURenderer` of older versions cannot draw 16-bit positions (before three r185) and half
 * floats (before r188): there, proxies keep their positions and UVs as Float32.
 *
 * Call it once, before building or importing an HLOD and before rendering. The WebGL shaders are
 * unaffected, so the same objects still work with both renderers.
 *
 * Needs a three.js version whose node materials have `maskNode` (r177 or later; tested with r187 and r188).
 */
export function enableWebGPU(cache: FadeMaterialCache = fadeMaterialCache): void {
  setAtlasNodeApplier(applyAtlasNode);
  // Older versions draw vertex buffers with a stride that is not a multiple of 4 bytes as errors.
  setPositionPacking(parseInt(REVISION, 10) >= 185);
  setHalfFloatBits(false);
  cache.setNodeFade((clone, spec, source) => {
    // Fade clones of HLOD atlas materials need the atlas shader too (it may be set after the clone).
    const atlas = atlasInputsOf(source);
    if (atlas) applyAtlasNode(clone, atlas);
    const material = clone as MaskedMaterial;
    if (!baseMasks.has(clone)) baseMasks.set(clone, material.maskNode ?? null);
    const base = baseMasks.get(clone) ?? null;
    if (spec !== 'instanced') {
      (material as MaskedMaterial & Record<string, unknown>)[FADE_PROPERTY] = new Vector2(
        spec.opacity,
        spec.mode === 'in' ? 1 : 0,
      );
    }
    const baseKey = baseKeys.get(clone) ?? clone.customProgramCacheKey.bind(clone);
    baseKeys.set(clone, baseKey);
    clone.customProgramCacheKey = () => `${baseKey()}|${materialStateKey(source)}`;
    const mask = fadeMaskNode(spec);
    material.maskNode = base ? (base as unknown as { and(n: Node): Node }).and(mask) : mask;
    material.needsUpdate = true;
  });
}
