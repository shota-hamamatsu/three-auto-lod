import {
  Bone,
  CylinderGeometry,
  Float32BufferAttribute,
  Group,
  MeshBasicMaterial,
  Skeleton,
  SkinnedMesh,
  SphereGeometry,
  Uint16BufferAttribute,
} from 'three';
import type { BufferGeometry } from 'three';

/** Displacement in y of the morph target of {@link morphedSphere} (relative) at `x`. */
export const bulge = (x: number): number => Math.max(0, x) ** 2;

/** A unit sphere with one relative morph target. */
export function morphedSphere(): BufferGeometry {
  const geometry = new SphereGeometry(1, 64, 32);
  addBulge(geometry);
  return geometry;
}

export function addBulge(geometry: BufferGeometry): void {
  const position = geometry.getAttribute('position');
  const values = new Float32Array(position.count * 3);
  for (let v = 0; v < position.count; v++) values[v * 3 + 1] = bulge(position.getX(v));
  geometry.morphTargetsRelative = true;
  geometry.morphAttributes.position = [new Float32BufferAttribute(values, 3)];
}

/**
 * A vertical arm (y from 0 to 4) of two bones that bends at y = 2, named `arm`, with the bones
 * `lower` and `upper` (as children of the mesh if `bonesInMesh`, next to it otherwise).
 */
export function skinnedArm(options: { bonesInMesh?: boolean; morphed?: boolean } = {}): {
  root: Group;
  mesh: SkinnedMesh;
  lower: Bone;
  upper: Bone;
} {
  const geometry = new CylinderGeometry(0.4, 0.4, 4, 24, 48, true).translate(0, 2, 0);
  const position = geometry.getAttribute('position');
  const indices: number[] = [];
  const weights: number[] = [];
  for (let v = 0; v < position.count; v++) {
    const upper = Math.min(1, Math.max(0, position.getY(v) - 1.5));
    indices.push(0, 1, 0, 0);
    weights.push(1 - upper, upper, 0, 0);
  }
  geometry.setAttribute('skinIndex', new Uint16BufferAttribute(indices, 4));
  geometry.setAttribute('skinWeight', new Float32BufferAttribute(weights, 4));
  if (options.morphed) addBulge(geometry);

  const mesh = new SkinnedMesh(geometry, new MeshBasicMaterial());
  mesh.name = 'arm';
  const lower = new Bone();
  lower.name = 'lower';
  const upper = new Bone();
  upper.name = 'upper';
  upper.position.y = 2;
  lower.add(upper);
  const root = new Group();
  root.add(mesh);
  (options.bonesInMesh ? mesh : root).add(lower);
  root.updateMatrixWorld(true);
  mesh.bind(new Skeleton([lower, upper]));
  return { root, mesh, lower, upper };
}
