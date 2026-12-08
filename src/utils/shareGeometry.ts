import { BufferGeometry } from 'three';

/** A draw group of a `BufferGeometry`. @internal */
export type Group = BufferGeometry['groups'][number];

/**
 * A new geometry sharing the attributes and index of `geometry` (and so their GPU buffers),
 * with copies of its draw range and bounds, and `groups` (by default those of `geometry`).
 * Disposing it in WebGL also frees the shared buffers.
 * @internal
 */
export function shareGeometry(
  geometry: BufferGeometry,
  groups: readonly Group[] = geometry.groups,
): BufferGeometry {
  const shared = new BufferGeometry();
  shared.name = geometry.name;
  shared.setIndex(geometry.getIndex());
  for (const [name, attribute] of Object.entries(geometry.attributes)) {
    shared.setAttribute(name, attribute);
  }
  for (const group of groups) shared.addGroup(group.start, group.count, group.materialIndex);
  shared.setDrawRange(geometry.drawRange.start, geometry.drawRange.count);
  shared.boundingBox = geometry.boundingBox?.clone() ?? null;
  shared.boundingSphere = geometry.boundingSphere?.clone() ?? null;
  return shared;
}
