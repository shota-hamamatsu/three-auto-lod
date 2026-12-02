import type { BufferGeometry, Object3D } from 'three';
import { Mesh } from 'three';

/**
 * Returns the number of triangles in a single geometry.
 * Uses the index if present, otherwise the position attribute.
 */
export function countGeometryTriangles(geometry: BufferGeometry): number {
  const index = geometry.getIndex();
  if (index) return Math.floor(index.count / 3);
  const position = geometry.getAttribute('position');
  return position ? Math.floor(position.count / 3) : 0;
}

/**
 * Returns the total number of triangles of all meshes in an object hierarchy.
 * Useful as a metric when comparing LoD levels.
 */
export function countTriangles(root: Object3D): number {
  let total = 0;
  root.traverse((child) => {
    if (child instanceof Mesh) {
      total += countGeometryTriangles(child.geometry as BufferGeometry);
    }
  });
  return total;
}
