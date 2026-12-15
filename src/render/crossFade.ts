import {
  BackSide,
  DoubleSide,
  FrontSide,
  BasicDepthPacking,
  Material,
  MathUtils,
  MeshDepthMaterial,
  MeshDistanceMaterial,
  REVISION,
  RGBADepthPacking,
  Vector2,
} from 'three';
import type { Mesh, Side, WebGLRenderer } from 'three';

/** Direction of a dithered fade. */
export type FadeMode = 'in' | 'out';

/** Shadow-map pass a depth material is used in: `depth` (spot / directional), `distance` (point). */
export type ShadowKind = 'depth' | 'distance';

/** Shader parameters as passed to `Material.onBeforeCompile`. */
interface CompileShader {
  uniforms: Record<string, { value: unknown }>;
  vertexShader: string;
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
export const FADE_UNIFORM = 'uLodFade';
const FADE_DECLARATION = `uniform vec2 ${FADE_UNIFORM};\n`;
const FADE_CODE = `
  {
    float lodNoise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if (${FADE_UNIFORM}.y > 0.5 ? lodNoise >= ${FADE_UNIFORM}.x : lodNoise < 1.0 - ${FADE_UNIFORM}.x) discard;
  }
`;

/** Injects the dither fade into a fragment shader; returns it unchanged if `main` is not found. */
export function injectFade(fragmentShader: string): string {
  if (!MAIN.test(fragmentShader)) return fragmentShader;
  return FADE_DECLARATION + fragmentShader.replace(MAIN, (match) => match + FADE_CODE);
}

/**
 * Name of the per-instance attribute (`vec2`: opacity, 1 = fading in / 0 = fading out) read by
 * the instanced fade clones (`InstancedLod`). Instances that are not fading have `(1, 1)`.
 */
export const INSTANCED_FADE_ATTRIBUTE = 'lodFade';
const INSTANCED_VARYING = 'vLodFade';

/** Passes the per-instance fade attribute to the fragment shader. */
export function injectInstancedFadeVertex(vertexShader: string): string {
  if (!MAIN.test(vertexShader)) return vertexShader;
  return (
    `attribute vec2 ${INSTANCED_FADE_ATTRIBUTE};\nvarying vec2 ${INSTANCED_VARYING};\n` +
    vertexShader.replace(
      MAIN,
      (match) => `${match}\n  ${INSTANCED_VARYING} = ${INSTANCED_FADE_ATTRIBUTE};\n`,
    )
  );
}

/** The dither of {@link injectFade}, driven by the per-instance fade attribute. */
export function injectInstancedFadeFragment(fragmentShader: string): string {
  if (!MAIN.test(fragmentShader)) return fragmentShader;
  const code = FADE_CODE.replaceAll(FADE_UNIFORM, INSTANCED_VARYING);
  return (
    `varying vec2 ${INSTANCED_VARYING};\n` + fragmentShader.replace(MAIN, (match) => match + code)
  );
}

/**
 * What a fade clone shows: a fixed (quantized) opacity and direction, or `'instanced'`
 * (opacity and direction per instance, from {@link INSTANCED_FADE_ATTRIBUTE}).
 */
export type FadeSpec = { readonly opacity: number; readonly mode: FadeMode } | 'instanced';

/**
 * Adds the fade to a clone for node-based renderers (`WebGPURenderer`), which ignore
 * `onBeforeCompile`. Set by `enableWebGPU` (`three-auto-lod/webgpu`). `source` is the
 * material the clone was made from.
 */
export type NodeFadeApplier = (clone: Material, spec: FadeSpec, source: Material) => void;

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
 *
 * The clones read every property from their source material (see {@link createLiveClone}), so
 * changes to it (a color, a map, clipping planes, `needsUpdate`) also show while fading.
 *
 * Source materials are held weakly: a material dropped without `dispose()` (e.g. a reloaded model)
 * is garbage collected with its clones.
 */
export class FadeMaterialCache {
  private readonly clones = new WeakMap<Material, Material[]>();
  private readonly instancedClones = new WeakMap<Material, Material[]>();
  /** The materials with clones (weakly), for {@link dispose} and {@link setNodeFade}. */
  private readonly tracked = new Set<WeakRef<Material>>();
  private readonly refs = new WeakMap<Material, WeakRef<Material>>();
  private readonly finalizer = new FinalizationRegistry<WeakRef<Material>>((ref) => {
    this.tracked.delete(ref);
  });
  private readonly sources = new WeakMap<Material, Material>();
  private readonly specs = new WeakMap<Material, FadeSpec>();
  private nodeFade: NodeFadeApplier | null = null;
  /** Dithering shadow materials per kind: the shared set, and the sets specific to a material. */
  private readonly shadowClones = new Map<
    ShadowSetKey,
    { shared: Material[] | null; variants: WeakMap<Material, Material[]> }
  >();
  private readonly shadowSet = new WeakSet<Material>();

