import { BufferAttribute, DataUtils, Float16BufferAttribute } from 'three';
import { describe, expect, it } from 'vitest';
import { attributeArray, halfFloatAttribute, setHalfFloatBits } from '../../src/utils/halfFloat.js';

const bits = new Uint16Array([0.5, -2, 1, 0.25].map((v) => DataUtils.toHalfFloat(v)));

describe('halfFloatAttribute', () => {
  it('renders the bits as half floats on the running three.js version', () => {
    const attribute = halfFloatAttribute(bits, 2, false);
    expect([0, 1].flatMap((i) => [attribute.getX(i), attribute.getY(i)])).toEqual([
      0.5, -2, 1, 0.25,
    ]);
    // Read back as the same values (bits where the version keeps them, else plain floats).
    const { array, float16 } = attributeArray(attribute);
    expect(
      float16 ? Array.from(array) : Array.from(array, (v) => DataUtils.toHalfFloat(v)),
    ).toEqual(Array.from(bits));
  });
});

describe('setHalfFloatBits', () => {
  it('never leaves encoded bits in an attribute when off, with the same values', () => {
    setHalfFloatBits(false);
    try {
      const attribute = halfFloatAttribute(bits, 2, false);
      expect(attribute.array).not.toBeInstanceOf(Uint16Array);
      expect(Array.from(attribute.array)).toEqual([0.5, -2, 1, 0.25]);
    } finally {
      setHalfFloatBits(true);
    }
  });
});

describe('attributeArray', () => {
  it('returns the half-float bits of a Float16BufferAttribute, or its plain floats', () => {
    const attribute = new Float16BufferAttribute(new Uint16Array(4), 2);
    attribute.setXY(0, 0.5, -2).setXY(1, 1, 0.25);
    const { array, float16 } = attributeArray(attribute);
    const values = float16
      ? Array.from(array, (h) => DataUtils.fromHalfFloat(h))
      : Array.from(array);
    expect(values).toEqual([0.5, -2, 1, 0.25]);
  });

  it('does not treat a plain Uint16Array as half floats', () => {
    const attribute = new BufferAttribute(new Uint16Array([1, 2]), 1);
    expect(attributeArray(attribute)).toEqual({ array: attribute.array, float16: false });
  });
});
