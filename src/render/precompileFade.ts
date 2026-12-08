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

  const staging = new Group();
  const shadowStaging = new Group();
  const seen = new Set<string>();
  let variants = 0;
  let materials = 0;
  let shadowMaterials = 0;
  let baseShadowMaterials = 0;
  /** Plain shadow materials staged in this call (texture references cleared afterwards). */
  const plainShadows = new Set<Material>();
  const vsm = renderer.shadowMap?.type === VSMShadowMap;
  // three.js does not render point-light shadows with VSM.
  if (vsm) kinds.delete('distance');
  const stage = (group: Group, mesh: Mesh, clones: Material[], base?: Material): void => {
    for (const clone of clones) {
      if (base) copyShadowState(clone, base, vsm);
      group.add(standIn(mesh, clone));
    }
  };
  for (const source of list) {
    for (const object of source.fadeObjects()) {
      object.traverse((child) => {
        if (!(child instanceof Mesh)) return;
        const mesh = child as Mesh;
        const layout = layoutKey(mesh);
        // Level meshes of an InstancedLod fade per instance: one clone per material.
        const instanced =
          (mesh as Partial<InstancedMesh>).isInstancedMesh === true &&
          mesh.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE) !== undefined;
        const clonesOf = (material: Material): Material[] =>
          instanced ? [fadeMaterialCache.instanced(material)] : fadeMaterialCache.all(material);
        const meshMaterials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const material of meshMaterials) {
          // A mesh that is fading shows clones; stage its own material.
          const base = fadeMaterialCache.sourceOf(material);
          const key = `${base.uuid}|${layout}|${instanced}`;
          if (seen.has(key)) continue;
          seen.add(key);
          variants++;
          const clones = clonesOf(base);
          materials += clones.length;
          stage(staging, mesh, [...clones, base]);
        }
        // VSM also draws shadow receivers into the shadow map.
        if (!mesh.castShadow && !(vsm && mesh.receiveShadow)) return;
        for (const kind of kinds) {
          const custom = ownShadowMaterial(
            kind === 'depth' ? mesh.customDepthMaterial : mesh.customDistanceMaterial,
          );
          if (custom) {
            const key = `${kind}|${custom.uuid}|${layout}|${instanced}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const clones = clonesOf(custom);
            shadowMaterials += clones.length;
            baseShadowMaterials++;
            // three.js copies the side, alpha test, maps and clipping of the mesh's material into
            // a custom shadow material too (the first material, as for the shared set).
            const first = meshMaterials[0];
            stage(shadowStaging, mesh, clones, first && fadeMaterialCache.sourceOf(first));
            stage(shadowStaging, mesh, [custom]);
            continue;
          }
          for (const material of meshMaterials) {
            const base = fadeMaterialCache.sourceOf(material);
            const variant = shadowVariantOf(base);
            const key = `${kind}|${variant?.uuid ?? 'shared'}|${layout}|${instanced}`;
            if (!seen.has(key)) {
              seen.add(key);
              const clones = fadeMaterialCache.allShadow(kind, variant, instanced);
              shadowMaterials += clones.length;
              stage(shadowStaging, mesh, clones, base);
            }
            // What three.js draws the shadow with when the mesh does not fade.
            const plain = plainShadowMaterial(kind, base, vsm);
            const plainKey = `${kind}|plain|${plain.key}|${layout}|${mesh.type}`;
            if (seen.has(plainKey)) continue;
            seen.add(plainKey);
            baseShadowMaterials++;
            plainShadows.add(plain.material);
            shadowStaging.add(standIn(mesh, plain.material));
          }
        }
      });
    }
  }

  const compile = (objects: Object3D, target: Scene): Promise<unknown> =>
    renderer.compileAsync
      ? renderer.compileAsync(objects, camera, target)
      : Promise.resolve(renderer.compile(objects, camera, target));

  // compileAsync creates the programs synchronously and only waits for them afterwards.
  const done = [compile(staging, scene)];
  if (shadowStaging.children.length > 0 && renderer.setRenderTarget && renderer.getRenderTarget) {
    // The shadow pass draws into a render target with the scene's lights but without its fog
    // and environment (three passes no scene there).
    const previous = renderer.getRenderTarget();
    const target = new WebGLRenderTarget(1, 1);
    const { fog, environment } = scene;
    try {
      renderer.setRenderTarget(target);
      scene.fog = null;
      scene.environment = null;
      done.push(compile(shadowStaging, scene));
    } finally {
      scene.fog = fog;
      scene.environment = environment;
      renderer.setRenderTarget(previous);
      target.dispose();
    }
  }
  await Promise.all(done);
  // The programs stay with the cached materials; do not keep the scene's textures alive.
  for (const material of plainShadows) releaseTextures(material);
  return { variants, materials, baseMaterials: variants, shadowMaterials, baseShadowMaterials };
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
 */
function standIn(mesh: Mesh, material: Material): Mesh {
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
 * (attributes, color item size, morph targets) and the mesh type. One mesh per material and
 * layout is compiled; a miss only means that variant is set up on its first fade.
 */
function layoutKey(mesh: Mesh): string {
  const { attributes, morphAttributes } = mesh.geometry;
  const names = Object.keys(attributes).sort().join(',');
  const morphs = Object.keys(morphAttributes).sort().join(',');
  const colorSize = attributes.color?.itemSize ?? 0;
  return `${mesh.type}|${names}|${colorSize}|${morphs}`;
}
