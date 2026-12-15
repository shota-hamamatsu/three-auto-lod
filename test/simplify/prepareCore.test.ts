import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Float16BufferAttribute,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  SphereGeometry,
  DataUtils,
} from 'three';
import { describe, expect, it } from 'vitest';
import {
  compactVertices,
  decode,
  floatToHalf,
  prepareArrays,
  type RawAttribute,
} from '../../src/simplify/prepareCore.js';
import { toRawGeometry } from '../../src/simplify/simplifyGeometry.js';

const raw = (array: RawAttribute['array'], itemSize: number, extra: Partial<RawAttribute> = {}) =>
  ({
    array,
    itemSize,
    normalized: false,
    stride: itemSize,
    offset: 0,
    count: array.length / itemSize,
    float16: false,
    ...extra,
  }) satisfies RawAttribute;

describe('decode', () => {
  it('matches three.js getX/getY/getZ for normalized, interleaved and half-float data', () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      'a',
      new BufferAttribute(new Int8Array([127, -128, 0, 64, -64, 1]), 3, true),
    );
    geometry.setAttribute(
      'b',
      new BufferAttribute(new Uint16Array([65535, 0, 32768, 1, 2, 3]), 3, true),
    );
    const interleaved = new InterleavedBuffer(new Float32Array([1, 2, 3, 9, 4, 5, 6, 9]), 4);
    geometry.setAttribute('c', new InterleavedBufferAttribute(interleaved, 3, 0));
    // The constructor expects encoded half floats; setXYZ encodes plain numbers.
    const half = new Float16BufferAttribute(new Uint16Array(6), 3);
    half.setXYZ(0, 0.5, -2, 1024).setXYZ(1, 0.25, 3, -0.125);
    geometry.setAttribute('d', half);

    const { raw: rawGeometry } = toRawGeometry(geometry);
    for (const name of ['a', 'b', 'c', 'd']) {
      const attribute = geometry.getAttribute(name);
      const decoded = decode(rawGeometry.attributes[name]!, 3);
      for (let i = 0; i < attribute.count; i++) {
        expect(decoded[i * 3]).toBeCloseTo(attribute.getX(i), 6);
        expect(decoded[i * 3 + 1]).toBeCloseTo(attribute.getY(i), 6);
        expect(decoded[i * 3 + 2]).toBeCloseTo(attribute.getZ(i), 6);
      }
    }
  });
});

describe('prepareArrays', () => {
  it('welds bit-identical vertices of non-indexed geometry, keeping array types', () => {
    // Two triangles sharing an edge, stored without index (6 vertices, 4 unique).
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
    const uvs = new Uint16Array([0, 0, 65535, 0, 0, 65535, 65535, 0, 65535, 65535, 0, 65535]);
    const prepared = prepareArrays({
      attributes: {
        position: raw(positions, 3),
        uv: raw(uvs, 2, { normalized: true }),
      },
      index: null,
      groups: [],
      drawRange: { start: 0, count: Infinity },
    });
    expect(prepared.vertexCount).toBe(4);
    expect(Array.from(prepared.indices)).toEqual([0, 1, 2, 1, 3, 2]);
    expect(prepared.welded!.uv!.array).toBeInstanceOf(Uint16Array);
    expect(prepared.welded!.uv!.normalized).toBe(true);
    expect(prepared.welded!.position!.array.length).toBe(12);
  });

  it('does not merge vertices that differ in any attribute (e.g. UV seams)', () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, -1, 0, 0]);
    const uvs = new Float32Array([0, 0, 1, 0, 0, 1, 0.5, 0.5, 0, 1, 1, 1]);
    const prepared = prepareArrays({
      attributes: { position: raw(positions, 3), uv: raw(uvs, 2) },
      index: null,
      groups: [],
      drawRange: { start: 0, count: Infinity },
    });
    // Vertex 3 has the same position as vertex 0 but a different UV.
    expect(prepared.vertexCount).toBe(5);
  });

  it('produces the same input for indexed geometry as reading attributes directly', () => {
    const geometry = new BoxGeometry(1, 1, 1, 4, 4, 4);
    const prepared = prepareArrays(toRawGeometry(geometry).raw);
    expect(prepared.welded).toBeNull();
    expect(prepared.ranges).toHaveLength(6);
    expect(prepared.vertexLock).not.toBeNull();
    expect(Array.from(prepared.positions)).toEqual(
      Array.from(geometry.getAttribute('position').array),
    );
  });

  it('adds normals and colors to the error metric with their weights, unless 0', () => {
    const geometry = new BoxGeometry(1, 1, 1, 2, 2, 2);
    const vertexCount = geometry.getAttribute('position').count;
    geometry.setAttribute(
      'color',
      new BufferAttribute(
        Float32Array.from({ length: vertexCount * 3 }, (_, i) => i / 100),
        3,
      ),
    );
    const { raw: rawGeometry } = toRawGeometry(geometry);

    const both = prepareArrays(rawGeometry, { normalWeight: 2, colorWeight: 3 });
    expect(both.attributeStride).toBe(6);
    expect(both.attributeWeights).toEqual([2, 2, 2, 3, 3, 3]);
    const normals = geometry.getAttribute('normal').array;
    const colors = geometry.getAttribute('color').array;
    for (const v of [0, 7, vertexCount - 1]) {
      const at = both.attributes.subarray(v * 6, v * 6 + 6);
      expect(Array.from(at)).toEqual([
        ...Array.from(normals.subarray(v * 3, v * 3 + 3)),
        ...Array.from(Float32Array.from(colors.subarray(v * 3, v * 3 + 3))),
      ]);
    }

    const defaults = prepareArrays(rawGeometry);
    expect(defaults.attributeWeights).toEqual([0.5, 0.5, 0.5, 1, 1, 1]);
    const colorOnly = prepareArrays(rawGeometry, { normalWeight: 0 });
    expect(colorOnly.attributeStride).toBe(3);
    expect(colorOnly.attributes).toEqual(Float32Array.from(colors));
    const none = prepareArrays(rawGeometry, { normalWeight: 0, colorWeight: 0 });
    expect(none.attributeStride).toBe(0);
    expect(none.attributes).toHaveLength(0);
    expect(none.attributeWeights).toEqual([]);
  });
});

