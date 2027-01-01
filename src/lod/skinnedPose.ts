// Where a skinned mesh is and how large it is drawn: its bones decide that, not its own matrix.
import { Matrix4, Vector3, Vector4 } from 'three';
import type { BufferAttribute, BufferGeometry, SkinnedMesh } from 'three';

/** Vertices looked at to find the anchor of a geometry. */
const ANCHOR_SAMPLES = 4096;

/** The bone that moves most of a geometry, and the center of what it moves (unposed). */
interface Anchor {
  bone: number;
  point: Vector3;
}

const anchors = new WeakMap<BufferGeometry, Anchor | null>();

const _matrix = new Matrix4();
const _toWorld = new Matrix4();
const _index = new Vector4();
const _weight = new Vector4();
const _vertex = new Vector3();

/**
 * Sets `target` to where the posed `mesh` is in the world: the center of the part moved by its
 * main bone. Costs one matrix product, whatever the vertex count (once per geometry, up to 4,096
 * vertices are looked at). Returns false when there is no bone to follow.
 * @internal
 */
export function skinnedWorldPosition(mesh: SkinnedMesh, target: Vector3): boolean {
  let anchor = anchors.get(mesh.geometry);
  if (anchor === undefined) anchors.set(mesh.geometry, (anchor = findAnchor(mesh.geometry)));
  if (!anchor || !boneToWorld(mesh, anchor.bone, _toWorld)) return false;
  target.copy(anchor.point).applyMatrix4(_toWorld);
  return true;
}

/**
 * World scale of the posed `mesh` (geometry units to world units): the largest of its bones, or
 * of its own matrix without bones. Differs from the mesh's own scale e.g. when the armature is
 * scaled, as in many FBX exports.
 * @internal
 */
export function skinnedWorldScale(mesh: SkinnedMesh): number {
  let scale = 0;
  const count = (mesh.skeleton as SkinnedMesh['skeleton'] | undefined)?.bones.length ?? 0;
  for (let bone = 0; bone < count; bone++) {
    if (boneToWorld(mesh, bone, _toWorld)) scale = Math.max(scale, _toWorld.getMaxScaleOnAxis());
  }
  return scale > 0 ? scale : mesh.matrixWorld.getMaxScaleOnAxis();
}

/** The matrix that takes vertices moved by `bone` alone to the world, as the shader does. */
function boneToWorld(mesh: SkinnedMesh, bone: number, target: Matrix4): boolean {
  const skeleton = mesh.skeleton as SkinnedMesh['skeleton'] | undefined;
  const object = skeleton?.bones[bone];
  const inverse = skeleton?.boneInverses[bone];
  if (!object || !inverse) return false;
  _matrix.multiplyMatrices(object.matrixWorld, inverse).multiply(mesh.bindMatrix);
  target.multiplyMatrices(mesh.matrixWorld, mesh.bindMatrixInverse).multiply(_matrix);
  return true;
}

function findAnchor(geometry: BufferGeometry): Anchor | null {
  // (Vector4 also reads interleaved attributes; its types do not say so.)
  const { position, skinIndex, skinWeight } = geometry.attributes as Record<
    string,
    BufferAttribute | undefined
  >;
  if (!position || !skinIndex || !skinWeight) return null;
  const step = Math.max(1, Math.ceil(position.count / ANCHOR_SAMPLES));
  // Per bone: the weighted sum of its vertices, and of the weights.
  const sums = new Map<number, { point: Vector3; weight: number }>();
  for (let v = 0; v < position.count; v += step) {
    _vertex.fromBufferAttribute(position, v);
    _index.fromBufferAttribute(skinIndex, v);
    _weight.fromBufferAttribute(skinWeight, v);
    for (let i = 0; i < 4; i++) {
      const weight = _weight.getComponent(i);
      if (!(weight > 0)) continue;
      const bone = _index.getComponent(i);
      let sum = sums.get(bone);
      if (!sum) sums.set(bone, (sum = { point: new Vector3(), weight: 0 }));
      sum.point.addScaledVector(_vertex, weight);
      sum.weight += weight;
    }
  }
  let anchor: Anchor | null = null;
  let most = 0;
  for (const [bone, { point, weight }] of sums) {
    if (weight <= most) continue;
    most = weight;
    anchor = { bone, point: point.divideScalar(weight) };
  }
  return anchor;
}
