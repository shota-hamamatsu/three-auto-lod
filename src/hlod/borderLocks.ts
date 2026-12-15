// Border locking: positions that proxies must keep where meshes of different nodes meet.
import type { BufferGeometry } from 'three';
import { transformPoint } from '../simplify/mergeCore.js';
import { toRawGeometry } from '../simplify/simplifyGeometry.js';
import type { FailFast } from '../utils/failFast.js';
import type { SimplifyWorkerPool } from '../worker/SimplifyWorkerPool.js';
import type { HlodNode } from './Hlod.js';
import type { Item } from './hlodInputs.js';

/**
 * Positions each node's proxy must keep: open-border positions of its meshes that equal
 * an open-border position of a mesh outside the node (where neighbouring nodes meet).
 * Border positions are found per geometry in workers, then transformed into HLOD space
 * with the same arithmetic as the merge, so that they match bit-exactly.
 */
export async function nodeBorderLocks(
  root: HlodNode,
  nodeItems: ReadonlyMap<HlodNode, readonly Item[]>,
  pool: SimplifyWorkerPool,
  jobs: FailFast,
  slice: () => Promise<void>,
): Promise<Map<HlodNode, Float32Array>> {
  // Leaves in depth-first order: every subtree covers a contiguous range of leaf numbers.
  const leaves: HlodNode[] = [];
  const range = new Map<HlodNode, [number, number]>();
  const parent = new Map<HlodNode, HlodNode>();
  const visit = (node: HlodNode): void => {
    const first = leaves.length;
    if (node.children.length === 0) leaves.push(node);
    for (const child of node.children) {
      parent.set(child, node);
      visit(child);
    }
    range.set(node, [first, leaves.length]);
  };
  visit(root);

  const geometries = new Map<BufferGeometry, Promise<Float32Array>>();
  for (const items of nodeItems.values()) {
    await slice();
    for (const { mesh } of items) {
      if (geometries.has(mesh.geometry)) continue;
      const { raw, transfer } = toRawGeometry(mesh.geometry, {
        forTransfer: true,
        only: ['position'],
      });
      const job = pool.borderPositions(raw, transfer, jobs.signal);
      job.catch(jobs.fail);
      geometries.set(mesh.geometry, job);
    }
  }
  const borders = new Map<BufferGeometry, Float32Array>();
  for (const [geometry, job] of geometries) borders.set(geometry, await job);
  jobs.signal.throwIfAborted();

  // Leaves touching each border position (keyed by the bits of the transformed position).
  const touching = new Map<string, { position: [number, number, number]; leaves: number[] }>();
  const point = new Float32Array(3);
  const bits = new Uint32Array(point.buffer);
  for (let leafIndex = 0; leafIndex < leaves.length; leafIndex++) {
    await slice();
    for (const { mesh, matrix } of nodeItems.get(leaves[leafIndex] as HlodNode) ?? []) {
      const local = borders.get(mesh.geometry) as Float32Array;
      for (let i = 0; i < local.length; i += 3) {
        transformPoint(
          matrix.elements,
          local[i] as number,
          local[i + 1] as number,
          local[i + 2] as number,
          point,
          0,
        );
        for (let c = 0; c < 3; c++) if (point[c] === 0) point[c] = 0; // -0 -> 0
        const key = `${bits[0]},${bits[1]},${bits[2]}`;
        let entry = touching.get(key);
        if (!entry) {
          entry = {
            position: [point[0] as number, point[1] as number, point[2] as number],
            leaves: [],
          };
          touching.set(key, entry);
        }
        if (entry.leaves.at(-1) !== leafIndex) entry.leaves.push(leafIndex);
      }
    }
  }

  // A position is locked in every node that contains some, but not all, of its leaves.
  const perNode = new Map<HlodNode, Map<string, [number, number, number]>>();
  for (const [key, { position, leaves: touched }] of touching) {
    if (touched.length < 2) continue;
    await slice();
    const lo = Math.min(...touched);
    const hi = Math.max(...touched);
    for (const leafIndex of touched) {
      let node: HlodNode | undefined = leaves[leafIndex];
      while (node) {
        const [first, end] = range.get(node) as [number, number];
        if (first <= lo && hi < end) break; // contains all of them
        let set = perNode.get(node);
        if (!set) perNode.set(node, (set = new Map<string, [number, number, number]>()));
        set.set(key, position);
        node = parent.get(node);
      }
    }
  }
  const locks = new Map<HlodNode, Float32Array>();
  for (const [node, set] of perNode) {
    const array = new Float32Array(set.size * 3);
    let o = 0;
    for (const p of set.values()) {
      array[o++] = p[0];
      array[o++] = p[1];
      array[o++] = p[2];
    }
    locks.set(node, array);
  }
  return locks;
}
