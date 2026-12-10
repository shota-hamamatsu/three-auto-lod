import { BufferAttribute, BufferGeometry } from 'three';
import { toBufferAttribute } from '../../src/simplify/simplifyGeometry.js';
import {
  createMergeJob,
  type MaterialTable,
  type MergeItem,
  type MergeOptions,
} from '../../src/hlod/mergeMeshes.js';
import { mergeArrays } from '../../src/simplify/mergeCore.js';

/**
 * Merges `items` on the calling thread, as `buildHlod` does in a worker (see `createMergeJob`),
 * into a three.js geometry.
 */
export function mergeMeshes(
  items: readonly MergeItem[],
  table: MaterialTable,
  options: MergeOptions = {},
): BufferGeometry {
  const job = createMergeJob(items, table, options);
  const raw = mergeArrays(job.geometries, job.inputs, {
    bake: options.bake !== undefined,
    atlas: options.atlas ?? false,
  });
  const merged = new BufferGeometry();
  for (const [name, a] of Object.entries(raw.attributes)) {
    merged.setAttribute(name, toBufferAttribute(a));
  }
  merged.setIndex(new BufferAttribute(raw.index as Uint32Array, 1));
  for (const g of raw.groups) merged.addGroup(g.start, g.count, g.materialIndex);
  return merged;
}