  /**
   * The clone of `material` that draws `spec`: a fixed opacity (quantized) and direction, or
   * `'instanced'` (read per instance from {@link INSTANCED_FADE_ATTRIBUTE}, for `InstancedMesh`).
   */
  clone(material: Material, spec: FadeSpec): Material {
    return this.all(material, spec === 'instanced')[specIndex(spec)] as Material;
  }

  /**
   * The dithering depth (or distance) material for the shadow pass of a mesh with `material`,
   * drawing `spec`, replacing three.js's internal `MeshDepthMaterial` / `MeshDistanceMaterial`.
   * Like three.js, materials whose shadow needs its own program (alpha test, alpha map,
   * displacement, clipping; see {@link shadowVariantOf}) get their own set; all others share one.
   */
  shadowClone(kind: ShadowKind, material: Material, spec: FadeSpec): Material {
    const all = this.allShadow(kind, shadowVariantOf(material), spec === 'instanced');
    return all[specIndex(spec)] as Material;
  }

  /**
   * All clones of `material` (created if needed), e.g. to precompile them: one per fade level
   * and direction, or with `instanced` the single per-instance clone.
   */
  all(material: Material, instanced = false): Material[] {
    const map = instanced ? this.instancedClones : this.clones;
    const existing = map.get(material);
    if (existing) return existing;
    const clones = instanced
      ? [this.createClone(material, 'instanced')]
      : createFadeClones(material, (m, spec) => this.createClone(m, spec));
    for (const clone of clones) this.sources.set(clone, material);
    map.set(material, clones);
    this.track(material);
    return clones;
  }

  /**
   * All dithering shadow materials of `kind` for `variant` (a material from
   * {@link shadowVariantOf}, or null for the shared set), created if needed.
   * With `instanced`, the single per-instance one.
   */
  allShadow(kind: ShadowKind, variant: Material | null, instanced = false): Material[] {
    const key: ShadowSetKey = instanced ? `${kind}-instanced` : kind;
    let perKind = this.shadowClones.get(key);
    if (!perKind) this.shadowClones.set(key, (perKind = { shared: null, variants: new WeakMap() }));
    const existing = variant ? perKind.variants.get(variant) : perKind.shared;
    if (existing) return existing;
    const base = createShadowMaterial(kind);
    base.name = `${kind}${variant ? ` ${variant.name || variant.uuid}` : ''}`;
    const clones = instanced
      ? [createFadeClone(base.clone(), base, 'instanced')]
      : createFadeClones(base, (m, spec) => createFadeClone(m.clone(), m, spec));
    base.dispose();
    for (const clone of clones) {
      this.shadowSet.add(clone);
      // three.js copies the mesh material's maps into the shadow material before each draw,
      // and the program then depends on which mesh came first. Without alpha test (the shared
      // set) the maps have no effect, so they are kept null for one deterministic program.
      if (!variant) for (const key of ['map', 'alphaMap']) pinNull(clone, key);
    }
    if (variant) {
      perKind.variants.set(variant, clones);
      this.track(variant);
    } else {
      perKind.shared = clones;
    }
    return clones;
  }

  /** The source material of a fade clone, or `material` itself if it is not a clone. */
  sourceOf(material: Material): Material {
    return this.sources.get(material) ?? material;
  }

