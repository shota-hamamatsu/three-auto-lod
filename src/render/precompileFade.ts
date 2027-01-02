// precompileFade: compiles the fade clones (and shadow-pass materials) of meshes that may
// fade, on temporary stand-in meshes, before the first fade needs them.
import {
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  Mesh,
  VSMShadowMap,
  WebGLRenderTarget,
} from 'three';
import type { Camera, Light, Material, Object3D, Scene, Texture } from 'three';
import {
  copyShadowState,
  createShadowMaterial,
  fadeMaterialCache,
  INSTANCED_FADE_ATTRIBUTE,
  shadowVariantOf,
  type ShadowKind,
} from './crossFade.js';

/** An object whose parts may cross-fade (`AutoLod`, `Hlod`). */
export interface FadeSource {
  /** The objects that may be faded (every `Mesh` in their subtrees). */
  fadeObjects(): Iterable<Object3D>;
}

/** The part of a renderer used by {@link precompileFade} (e.g. `WebGLRenderer`). */
export interface FadeShaderCompiler {
  compile(scene: Object3D, camera: Camera, targetScene?: Scene | null): unknown;
  compileAsync?(scene: Object3D, camera: Camera, targetScene?: Scene | null): Promise<unknown>;
  /** Shadow-pass materials are precompiled only when shadows are enabled. */
  shadowMap?: { enabled: boolean; type?: number | undefined };
  getRenderTarget?(): WebGLRenderTarget | null;
  setRenderTarget?(target: WebGLRenderTarget | null): void;
}

/** Result of {@link precompileFade}. */
export interface PrecompileFadeResult {
  /** Distinct (material, vertex layout) combinations found. */
  variants: number;
  /** Fade clones compiled (each variant's clones for every fade level and direction). */
  materials: number;
  /**
   * Variants whose own (non-fading) material was compiled too, for levels and proxy variants
   * that have not been drawn yet (one per variant).
   */
  baseMaterials: number;
  /** Dithering shadow-pass (depth / distance) materials compiled. */
  shadowMaterials: number;
  /**
   * Non-dithering shadow-pass programs compiled for the same meshes (what three.js draws
   * their shadows with once a fade has ended), one per distinct shadow state.
   */
  baseShadowMaterials: number;
}

/** Whether `object` implements {@link FadeSource}. */
export function isFadeSource(object: unknown): object is FadeSource {
  return (
    typeof object === 'object' &&
    object !== null &&
    typeof (object as Partial<FadeSource>).fadeObjects === 'function'
  );
}

/**
 * Precompiles the cross-fade materials of `AutoLod` / `Hlod` objects so that fades do not
 * stall the frame in which they start.
 *
 * Fading meshes are drawn with shared dithering clones of their materials (see
 * `FadeMaterialCache`), also in the shadow pass. Without this, each clone is compiled and set
 * up by the renderer when a fade first uses it, which can take tens of milliseconds at a big
 * switch. This creates all clones of the materials that may fade, puts them on temporary
 * meshes (one per material and vertex layout, sharing the geometry) and compiles those with
 * `renderer.compileAsync` (`KHR_parallel_shader_compile`; falls back to `compile`), using the
 * lights, fog and environment of `scene`.
 *
 * The own materials of those meshes are compiled as well: a level or proxy variant that has
 * not been drawn yet (e.g. the coarsest level, or the baked proxy of an HLOD node) would
 * otherwise compile its program when it first appears, during or right after a fade.
 *
 * When `renderer.shadowMap.enabled` and `scene` has shadow-casting lights, the dithering
 * depth (directional / spot) and distance (point) materials of shadow-casting meshes (with
 * `VSMShadowMap` also shadow-receiving ones, which VSM draws into the shadow map), and the
 * plain ones three.js draws them with when they do not fade, are compiled too, the way the
 * shadow pass draws them (a render target bound: no tone mapping, linear output; the scene's
 * lights but no fog or environment), so that the same programs are built.
 *
 * On `WebGPURenderer` this can take seconds with many materials (each clone is set up on its
 * own), in short tasks: do not wait for it before showing the scene. A fade that starts earlier
 * only sets up what it needs itself.
 *
 * Call it after building and after setting up lights, fog and shadows (programs depend on
 * them), with the scene and camera that will be rendered.
 *
 * @param sources The objects that may fade; defaults to every {@link FadeSource} in `scene`.
 */
