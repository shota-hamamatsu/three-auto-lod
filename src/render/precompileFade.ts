import { Group, Mesh } from 'three';
import type { Camera, Material, Object3D, Scene } from 'three';
import { fadeMaterialCache } from './crossFade.js';

/** An object whose parts may cross-fade (`AutoLod`, `Hlod`). */
export interface FadeSource {
  /** The objects that may be faded (every `Mesh` in their subtrees). */
  fadeObjects(): Iterable<Object3D>;
}

/** The part of a renderer used by {@link precompileFade} (e.g. `WebGLRenderer`). */
export interface FadeShaderCompiler {
  compile(scene: Object3D, camera: Camera, targetScene?: Scene | null): unknown;
  compileAsync?(scene: Object3D, camera: Camera, targetScene?: Scene | null): Promise<unknown>;
}

/** Result of {@link precompileFade}. */
export interface PrecompileFadeResult {
  /** Distinct (material, vertex layout) combinations found. */
  variants: number;
  /** Fade clones compiled (each variant's clones for every fade level and direction). */
  materials: number;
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
 * `FadeMaterialCache`). Without this, each clone is compiled and set up by the renderer when
 * a fade first uses it, which can take tens of milliseconds at a big switch. This creates all
 * clones of the materials that may fade, puts them on temporary meshes (one per material and
 * vertex layout, sharing the geometry), and compiles the scene once with
 * `renderer.compileAsync` (`KHR_parallel_shader_compile`; falls back to `compile`). The
 * temporary meshes are removed right after the (synchronous) start of the compilation. The
 * scene's own materials are compiled too, as with `renderer.compile`.
 *
 * Call it after building and after adding lights, fog and shadows (programs depend on them),
 * with the scene and camera that will be rendered.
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
  if (!sources) {
    scene.traverse((object) => {
      if (isFadeSource(object)) list.push(object);
    });
  }

  const staging = new Group();
  staging.name = 'fade-precompile';
  const seen = new Set<string>();
  for (const source of list) {
    for (const object of source.fadeObjects()) {
      object.traverse((child) => {
        if (!(child instanceof Mesh)) return;
        const mesh = child as Mesh;
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const material of materials) {
          // A mesh that is fading shows clones; stage its own material.
          const base = fadeMaterialCache.sourceOf(material);
          const key = variantKey(mesh, base);
          if (seen.has(key)) continue;
          seen.add(key);
          for (const clone of fadeMaterialCache.all(base)) {
            const stand = mesh.clone(false);
            stand.material = clone;
            staging.add(stand);
          }
        }
      });
    }
  }

  let done: Promise<unknown>;
  scene.add(staging);
  try {
    // compileAsync creates the programs synchronously and only waits for them afterwards,
    // so the temporary meshes can be removed right away.
    done = renderer.compileAsync
      ? renderer.compileAsync(scene, camera)
      : Promise.resolve(renderer.compile(scene, camera));
  } finally {
    scene.remove(staging);
  }
  await done;
  return { variants: seen.size, materials: staging.children.length };
}

/**
 * Approximates what makes the program of `material` on `mesh` differ: the material itself and
 * the mesh's vertex layout (attributes, color item size, morph targets, mesh type). One mesh
 * per key is compiled; a miss only means that variant is set up on its first fade.
 */
function variantKey(mesh: Mesh, material: Material): string {
  const { attributes, morphAttributes } = mesh.geometry;
  const names = Object.keys(attributes).sort().join(',');
  const morphs = Object.keys(morphAttributes).sort().join(',');
  const colorSize = attributes.color?.itemSize ?? 0;
  return `${material.uuid}|${mesh.type}|${names}|${colorSize}|${morphs}`;
}
