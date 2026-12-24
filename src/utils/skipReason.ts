import type { InstancedMesh, Mesh } from 'three';

/**
 * Why a mesh was left out of a mesh LoD (`buildLod`) or an HLOD (`buildHlod`).
 *
 * - `skinned`: a `SkinnedMesh` (mesh LoD: with `convertDeformed: false`; HLOD: always).
 * - `instanced` / `batched`: an `InstancedMesh` / `BatchedMesh` (mesh LoD: with
 *   `convertInstances: false`; HLOD: always).
 * - `morph`: the geometry has morph targets (mesh LoD: with `convertDeformed: false`, and always
 *   for an `InstancedMesh`; HLOD: always).
 * - `unsupported`: the geometry cannot be simplified (e.g. no positions, not triangles).
 * - `invisible`: the mesh is not visible (HLOD only).
 * - `small`: fewer triangles than `minTriangles` (mesh LoD only).
 * - `noReduction`: no level reduced the triangle count enough (mesh LoD only).
 */
export type SkipReason =
  | 'skinned'
  | 'instanced'
  | 'batched'
  | 'morph'
  | 'unsupported'
  | 'invisible'
  | 'small'
  | 'noReduction';

/**
 * Why `mesh` cannot get a LoD of its own, whatever its geometry: skinning, morph targets, or
 * being an `InstancedMesh` or a `BatchedMesh`, unless allowed. `null` otherwise.
 * @internal
 */
export function meshSkipReason(
  mesh: Mesh,
  allow: { instanced?: boolean; deformed?: boolean } = {},
): SkipReason | null {
  const flags = mesh as Partial<
    Record<'isSkinnedMesh' | 'isInstancedMesh' | 'isBatchedMesh', boolean>
  >;
  if (flags.isSkinnedMesh && !allow.deformed) return 'skinned';
  if (flags.isInstancedMesh && !allow.instanced) return 'instanced';
  if (flags.isBatchedMesh) return 'batched';
  // The instances of an InstancedLod share one set of influences, which it does not forward.
  const deformed = allow.deformed && !flags.isInstancedMesh;
  if (Object.keys(mesh.geometry.morphAttributes).length > 0 && !deformed) return 'morph';
  if ((mesh as Partial<InstancedMesh>).morphTexture) return 'morph';
  return null;
}

/** A count of 0 for every {@link SkipReason}. @internal */
export function emptySkipCounts(): Record<SkipReason, number> {
  return {
    skinned: 0,
    instanced: 0,
    batched: 0,
    morph: 0,
    unsupported: 0,
    invisible: 0,
    small: 0,
    noReduction: 0,
  };
}