export async function precompileFade(
  renderer: FadeShaderCompiler,
  scene: Scene,
  camera: Camera,
  sources?: Iterable<FadeSource>,
): Promise<PrecompileFadeResult> {
  const list: FadeSource[] = sources ? [...sources] : [];
  const kinds = new Set<ShadowKind>();
  scene.traverse((object) => {
    if (!sources && isFadeSource(object)) list.push(object);
    const light = object as Light & { isPointLight?: boolean };
    if (light.isLight && light.castShadow && light.visible) {
      kinds.add(light.isPointLight ? 'distance' : 'depth');
    }
  });
  // Node-based renderers (WebGPURenderer) build shadow programs from the material itself.
  const nodeBased = (renderer as { isWebGPURenderer?: boolean }).isWebGPURenderer === true;
  const shadows =
    !nodeBased &&
    renderer.shadowMap?.enabled === true &&
    renderer.setRenderTarget !== undefined &&
    renderer.getRenderTarget !== undefined;
  if (!shadows) kinds.clear();
  const vsm = renderer.shadowMap?.type === VSMShadowMap;
  // three.js does not render point-light shadows with VSM.
  if (vsm) kinds.delete('distance');

  const staging: Staging = {
    group: new Group(),
    shadowGroup: new Group(),
    seen: new Set(),
    vsm,
    plainShadows: new Set(),
    result: {
      variants: 0,
      materials: 0,
      baseMaterials: 0,
      shadowMaterials: 0,
      baseShadowMaterials: 0,
    },
  };
  for (const source of list) {
    for (const object of source.fadeObjects()) {
      object.traverse((child) => {
        if (!(child instanceof Mesh)) return;
        const mesh = child as Mesh;
        // A mesh that is fading shows clones: stage its own materials.
        const materials = [mesh.material].flat().map((m) => fadeMaterialCache.sourceOf(m));
        const target: StagedMesh = {
          mesh,
          materials,
          drawn: drawnMaterials(mesh, materials),
          layout: layoutKey(mesh),
          // Level meshes of an InstancedLod fade per instance: one clone per material.
          instanced:
            (mesh as Partial<InstancedMesh>).isInstancedMesh === true &&
            mesh.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE) !== undefined,
        };
        stageMaterials(staging, target);
        // VSM also draws shadow receivers into the shadow map.
        if (!mesh.castShadow && !(vsm && mesh.receiveShadow)) return;
        for (const kind of kinds) stageShadows(staging, target, kind);
      });
    }
  }

  await compileStaged(renderer, scene, camera, staging);
  // The programs stay with the cached materials; do not keep the scene's textures alive.
  for (const material of staging.plainShadows) releaseTextures(material);
  return staging.result;
}

/** The temporary meshes of one {@link precompileFade} call and what they count. */
interface Staging {
  /** Meshes compiled like the scene draws them. */
  group: Group;
  /** Meshes compiled like the shadow pass draws them. */
  shadowGroup: Group;
  /** Keys of the (material, layout) combinations staged so far. */
  seen: Set<string>;
  /** Whether the shadow map is a `VSMShadowMap`. */
  vsm: boolean;
  /** Plain shadow materials staged in this call (texture references cleared afterwards). */
  plainShadows: Set<Material>;
  result: PrecompileFadeResult;
}

/** A mesh that may fade, with what decides its programs. */
interface StagedMesh {
  mesh: Mesh;
  layout: string;
  instanced: boolean;
  /** Its own materials (not fade clones). */
  materials: Material[];
  /** The ones of them that it draws something with. */
  drawn: Material[];
}

/**
 * The materials that a group of the geometry uses. HLOD proxies share one material array, and
 * their geometry may lack what the unused ones read (e.g. `uv`).
 */
function drawnMaterials(mesh: Mesh, materials: Material[]): Material[] {
  if (!Array.isArray(mesh.material)) return materials;
  const used = new Set(
    mesh.geometry.groups.filter((g) => g.count > 0).map((g) => g.materialIndex ?? 0),
  );
  return materials.filter((_, i) => used.has(i));
}

