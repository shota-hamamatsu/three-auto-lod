// Draw groups in saved data: `[start, count, materialIndex]` per group.
import type { BufferGeometry } from 'three';
import type { Group } from '../utils/shareGeometry.js';

/** `[start, count, materialIndex]` per group. */
export type SavedGroups = [number, number, number][];

/** The groups of `geometry` as saved. */
export function writeGroups(geometry: BufferGeometry): SavedGroups {
  return geometry.groups.map((g) => [g.start, g.count, g.materialIndex ?? 0]);
}

/** Groups read from saved data. */
export function readGroups(groups: SavedGroups): Group[] {
  return groups.map(([start, count, materialIndex]) => ({ start, count, materialIndex }));
}