  /**
   * Sets how clones get their fade on node-based renderers (see {@link NodeFadeApplier}),
   * applying it to the clones that already exist. Used by `enableWebGPU`.
   */
  setNodeFade(applier: NodeFadeApplier | null): void {
    this.nodeFade = applier;
    if (!applier) return;
    for (const source of this.trackedMaterials()) {
      for (const clone of this.clones.get(source) ?? []) {
        applier(clone, this.specs.get(clone) as FadeSpec, source);
      }
      for (const clone of this.instancedClones.get(source) ?? [])
        applier(clone, 'instanced', source);
    }
  }

  /** Whether `material` is one of the dithering shadow-pass materials of {@link shadow}. */
  isShadowClone(material: Material): boolean {
    return this.shadowSet.has(material);
  }

  /** Disposes all clones (meshes still showing them must be restored first). */
  dispose(): void {
    for (const material of this.trackedMaterials()) this.release(material);
    for (const perKind of this.shadowClones.values()) {
      for (const clone of perKind.shared ?? []) clone.dispose();
    }
    this.shadowClones.clear();
  }

  private createClone(material: Material, spec: FadeSpec): Material {
    const clone = createFadeClone(createLiveClone(material), material, spec);
    this.specs.set(clone, spec);
    this.nodeFade?.(clone, spec, material);
    return clone;
  }

  /**
   * Remembers (weakly) that `material` has clones, and releases them when it is disposed (its
   * `dispose` event).
   */
  private track(material: Material): void {
    if (this.refs.has(material)) return;
    const ref = new WeakRef(material);
    this.refs.set(material, ref);
    this.tracked.add(ref);
    this.finalizer.register(material, ref, ref);
    material.addEventListener('dispose', this.handleDispose);
  }

  /** The tracked materials that are still alive. */
  private trackedMaterials(): Material[] {
    const materials: Material[] = [];
    for (const ref of this.tracked) {
      const material = ref.deref();
      if (material) materials.push(material);
    }
    return materials;
  }

  private readonly handleDispose = (event: { target: Material }): void => {
    this.release(event.target);
  };

