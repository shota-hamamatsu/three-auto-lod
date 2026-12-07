import type { Object3D } from 'three';

/**
 * Copies what decides how `source` is drawn (shadows, render order, culling, layers and its
 * custom shadow materials) to `target`, an object that draws it in its place (a LoD level).
 * @internal
 */
export function copyDrawState(source: Object3D, target: Object3D): void {
  target.castShadow = source.castShadow;
  target.receiveShadow = source.receiveShadow;
  target.renderOrder = source.renderOrder;
  target.frustumCulled = source.frustumCulled;
  target.layers.mask = source.layers.mask;
  target.customDepthMaterial = source.customDepthMaterial;
  target.customDistanceMaterial = source.customDistanceMaterial;
}

/**
 * Copies the custom shadow materials of `source` to its clone: `Object3D.copy` (and so
 * `clone()`) leaves them out.
 * @internal
 */
export function copyShadowMaterials(source: Object3D, clone: Object3D): void {
  clone.customDepthMaterial = source.customDepthMaterial;
  clone.customDistanceMaterial = source.customDistanceMaterial;
}
