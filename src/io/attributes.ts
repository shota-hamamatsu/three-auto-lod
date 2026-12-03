import { BufferAttribute, Float16BufferAttribute } from 'three';
import type { BufferGeometry, InterleavedBufferAttribute } from 'three';
import type { WeldedAttribute } from '../simplify/prepareCore.js';
import type { ArrayRef, ContainerReader, ContainerWriter } from './container.js';

/** A vertex attribute in exported data. */
export interface AttributeData {
  name: string;
  array: ArrayRef;
  itemSize: number;
  normalized: boolean;
  float16: boolean;
}

/** Exports the (non-interleaved) attributes of a geometry. */
export function writeAttributes(
  writer: ContainerWriter,
  geometry: BufferGeometry,
): AttributeData[] {
  return Object.entries(geometry.attributes).map(([name, attribute]) => {
    if ((attribute as Partial<InterleavedBufferAttribute>).isInterleavedBufferAttribute) {
      throw new Error(`Cannot export the interleaved attribute "${name}".`);
    }
    const a = attribute as BufferAttribute;
    return {
      name,
      array: writer.add(a.array),
      itemSize: a.itemSize,
      normalized: a.normalized,
      float16: (a as { isFloat16BufferAttribute?: boolean }).isFloat16BufferAttribute === true,
    };
  });
}

/** Reads exported attributes as {@link WeldedAttribute}s (plain arrays). */
export function readAttributes(
  reader: ContainerReader<unknown>,
  data: readonly AttributeData[],
): Record<string, WeldedAttribute> {
  const attributes: Record<string, WeldedAttribute> = {};
  for (const a of data) {
    attributes[a.name] = {
      array: reader.get(a.array),
      itemSize: a.itemSize,
      normalized: a.normalized,
      float16: a.float16,
    };
  }
  return attributes;
}

/** Wraps a plain attribute in a `BufferAttribute` (no copy). */
export function toBufferAttribute(a: WeldedAttribute): BufferAttribute {
  return a.float16
    ? new Float16BufferAttribute(a.array as Uint16Array, a.itemSize, a.normalized)
    : new BufferAttribute(a.array, a.itemSize, a.normalized);
}

/** Reads an index array, checking its type. */
export function readIndex(
  reader: ContainerReader<unknown>,
  ref: ArrayRef,
): Uint16Array | Uint32Array {
  const array = reader.get(ref);
  if (!(array instanceof Uint16Array || array instanceof Uint32Array)) {
    throw new Error('Corrupt three-auto-lod data (index is not Uint16 / Uint32).');
  }
  return array;
}