  private release(material: Material): void {
    material.removeEventListener('dispose', this.handleDispose);
    const ref = this.refs.get(material);
    if (ref) {
      this.tracked.delete(ref);
      this.finalizer.unregister(ref);
      this.refs.delete(material);
    }
    for (const clone of this.clones.get(material) ?? []) clone.dispose();
    this.clones.delete(material);
    for (const clone of this.instancedClones.get(material) ?? []) clone.dispose();
    this.instancedClones.delete(material);
    for (const perKind of this.shadowClones.values()) {
      for (const clone of perKind.variants.get(material) ?? []) clone.dispose();
      perKind.variants.delete(material);
    }
  }
}

/**
 * A depth (directional / spot light) or distance (point light) material like the ones
 * three.js's `WebGLShadowMap` draws shadows with. Before r182 it packs depth into RGBA (and
 * reads the shadow map that way), so a custom depth material must pack the same way; since
 * r182 it uses the default packing.
 */
export function createShadowMaterial(kind: ShadowKind): MeshDepthMaterial | MeshDistanceMaterial {
  if (kind === 'distance') return new MeshDistanceMaterial();
  return new MeshDepthMaterial({ depthPacking: SHADOW_DEPTH_PACKING });
}

const SHADOW_DEPTH_PACKING = parseInt(REVISION, 10) < 182 ? RGBADepthPacking : BasicDepthPacking;

/**
 * The material a mesh's shadow-pass material must be specific to, or null if a shared one
 * fits. Mirrors three.js `WebGLShadowMap`, which makes a separate depth material for
 * materials with clipped shadows, displacement, alpha-tested maps or alpha to coverage.
 */
export function shadowVariantOf(material: Material): Material | null {
  const m = material as Material & {
    map?: unknown;
    alphaMap?: unknown;
    displacementMap?: unknown;
    displacementScale?: number;
  };
  const clipped = m.clipShadows && (m.clippingPlanes?.length ?? 0) > 0;
  const displaced = !!m.displacementMap && m.displacementScale !== 0;
  const alphaTested = (!!m.map || !!m.alphaMap) && m.alphaTest > 0;
  return clipped || displaced || alphaTested || m.alphaToCoverage ? material : null;
}

const SHADOW_SIDE: Record<Side, Side> = {
  [FrontSide]: BackSide,
  [BackSide]: FrontSide,
  [DoubleSide]: DoubleSide,
};

/**
 * Copies to a shadow-pass material what three.js copies from the mesh's material before
 * drawing a shadow, so that precompiling builds the same program.
 * @param vsm Whether the shadow map is a `VSMShadowMap`: VSM keeps the material's side,
 *   the other types flip it (unless `shadowSide` is set).
 */
export function copyShadowState(target: Material, material: Material, vsm = false): void {
  const t = target as unknown as Record<string, unknown>;
  const m = material as unknown as Record<string, unknown>;
  target.side = material.shadowSide ?? (vsm ? material.side : SHADOW_SIDE[material.side]);
  target.alphaTest = material.alphaToCoverage ? 0.5 : material.alphaTest;
  for (const key of [
    'map',
    'alphaMap',
    'displacementMap',
    'displacementScale',
    'displacementBias',
  ]) {
    if (key in m) t[key] = m[key];
  }
  target.clipShadows = material.clipShadows;
  target.clippingPlanes = material.clippingPlanes;
  target.clipIntersection = material.clipIntersection;
}

/** Makes `material[key]` always null (assignments are ignored). */
function pinNull(material: Material, key: string): void {
  Object.defineProperty(material, key, {
    get: () => null,
    set: () => undefined,
    configurable: true,
  });
}

/** Position of the clone drawing `spec` in the lists of `all` / `allShadow`. */
function specIndex(spec: FadeSpec): number {
  if (spec === 'instanced') return 0;
  return (spec.mode === 'in' ? 0 : FADE_STEPS - 1) + fadeLevel(spec.opacity, spec.mode) - 1;
}

type ShadowSetKey = ShadowKind | `${ShadowKind}-instanced`;

/** One clone per fade level and direction, in {@link specIndex} order. */
function createFadeClones(
  material: Material,
  create: (material: Material, spec: FadeSpec) => Material,
): Material[] {
  const clones: Material[] = [];
  for (const mode of ['in', 'out'] as const) {
    for (let level = 1; level < FADE_STEPS; level++) {
      clones.push(create(material, { opacity: level / FADE_STEPS, mode }));
    }
  }
  return clones;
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
  private readonly originals = new Map<Mesh, MeshMaterials>();

  constructor(readonly cache: FadeMaterialCache = fadeMaterialCache) {}

  /**
   * Shows `mesh` with fade clones of its materials, at `opacity` (0..1) in `mode`.
   * The mesh's own materials are remembered and restored by {@link restore}.
   */
  apply(mesh: Mesh, opacity: number, mode: FadeMode): void {
    let base = this.originals.get(mesh);
    if (base === undefined) {
      base = materialsOf(mesh);
      this.originals.set(mesh, base);
    }
    setMaterials(mesh, fadeClonesOf(base, { opacity, mode }, this.cache));
  }

  /** Gives `mesh` its own materials back (no-op if it is not fading). */
  restore(mesh: Mesh): void {
    const base = this.originals.get(mesh);
    if (base === undefined) return;
    setMaterials(mesh, base);
    this.originals.delete(mesh);
  }

  /** Restores all meshes. The shared clones stay in the cache. */
  dispose(): void {
    for (const mesh of [...this.originals.keys()]) this.restore(mesh);
  }
}

/** The materials a mesh is drawn with, in its own passes and in the shadow passes. */
export interface MeshMaterials {
  material: Material | Material[];
  depth: Material | undefined;
  distance: Material | undefined;
}

function materialsOf(mesh: Mesh): MeshMaterials {
  return {
    material: mesh.material,
    depth: mesh.customDepthMaterial,
    distance: mesh.customDistanceMaterial,
  };
}

/** Draws `mesh` with `materials`. */
export function setMaterials(mesh: Mesh, materials: MeshMaterials): void {
  mesh.material = materials.material;
  mesh.customDepthMaterial = materials.depth;
  mesh.customDistanceMaterial = materials.distance;
}

/**
 * The fade clones (see {@link FadeMaterialCache}) that draw `spec` in place of `base`.
 * Shadows fade too: a custom depth material is dithered like any material, otherwise the
 * dithering stand-in for three's internal depth material is used. (With a material array the
 * first material picks the stand-in; three copies each group's state into it.)
 */
export function fadeClonesOf(
  base: MeshMaterials,
  spec: FadeSpec,
  cache: FadeMaterialCache = fadeMaterialCache,
): MeshMaterials {
  const swap = (material: Material): Material => cache.clone(material, spec);
  const first = Array.isArray(base.material) ? base.material[0] : base.material;
  const shadow = (kind: ShadowKind, custom: Material | undefined): Material | undefined =>
    custom ? swap(custom) : first ? cache.shadowClone(kind, first, spec) : undefined;
  return {
    material: Array.isArray(base.material) ? base.material.map(swap) : swap(base.material),
    depth: shadow('depth', base.depth),
    distance: shadow('distance', base.distance),
  };
}

/**
 * A material that reads every property from `source` (its prototype) and has its own identity:
 * `id` (from three's counter, which the renderers compare to switch materials), `uuid`, event
 * listeners, and a `version` that follows the source's (so `source.needsUpdate = true` also
 * rebuilds the clone's program). What is assigned to the clone itself (the fade, three's
 * per-draw state of shadow materials) stays its own. A `ShaderMaterial` gets its own `uniforms`
 * object holding the source's uniforms, so the fade uniform is not added to the source.
 */
export function createLiveClone(source: Material): Material {
  const clone = Object.create(source) as Material & Record<string, unknown>;
  Object.defineProperty(clone, 'id', { value: new Material().id });
  Object.defineProperty(clone, 'uuid', {
    value: MathUtils.generateUUID(),
    writable: true,
    enumerable: true,
  });
  clone._listeners = undefined;
  let own = 0;
  Object.defineProperty(clone, 'version', {
    get: () => source.version + own,
    set: (value: number) => {
      own = value - source.version;
    },
    enumerable: true,
    configurable: true,
  });
  const uniforms = (source as Partial<Record<'uniforms', Record<string, unknown>>>).uniforms;
  if (uniforms) clone.uniforms = { ...uniforms };
  return clone;
}

/**
 * Makes `clone` (a copy of `material`, or one reading from it) draw the dither of `spec`.
 */
function createFadeClone(clone: Material, material: Material, spec: FadeSpec): Material {
  // `Material.copy` clones each plane, which would freeze moving clipping planes (e.g. a
  // section view) in the cached clones. Share the array so the planes stay live.
  if (Object.hasOwn(clone, 'clippingPlanes')) clone.clippingPlanes = material.clippingPlanes;
  const baseCompile = material.onBeforeCompile.bind(material);
  const baseKey = material.customProgramCacheKey.bind(material);
  if (spec === 'instanced') {
    clone.onBeforeCompile = (shader: CompileShader, renderer: WebGLRenderer) => {
      baseCompile(shader as never, renderer);
      shader.vertexShader = injectInstancedFadeVertex(shader.vertexShader);
      shader.fragmentShader = injectInstancedFadeFragment(shader.fragmentShader);
    };
    clone.customProgramCacheKey = () => `${baseKey()}|hlod-fade-instanced`;
  } else {
    const uniform = { value: new Vector2(spec.opacity, spec.mode === 'in' ? 1 : 0) };
    clone.onBeforeCompile = (shader: CompileShader, renderer: WebGLRenderer) => {
      baseCompile(shader as never, renderer);
      shader.uniforms[FADE_UNIFORM] = uniform;
      shader.fragmentShader = injectFade(shader.fragmentShader);
    };
    clone.customProgramCacheKey = () => `${baseKey()}|hlod-fade`;
  }
  clone.name = material.name ? `${material.name} (fade)` : '(fade)';
  return clone;
}
