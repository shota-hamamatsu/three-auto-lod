// The input of an HLOD: the meshes under the root that it is made of, and their clones.
import { Matrix4, Mesh, Vector3 } from 'three';
import type { Object3D, Box3 } from 'three';
import { countGeometryTriangles } from '../utils/countTriangles.js';
import { copyShadowMaterials } from '../utils/drawState.js';
import { emptySkipCounts, meshSkipReason, type SkipReason } from '../utils/skipReason.js';
import { cloneSharingUncopyableUserData } from '../utils/userData.js';

/** A mesh of the input with its bounds, all relative to the HLOD root. */
export interface Item {
  mesh: Mesh;
  /** Mesh transform relative to the HLOD root. */
  matrix: Matrix4;
  box: Box3;
  center: Vector3;
}

/**
 * Original meshes that the HLOD of `root` is made of, with their transform relative to
 * `root`, in traversal order.
 */
export async function collectItems(
  root: Object3D,
  slice: () => Promise<void> = () => Promise.resolve(),
): Promise<{
  items: Item[];
  meshes: number;
  skipped: Record<SkipReason, number>;
  originalTriangles: number;
}> {
  root.updateMatrixWorld(true);
  const inverseRoot = new Matrix4().copy(root.matrixWorld).invert();
  const meshes: Mesh[] = [];
  root.traverse((object) => {
    if (object instanceof Mesh) meshes.push(object as Mesh);
  });
  const items: Item[] = [];
  const skipped = emptySkipCounts();
  let originalTriangles = 0;
  // 141,200 meshes (generated 200x200 city) took 113-178 ms in one task.
  for (const mesh of meshes) {
    await slice();
    const reason = skipReasonOf(mesh);
    if (reason) {
      skipped[reason]++;
      continue;
    }
    const geometry = mesh.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const matrix = new Matrix4().multiplyMatrices(inverseRoot, mesh.matrixWorld);
    const box = (geometry.boundingBox as Box3).clone().applyMatrix4(matrix);
    items.push({ mesh, matrix, box, center: box.getCenter(new Vector3()) });
    originalTriangles += countGeometryTriangles(geometry);
  }
  return { items, meshes: meshes.length, skipped, originalTriangles };
}

/** The input mesh each original mesh of an HLOD (a clone) was made from. */
const sourceMeshes = new WeakMap<Mesh, Mesh>();

/** The input mesh `original` (an original mesh of an HLOD) was cloned from, or null. */
export function sourceMeshOf(original: Mesh): Mesh | null {
  return sourceMeshes.get(original) ?? null;
}

/** A clone of an original mesh with its transform relative to the HLOD root. */
export function cloneOriginal(item: Item): Mesh {
  const source = item.mesh;
  // `clone()` runs `new Mesh()`, whose default arguments create a geometry and a material that
  // `copy` then replaces: constructing with the source's own is the same mesh in 60% of the time
  // (35,299 meshes: 180 -> 115 ms). Subclasses keep `clone()` (their constructors may differ).
  const { result: clone, shared } = cloneSharingUncopyableUserData(
    () => [source],
    () =>
      source.constructor === Mesh
        ? new Mesh(source.geometry, source.material).copy(source, false)
        : source.clone(false),
  );
  const userData = shared.get(source);
  if (userData) clone.userData = userData;
  sourceMeshes.set(clone, source);
  copyShadowMaterials(source, clone);
  clone.matrixAutoUpdate = false;
  clone.matrix.copy(item.matrix);
  clone.matrixWorldNeedsUpdate = true;
  return clone;
}

function skipReasonOf(mesh: Mesh): SkipReason | null {
  const reason = meshSkipReason(mesh);
  if (reason) return reason;
  if (!mesh.visible) return 'invisible';
  return mesh.geometry.getAttribute('position') !== undefined ? null : 'unsupported';
}