/** Adds `key` to the staged combinations; false if it was already staged. */
function firstTime(staging: Staging, key: string): boolean {
  if (staging.seen.has(key)) return false;
  staging.seen.add(key);
  return true;
}

/** Puts `materials` on stand-ins of `mesh` in `group`, with the shadow state of `base` if given. */
function stage(
  staging: Staging,
  group: Group,
  mesh: Mesh,
  materials: readonly Material[],
  base?: Material,
): void {
  for (const material of materials) {
    if (base) copyShadowState(material, base, staging.vsm);
    group.add(standIn(mesh, material));
  }
}

/** Stages the fade clones of each material of the mesh, and the material itself. */
function stageMaterials(staging: Staging, { mesh, layout, instanced, drawn }: StagedMesh): void {
  for (const base of drawn) {
    if (!firstTime(staging, `${base.uuid}|${layout}|${instanced}`)) continue;
    const clones = fadeMaterialCache.all(base, instanced);
    staging.result.variants++;
    staging.result.baseMaterials++;
    staging.result.materials += clones.length;
    stage(staging, staging.group, mesh, [...clones, base]);
  }
}

/**
 * Stages what the shadow pass of `kind` draws the mesh with: the dithering clones of its own
 * custom shadow material and that material, or otherwise the dithering stand-ins for three's
 * internal depth material and the plain one three.js uses when the mesh does not fade.
 */
function stageShadows(staging: Staging, target: StagedMesh, kind: ShadowKind): void {
  const { mesh, layout, instanced, materials } = target;
  const result = staging.result;
  const custom = ownShadowMaterial(
    kind === 'depth' ? mesh.customDepthMaterial : mesh.customDistanceMaterial,
  );
  if (custom) {
    if (!firstTime(staging, `${kind}|${custom.uuid}|${layout}|${instanced}`)) return;
    const clones = fadeMaterialCache.all(custom, instanced);
    result.shadowMaterials += clones.length;
    result.baseShadowMaterials++;
    // three.js copies the side, alpha test, maps and clipping of the mesh's material into a
    // custom shadow material too (the first material, as for the shared set).
    stage(staging, staging.shadowGroup, mesh, clones, materials[0]);
    stage(staging, staging.shadowGroup, mesh, [custom]);
    return;
  }
  for (const base of materials) {
    const variant = shadowVariantOf(base);
    if (firstTime(staging, `${kind}|${variant?.uuid ?? 'shared'}|${layout}|${instanced}`)) {
      const clones = fadeMaterialCache.allShadow(kind, variant, instanced);
      result.shadowMaterials += clones.length;
      stage(staging, staging.shadowGroup, mesh, clones, base);
    }
    // What three.js draws the shadow with when the mesh does not fade.
    const plain = plainShadowMaterial(kind, base, staging.vsm);
    if (!firstTime(staging, `${kind}|plain|${plain.key}|${layout}|${mesh.type}`)) continue;
    result.baseShadowMaterials++;
    staging.plainShadows.add(plain.material);
    staging.shadowGroup.add(standIn(mesh, plain.material));
  }
}

/**
 * Compiles the staged meshes with the lights, fog and environment of `scene`, and the shadow
 * ones the way the shadow pass draws them: into a render target, with the scene's lights but
 * without its fog and environment (three passes no scene there).
 */
async function compileStaged(
  renderer: FadeShaderCompiler,
  scene: Scene,
  camera: Camera,
  staging: Staging,
): Promise<void> {
  const compile = (objects: Object3D): Promise<unknown> =>
    renderer.compileAsync
      ? renderer.compileAsync(objects, camera, scene)
      : Promise.resolve(renderer.compile(objects, camera, scene));

  // compileAsync creates the programs synchronously and only waits for them afterwards.
  const done = [compile(staging.group)];
  if (
    staging.shadowGroup.children.length > 0 &&
    renderer.setRenderTarget &&
    renderer.getRenderTarget
  ) {
    const previous = renderer.getRenderTarget();
    const target = new WebGLRenderTarget(1, 1);
    const { fog, environment } = scene;
    try {
      renderer.setRenderTarget(target);
      scene.fog = null;
      scene.environment = null;
      done.push(compile(staging.shadowGroup));
    } finally {
      scene.fog = fog;
      scene.environment = environment;
      renderer.setRenderTarget(previous);
      target.dispose();
    }
  }
  await Promise.all(done);
}

