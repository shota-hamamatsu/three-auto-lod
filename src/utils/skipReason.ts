/**
 * Why a mesh was left out of a mesh LoD (`buildLod`) or an HLOD (`buildHlod`).
 *
 * - `skinned`: a `SkinnedMesh`.
 * - `instanced` / `batched`: an `InstancedMesh` / `BatchedMesh` (mesh LoD: with
 *   `convertInstances: false`; HLOD: always).
 * - `morph`: the geometry has morph targets.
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