describe('toRawGeometry', () => {
  it('copies views into larger buffers only when preparing for transfer', () => {
    const big = new Float32Array(1000);
    const view = new Float32Array(big.buffer, 400, 9);
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(view, 3));
    geometry.setAttribute('normal', new BufferAttribute(new Float32Array(9), 3));

    const plain = toRawGeometry(geometry);
    expect(plain.raw.attributes.position!.array).toBe(view);
    expect(plain.transfer).toEqual([]);

    const forTransfer = toRawGeometry(geometry, { forTransfer: true });
    const copied = forTransfer.raw.attributes.position!.array;
    expect(copied).not.toBe(view);
    expect(copied.buffer.byteLength).toBe(view.byteLength);
    expect(forTransfer.transfer).toEqual([copied.buffer]);
    // An array owning its buffer is not copied (and not transferred: the geometry uses it).
    expect(forTransfer.raw.attributes.normal!.array).toBe(geometry.getAttribute('normal').array);
  });

  it('copies a shared interleaved buffer once', () => {
    const big = new Float32Array(100);
    const data = new InterleavedBuffer(new Float32Array(big.buffer, 40, 24), 6);
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new InterleavedBufferAttribute(data, 3, 0));
    geometry.setAttribute('normal', new InterleavedBufferAttribute(data, 3, 3));
    const { raw: r, transfer } = toRawGeometry(geometry, { forTransfer: true });
    expect(r.attributes.position!.array).toBe(r.attributes.normal!.array);
    expect(r.attributes.normal!.offset).toBe(3);
    expect(r.attributes.normal!.stride).toBe(6);
    expect(transfer).toHaveLength(1);
  });

  it('keeps sphere geometry data intact through a structured clone', () => {
    const geometry = new SphereGeometry(1, 8, 4);
    const { raw: r, transfer } = toRawGeometry(geometry, { forTransfer: true });
    const cloned = structuredClone(r, { transfer });
    expect(prepareArrays(cloned).triangleCount).toBe(prepareArrays(r).triangleCount);
  });
});

describe('compactVertices', () => {
  it('keeps only referenced vertices in first-use order', () => {
    const positions = new Float32Array([0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3]);
    const colors = new Uint8Array([10, 11, 12, 20, 21, 22, 30, 31, 32, 40, 41, 42]);
    const result = compactVertices(new Uint32Array([3, 1, 3]), {
      position: raw(positions, 3),
      color: raw(colors, 3, { normalized: true }),
    });
    expect(result.vertexCount).toBe(2);
    expect(result.indices).toBeInstanceOf(Uint16Array);
    expect(Array.from(result.indices)).toEqual([0, 1, 0]);
    expect(Array.from(result.attributes.position!.array)).toEqual([3, 3, 3, 1, 1, 1]);
    expect(result.attributes.color!.array).toBeInstanceOf(Uint8Array);
    expect(Array.from(result.attributes.color!.array)).toEqual([40, 41, 42, 20, 21, 22]);
    expect(result.attributes.color!.normalized).toBe(true);
  });
});

describe('floatToHalf', () => {
  it('rounds to the nearest half float (ties to even), as decoded by three.js', () => {
    const values = [
      0,
      -0,
      1,
      -1,
      0.5,
      1 / 3,
      0.1,
      2 ** -14,
      2 ** -20,
      2 ** -25,
      2 ** -26,
      65504,
      70000,
    ];
    for (let i = 0; i < 2000; i++) values.push(Math.sin(i * 12.9898) * 4, Math.cos(i) * 2 ** -15);
    for (const value of values) {
      const h = floatToHalf(value);
      const decoded = DataUtils.fromHalfFloat(h);
      const error = Math.abs(decoded - Math.fround(value));
      if (Math.abs(value) > 65520) {
        expect(decoded).toBe(Math.sign(value) * Infinity);
        continue;
      }
      // No neighbouring half is closer.
      for (const other of [h - 1, h + 1]) {
        if ((other & 0x7fff) > 0x7bff || other < 0) continue;
        expect(Math.abs(DataUtils.fromHalfFloat(other) - value)).toBeGreaterThanOrEqual(error);
      }
    }
    // Ties go to the even mantissa.
    expect(floatToHalf(1 + 2 ** -11)).toBe(DataUtils.toHalfFloat(1));
    expect(floatToHalf(1 + 3 * 2 ** -11)).toBe(DataUtils.toHalfFloat(1 + 2 ** -9));
    expect(Number.isNaN(DataUtils.fromHalfFloat(floatToHalf(NaN)))).toBe(true);
  });
});
