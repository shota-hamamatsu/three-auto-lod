import { BatchedMesh, Group, InstancedMesh, Matrix4, Mesh, Vector3 } from 'three';
import type { BufferGeometry, Material, Object3D } from 'three';

export type GridMode = 'copies' | 'InstancedMesh' | 'BatchedMesh';

/**
 * Draws an N x N grid of `source` with instancing instead of copies: one `InstancedMesh` per
 * mesh, or one `BatchedMesh` per material and vertex layout (meshes with several materials
 * become `InstancedMesh`). Each instance is a mesh of one grid cell (offset x world matrix).
 */
export function createInstancedGrid(
  source: Object3D,
  n: number,
  spacing: number,
  mode: Exclude<GridMode, 'copies'>,
): Group {
  source.updateMatrixWorld(true);
  const offsets: Matrix4[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const offset = new Vector3((i - (n - 1) / 2) * spacing, 0, (j - (n - 1) / 2) * spacing);
      offsets.push(new Matrix4().makeTranslation(offset.x, offset.y, offset.z));
    }
  }
  const meshes: Mesh[] = [];
  source.traverse((o) => {
    const mesh = o as Mesh & { isSkinnedMesh?: boolean };
    if (o instanceof Mesh && !mesh.isSkinnedMesh && o.visible) meshes.push(o as Mesh);
  });

  const group = new Group();
  group.name = `${source.name} (${mode})`;
  const batches = new Map<string, Mesh[]>();
  for (const mesh of meshes) {
    if (mode === 'InstancedMesh' || Array.isArray(mesh.material)) {
      group.add(instanced(mesh, offsets));
      continue;
    }
    const key = `${mesh.material.uuid}|${layoutOf(mesh.geometry)}`;
    batches.set(key, [...(batches.get(key) ?? []), mesh]);
  }
  for (const list of batches.values()) group.add(batched(list, offsets));
  return group;
}

function instanced(mesh: Mesh, offsets: Matrix4[]): InstancedMesh {
  const result = new InstancedMesh(mesh.geometry, mesh.material, offsets.length);
  result.name = mesh.name;
  result.castShadow = mesh.castShadow;
  result.receiveShadow = mesh.receiveShadow;
  const matrix = new Matrix4();
  offsets.forEach((offset, i) => {
    result.setMatrixAt(i, matrix.multiplyMatrices(offset, mesh.matrixWorld));
  });
  return result;
}

function batched(meshes: Mesh[], offsets: Matrix4[]): BatchedMesh {
  let vertices = 0;
  let indices = 0;
  for (const mesh of meshes) {
    vertices += mesh.geometry.getAttribute('position').count;
    indices += mesh.geometry.getIndex()?.count ?? 0;
  }
  const first = meshes[0] as Mesh;
  const result = new BatchedMesh(
    meshes.length * offsets.length,
    vertices,
    Math.max(indices, 1),
    first.material as Material,
  );
  result.name = meshes.map((m) => m.name).join('+');
  result.castShadow = first.castShadow;
  result.receiveShadow = first.receiveShadow;
  const matrix = new Matrix4();
  for (const mesh of meshes) {
    const id = result.addGeometry(mesh.geometry);
    for (const offset of offsets) {
      result.setMatrixAt(result.addInstance(id), matrix.multiplyMatrices(offset, mesh.matrixWorld));
    }
  }
  return result;
}

/** Meshes can share a BatchedMesh when their attributes (and index) match. */
function layoutOf(geometry: BufferGeometry): string {
  const attributes = Object.entries(geometry.attributes)
    .map(([name, a]) => `${name}:${a.itemSize}:${a.normalized}:${a.array.constructor.name}`)
    .sort()
    .join(',');
  return `${attributes}|${geometry.getIndex() ? 'indexed' : 'flat'}`;
}
