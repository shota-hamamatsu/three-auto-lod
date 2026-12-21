// Half-float vertex attributes across three.js versions: reading their bits and creating ones that
// render as half floats. Internally half floats are always encoded bits in a Uint16Array.
import { BufferAttribute, DataUtils, Float16BufferAttribute } from 'three';
import type { TypedArray } from '../simplify/prepareCore.js';

// r170–r187: Float16BufferAttribute stores encoded bits in a Uint16Array and the renderers draw
// a Uint16Array as half floats only for that class. r188+: it stores plain numbers in a
// Float16Array (Float32Array where Float16Array is missing) and the renderers pick the type
// from the array alone, so a Uint16Array is drawn as integers.
let bitsAttribute: boolean | undefined;
function float16KeepsBits(): boolean {
  bitsAttribute ??= new Float16BufferAttribute(new Uint16Array(1), 1).array instanceof Uint16Array;
  return bitsAttribute;
}

type Float16Constructor = new (
  buffer: ArrayBufferLike,
  byteOffset: number,
  length: number,
) => Float32Array; // Not in the TypeScript libs yet; reads and writes plain numbers like this.
const Float16 = (globalThis as { Float16Array?: Float16Constructor }).Float16Array;

/**
 * The array of `attribute` and whether it holds half-float bits. A `Float16Array` (r188+) is
 * returned as a Uint16Array view of its bits; the Float32 fallback of r188+ as plain floats.
 */
export function attributeArray(attribute: BufferAttribute): {
  array: TypedArray;
  float16: boolean;
} {
  const array = attribute.array;
  if (Float16 && array instanceof Float16) {
    return {
      array: new Uint16Array(array.buffer, array.byteOffset, array.length),
      float16: true,
    };
  }
  const float16 =
    (attribute as { isFloat16BufferAttribute?: boolean }).isFloat16BufferAttribute === true &&
    array instanceof Uint16Array;
  return { array, float16 };
}

/**
 * An attribute that renders `bits` (encoded half floats) as half floats with the running
 * three.js: the bits themselves (r170–r187), a Float16Array view of them, or decoded Float32.
 */
export function halfFloatAttribute(
  bits: Uint16Array,
  itemSize: number,
  normalized: boolean,
): BufferAttribute {
  if (float16KeepsBits()) return new Float16BufferAttribute(bits, itemSize, normalized);
  if (Float16) {
    return new BufferAttribute(
      new Float16(bits.buffer, bits.byteOffset, bits.length),
      itemSize,
      normalized,
    );
  }
  const array = new Float32Array(bits.length);
  for (let i = 0; i < bits.length; i++) array[i] = DataUtils.fromHalfFloat(bits[i]!);
  return new BufferAttribute(array, itemSize, normalized);
}
