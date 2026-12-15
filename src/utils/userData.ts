// Cloning objects whose \`userData\` three.js cannot copy (it copies it through JSON).
import type { Object3D } from 'three';

/**
 * Runs \`clone\`, which copies \`objects\` with three.js's \`Object3D.copy\`. That copies \`userData\`
 * through JSON, which throws on circular references (and BigInt). Only when it throws, the
 * \`userData\` that JSON cannot copy is set aside (an empty object in its place) while \`clone\` runs
 * again, then given back, and returned so that the copies can share it.
 * @internal
 */
export function cloneSharingUncopyableUserData<T>(
  objects: () => Iterable<Object3D>,
  clone: () => T,
): { result: T; shared: ReadonlyMap<Object3D, Object3D['userData']> } {
  try {
    return { result: clone(), shared: new Map() };
  } catch (error) {
    const shared = new Map<Object3D, Object3D['userData']>();
    for (const object of objects()) {
      if (!jsonCopyable(object.userData)) shared.set(object, object.userData);
    }
    if (shared.size === 0) throw error;
    for (const object of shared.keys()) object.userData = {};
    try {
      return { result: clone(), shared };
    } finally {
      for (const [object, userData] of shared) object.userData = userData;
    }
  }
}

function jsonCopyable(value: unknown): boolean {
  try {
    JSON.stringify(value);
    return true;
  } catch {
    return false;
  }
}
