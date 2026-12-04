import { Material } from 'three';

/** A material like the one `WebGPURenderer` sets as `scene.overrideMaterial` for shadows. */
export function shadowPassMaterial(flag = 'isShadowPassMaterial'): Material {
  const material = new Material();
  (material as unknown as Record<string, boolean>)[flag] = true;
  return material;
}