/**
 * Plain (non-dithering) shadow materials, one per program-relevant shadow state. three.js
 * draws non-fading shadows with its own `MeshDepthMaterial` / `MeshDistanceMaterial`, copying
 * the mesh material's state into it; a material in the same state builds the same program,
 * and keeping it alive keeps that program alive for three.js to reuse.
 */
const plainShadowCache = new Map<string, Material>();

const TEXTURE_KEYS = ['map', 'alphaMap', 'displacementMap'] as const;

function plainShadowMaterial(
  kind: ShadowKind,
  material: Material,
  vsm: boolean,
): { material: Material; key: string } {
  const m = material as Material & Partial<Record<(typeof TEXTURE_KEYS)[number], Texture | null>>;
  const channel = (texture: Texture | null | undefined): string =>
    texture ? String(texture.channel) : '-';
  const side = material.shadowSide ?? (vsm ? material.side : 'flip:' + String(material.side));
  const key = [
    kind,
    side,
    material.alphaToCoverage ? 0.5 : material.alphaTest > 0 ? 1 : 0,
    ...TEXTURE_KEYS.map((k) => channel(m[k])),
    (material as { displacementScale?: number }).displacementScale === 0 ? 'd0' : 'd',
    material.clipShadows ? (material.clippingPlanes?.length ?? 0) : 0,
    material.clipIntersection,
  ].join('|');
  let plain = plainShadowCache.get(key);
  if (!plain) {
    plain = createShadowMaterial(kind);
    plain.name = `${kind} (plain shadow)`;
    plainShadowCache.set(key, plain);
  }
  copyShadowState(plain, material, vsm);
  return { material: plain, key };
}

function releaseTextures(material: Material): void {
  const m = material as unknown as Record<string, unknown>;
  for (const key of TEXTURE_KEYS) if (m[key]) m[key] = null;
  material.clippingPlanes = null;
}

/**
 * A mesh drawing `material` like `mesh` (same geometry and mesh type). Instanced meshes get a
 * one-instance stand-in (the program depends on instancing and instance colors, not the count).
 *
 * Always visible and never culled: `WebGPURenderer.compileAsync` skips what a render would not
 * draw, which leaves out levels and proxies that are hidden or outside the view for now.
 */
function standIn(mesh: Mesh, material: Material): Mesh {
  const stand = copyForCompile(mesh, material);
  stand.visible = true;
  stand.frustumCulled = false;
  return stand;
}

function copyForCompile(mesh: Mesh, material: Material): Mesh {
  const instanced = mesh as Partial<InstancedMesh>;
  if (!instanced.isInstancedMesh) {
    const stand = mesh.clone(false);
    stand.material = material;
    return stand;
  }
  const stand = new InstancedMesh(mesh.geometry, material, 1);
  stand.matrixWorld.copy(mesh.matrixWorld);
  const color = instanced.instanceColor;
  if (color) {
    stand.instanceColor = new InstancedBufferAttribute(
      new Float32Array(color.itemSize).fill(1),
      color.itemSize,
    );
  }
  return stand;
}

/** A mesh's own custom shadow material (not a dithering stand-in set by a fade). */
function ownShadowMaterial(material: Material | undefined): Material | undefined {
  if (!material || fadeMaterialCache.isShadowClone(material)) return undefined;
  return fadeMaterialCache.sourceOf(material);
}

/**
 * Approximates what makes programs of one material differ between meshes: the vertex layout
 * (attributes, color item size, morph targets and their number) and the mesh type. One mesh per material and
 * layout is compiled; a miss only means that variant is set up on its first fade.
 */
function layoutKey(mesh: Mesh): string {
  const { attributes, morphAttributes } = mesh.geometry;
  const names = Object.keys(attributes).sort().join(',');
  const morphs = Object.entries(morphAttributes)
    .map(([name, targets]) => `${name}${targets?.length ?? 0}`)
    .sort()
    .join(',');
  const colorSize = attributes.color?.itemSize ?? 0;
  return `${mesh.type}|${names}|${colorSize}|${morphs}`;
}
