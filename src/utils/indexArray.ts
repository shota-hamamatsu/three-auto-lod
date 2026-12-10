// Index arrays: 16 bit when every vertex index fits, 32 bit otherwise. No three.js (used in workers).

/** A new index array of `length` for a geometry of `vertexCount` vertices. */
export function indexArray(length: number, vertexCount: number): Uint16Array | Uint32Array {
  return vertexCount > 65535 ? new Uint32Array(length) : new Uint16Array(length);
}

/** `indices` as 16 bit when every index of `vertexCount` vertices fits (a copy), otherwise as is. */
export function fitIndices(
  indices: Uint16Array | Uint32Array,
  vertexCount: number,
): Uint16Array | Uint32Array {
  return vertexCount > 65535 || indices instanceof Uint16Array
    ? indices
    : Uint16Array.from(indices);
}
