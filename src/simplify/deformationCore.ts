// How vertices move under skinning and morph targets: their displacements in a few probe poses.
// Must not import three.js: this module runs inside the simplification worker.
import { morphKey } from './morphKey.js';
import type { RawAttribute } from './prepareCore.js';

/** Probe poses of a skinned mesh. */
export const SKIN_POSES = 4;
/** Most probe poses for the morph targets of a mesh. */
export const MORPH_POSES = 16;
/** Most directions for the simplifier that stand for the morph targets. */
const MORPH_STREAMS = 4;
/** Angle by which every joint is bent in the probe poses. */
const JOINT_ANGLE = Math.PI / 4;

/** How a mesh deforms, as displacements of its vertices (3 floats each, in local units). */
export interface Deformation {
  /** The mesh with every joint bent (a few times differently), and with each morph target. */
  poses: Float32Array[];
  /**
   * The same in fewer arrays, for the simplifier (which takes 32 attributes at most): many
   * morph targets are combined.
   */
  streams: Float32Array[];
}

type Decode = (attribute: RawAttribute, components: number) => Float32Array;

/** The probe poses of a mesh, or null when it has no skinning attributes or morph targets. */
export function probePoses(
  attributes: Record<string, RawAttribute>,
  positions: Float32Array,
  morphTargetsRelative: boolean,
  decode: Decode,
): Deformation | null {
  const skin = skinPoses(attributes, positions, decode);
  const morph = morphPoses(attributes, positions, morphTargetsRelative, decode);
  if (skin.length + morph.length === 0) return null;
  return { poses: [...skin, ...morph], streams: [...skin, ...project(morph)] };
}

/**
 * Poses the mesh like its skeleton would. The skeleton is not part of the geometry, but the
 * weights show it: two bones that share vertices meet in a joint at the center of those
 * vertices. The strongest joints connect the bones to a tree, in which every joint is bent.
 */
function skinPoses(
  attributes: Record<string, RawAttribute>,
  positions: Float32Array,
  decode: Decode,
): Float32Array[] {
  const { skinIndex, skinWeight } = attributes;
  if (!skinIndex || !skinWeight) return [];
  const skin: Skin = {
    influences: Math.min(skinIndex.itemSize, skinWeight.itemSize, 4),
    bones: new Float32Array(),
    weights: new Float32Array(),
  };
  skin.bones = decode(skinIndex, skin.influences);
  skin.weights = decode(skinWeight, skin.influences);
  normalize(skin);
  const joints = findJoints(skin, positions);
  if (joints.length === 0) return [];
  return Array.from({ length: SKIN_POSES }, (_, pose) =>
    displacements(skin, positions, bendJoints(joints, pose)),
  );
}

interface Skin {
  influences: number;
  bones: Float32Array;
  weights: Float32Array;
}

/** A joint of the tree: `bone` turns around `pivot` relative to `parent`. */
interface Joint {
  bone: number;
  parent: number;
  pivot: [number, number, number];
}

/** Scales the weights of each vertex to a sum of 1 (all 0 stays 0). */
function normalize({ influences, weights }: Skin): void {
  for (let o = 0; o < weights.length; o += influences) {
    let total = 0;
    for (let i = 0; i < influences; i++) total += weights[o + i] as number;
    if (!(total > 0)) continue;
    for (let i = 0; i < influences; i++) weights[o + i] = (weights[o + i] as number) / total;
  }
}

/** The joints between the bones, parents before children. */
function findJoints({ influences, bones, weights }: Skin, positions: Float32Array): Joint[] {
  interface Blend {
    a: number;
    b: number;
    weight: number;
    sum: [number, number, number];
  }
  const blends = new Map<string, Blend>();
  const totals = new Map<number, number>();
  const count = positions.length / 3;
  for (let v = 0; v < count; v++) {
    const o = v * influences;
    for (let i = 0; i < influences; i++) {
      const wi = weights[o + i] as number;
      if (wi <= 0) continue;
      const bi = bones[o + i] as number;
      totals.set(bi, (totals.get(bi) ?? 0) + wi);
      for (let j = i + 1; j < influences; j++) {
        const weight = wi * (weights[o + j] as number);
        const bj = bones[o + j] as number;
        if (weight <= 0 || bi === bj) continue;
        const [a, b] = bi < bj ? [bi, bj] : [bj, bi];
        const key = `${a},${b}`;
        let blend = blends.get(key);
        if (!blend) blends.set(key, (blend = { a, b, weight: 0, sum: [0, 0, 0] }));
        blend.weight += weight;
        for (let c = 0; c < 3; c++) {
          (blend.sum as number[])[c]! += weight * (positions[v * 3 + c] as number);
        }
      }
    }
  }

  // Prim's algorithm: grow each tree from its heaviest bone along the strongest blend.
  const edges = [...blends.values()].sort((x, y) => y.weight - x.weight);
  const joints: Joint[] = [];
  const reached = new Set<number>();
  for (const [root] of [...totals].sort((x, y) => y[1] - x[1])) {
    if (reached.has(root)) continue;
    reached.add(root);
    for (;;) {
      const edge = edges.find((e) => reached.has(e.a) !== reached.has(e.b));
      if (!edge) break;
      const [parent, bone] = reached.has(edge.a) ? [edge.a, edge.b] : [edge.b, edge.a];
      reached.add(bone);
      const [x, y, z] = edge.sum;
      joints.push({
        bone,
        parent,
        pivot: [x / edge.weight, y / edge.weight, z / edge.weight],
      });
    }
  }
  return joints;
}

