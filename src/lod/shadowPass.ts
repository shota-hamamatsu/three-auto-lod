import type { Material, Object3D } from 'three';

/**
 * Whether `object` is being rendered in a shadow pass of `WebGPURenderer`. Unlike
 * `WebGLRenderer`, it projects the scene again with the light's shadow camera, calling
 * `LOD.update` with that camera, so a LoD would select (and start cross-fading) levels for
 * the light. The shadow pass sets `scene.overrideMaterial` to a material flagged
 * `isShadowPassMaterial` (r174+) or `isShadowNodeMaterial` (r170-r173).
 */
export function inShadowPass(object: Object3D): boolean {
  let root = object;
  while (root.parent) root = root.parent;
  const override = (root as { overrideMaterial?: Material | null }).overrideMaterial as
    | (Material & { isShadowPassMaterial?: boolean; isShadowNodeMaterial?: boolean })
    | null
    | undefined;
  return (
    !!override && (override.isShadowPassMaterial === true || override.isShadowNodeMaterial === true)
  );
}
