// The level meshes of a skinned or morphed mesh: they follow the pose of the original (level 0).
import { Mesh, SkinnedMesh } from 'three';
import type { BufferGeometry, Material, Object3D } from 'three';

/** @internal */
export function isSkinnedMesh(object: Object3D | undefined): object is SkinnedMesh {
  return (object as Partial<SkinnedMesh> | undefined)?.isSkinnedMesh === true;
}

/**
 * A mesh drawing `geometry` in place of `mesh`: a `SkinnedMesh` bound to the same skeleton if
 * `mesh` is one. See {@link shareDeformation} for what it follows.
 * @internal
 */
export function createLevelMesh(
  mesh: Mesh,
  geometry: BufferGeometry,
  material: Material | Material[],
): Mesh {
  if (!isSkinnedMesh(mesh)) return new Mesh(geometry, material);
  const level = new SkinnedMesh(geometry, material);
  level.bindMode = mesh.bindMode;
  level.bindMatrix.copy(mesh.bindMatrix);
  level.bindMatrixInverse.copy(mesh.bindMatrixInverse);
  level.skeleton = mesh.skeleton;
  return level;
}

/**
 * Makes `level` follow the deformation of `mesh`: the same array of morph influences (animations
 * write into it), and for skinned meshes the same bounds, so that recomputing those of any level
 * (`computeBoundingSphere()` after a pose change) updates the frustum culling of all.
 * @internal
 */
export function shareDeformation(mesh: Mesh, level: Mesh): void {
  if (mesh.morphTargetInfluences) level.morphTargetInfluences = mesh.morphTargetInfluences;
  if (mesh.morphTargetDictionary) level.morphTargetDictionary = mesh.morphTargetDictionary;
  if (!isSkinnedMesh(mesh) || !isSkinnedMesh(level)) return;
  for (const key of ['boundingBox', 'boundingSphere'] as const) {
    Object.defineProperty(level, key, {
      configurable: true,
      enumerable: true,
      get: () => mesh[key],
      set: (value: never) => {
        mesh[key] = value;
      },
    });
  }
}