/** Row-major 3x4 matrix. */
type Affine = number[];
const IDENTITY: Affine = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

/** The matrix of each bone (identity if missing) with every joint bent, differently per `pose`. */
function bendJoints(joints: readonly Joint[], pose: number): Map<number, Affine> {
  const matrices = new Map<number, Affine>();
  for (const { bone, parent, pivot } of joints) {
    const rotation = rotationAround(pivot, unitVector(bone * SKIN_POSES + pose), JOINT_ANGLE);
    matrices.set(bone, multiply(matrices.get(parent) ?? IDENTITY, rotation));
  }
  return matrices;
}

function displacements(
  { influences, bones, weights }: Skin,
  positions: Float32Array,
  matrices: ReadonlyMap<number, Affine>,
): Float32Array {
  const out = new Float32Array(positions.length);
  for (let v = 0; v < positions.length / 3; v++) {
    const x = positions[v * 3] as number;
    const y = positions[v * 3 + 1] as number;
    const z = positions[v * 3 + 2] as number;
    let dx = 0;
    let dy = 0;
    let dz = 0;
    for (let i = 0; i < influences; i++) {
      const w = weights[v * influences + i] as number;
      const m = w > 0 ? matrices.get(bones[v * influences + i] as number) : undefined;
      if (!m) continue;
      dx += w * (m[0]! * x + m[1]! * y + m[2]! * z + m[3]! - x);
      dy += w * (m[4]! * x + m[5]! * y + m[6]! * z + m[7]! - y);
      dz += w * (m[8]! * x + m[9]! * y + m[10]! * z + m[11]! - z);
    }
    out[v * 3] = dx;
    out[v * 3 + 1] = dy;
    out[v * 3 + 2] = dz;
  }
  return out;
}

function rotationAround(
  [px, py, pz]: readonly [number, number, number],
  [x, y, z]: readonly [number, number, number],
  angle: number,
): Affine {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const t = 1 - c;
  const r = [
    [t * x * x + c, t * x * y - s * z, t * x * z + s * y],
    [t * x * y + s * z, t * y * y + c, t * y * z - s * x],
    [t * x * z - s * y, t * y * z + s * x, t * z * z + c],
  ];
  const pivot = [px, py, pz];
  return r.flatMap(([a, b, d], i) => [a!, b!, d!, pivot[i]! - (a! * px + b! * py + d! * pz)]);
}

function multiply(a: Affine, b: Affine): Affine {
  const out: Affine = [];
  for (let r = 0; r < 12; r += 4) {
    for (let c = 0; c < 4; c++) {
      out.push(
        a[r]! * b[c]! + a[r + 1]! * b[4 + c]! + a[r + 2]! * b[8 + c]! + (c === 3 ? a[r + 3]! : 0),
      );
    }
  }
  return out;
}

/**
 * The displacements of the morph targets. Beyond {@link MORPH_POSES}, several targets share a
 * pose, neighbours in the list (which often move the same part) in different ones.
 */
function morphPoses(
  attributes: Record<string, RawAttribute>,
  positions: Float32Array,
  relative: boolean,
  decode: Decode,
): Float32Array[] {
  const poses: Float32Array[] = [];
  for (let t = 0; ; t++) {
    const target = attributes[morphKey('position', t)];
    if (!target) return poses;
    const values = decode(target, 3);
    const pose = (poses[t % MORPH_POSES] ??= new Float32Array(positions.length));
    for (let i = 0; i < pose.length; i++) {
      pose[i]! += values[i]! - (relative ? 0 : positions[i]!);
    }
  }
}

/**
 * Combines `poses` to at most {@link MORPH_STREAMS} with pseudo-random signs. Differences between
 * vertices stay about as large as over all poses together (a random projection).
 */
function project(poses: readonly Float32Array[]): readonly Float32Array[] {
  if (poses.length <= MORPH_STREAMS) return poses;
  return Array.from({ length: MORPH_STREAMS }, (_, s) => {
    const stream = new Float32Array(poses[0]!.length);
    poses.forEach((pose, p) => {
      const sign = randomFrom(p * MORPH_STREAMS + s)() < 0.5 ? 1 : -1;
      const factor = sign / Math.sqrt(MORPH_STREAMS);
      for (let i = 0; i < stream.length; i++) stream[i]! += pose[i]! * factor;
    });
    return stream;
  });
}

function unitVector(seed: number): [number, number, number] {
  const random = randomFrom(seed);
  const z = random() * 2 - 1;
  const angle = random() * 2 * Math.PI;
  const r = Math.sqrt(1 - z * z);
  return [r * Math.cos(angle), r * Math.sin(angle), z];
}

/** Deterministic random numbers in [0, 1) (mulberry32): the same in every thread and build. */
function randomFrom(seed: number): () => number {
  let state = Math.imul(seed + 1, 0x9e3779b1);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
