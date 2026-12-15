import { BufferAttribute, BufferGeometry } from 'three';
import { describe, expect, it } from 'vitest';
import {
  gridStepFor,
  packedGridOf,
  quantizeToGrid,
  readAttributes,
  writeAttributes,
} from '../../src/io/attributes.js';
import { ContainerReader, ContainerWriter } from '../../src/io/container.js';

describe('quantizeToGrid', () => {
  it('maps equal values of different arrays to equal values', async () => {
    const step = 2 ** -6;
    const a = new Float32Array([0.1, 5.3, -2.7, 10.01, 3.3, 7.9]);
    const b = new Float32Array([-40, 3.3, 7.9, 10.01, 99, 0]);
    const writer = new ContainerWriter();
    const geometry = (array: Float32Array): BufferGeometry =>
      new BufferGeometry().setAttribute('position', new BufferAttribute(array, 3));
    const data = [a, b].map((array) => writeAttributes(writer, geometry(array), () => step));
    const reader = await ContainerReader.open(await writer.finish('test', null), 'test');
    // Positions are read as packed Int16 (see packedGridOf): compare their values.
    const [da, db] = data.map((d) => {
      const q = readAttributes(reader, d).position!.array;
      const grid = packedGridOf(q)!;
      expect(q).toBeInstanceOf(Int16Array);
      return Float64Array.from(q, (v, i) => (v + grid.center[i % 3]!) * grid.step);
    });
    // Vertex 1 of `a` equals vertex 0 of `b` except for x.
    expect(Array.from(da!.slice(4, 6))).toEqual(Array.from(db!.slice(1, 3)));
    expect(da![3]).toBe(db![3]);
    for (const [decoded, source] of [
      [da!, a],
      [db!, b],
    ] as const) {
      source.forEach((v, i) => expect(Math.abs(decoded[i]! - v)).toBeLessThanOrEqual(step / 2));
    }
  });

  it('gives the same grid coordinates when quantizing the decoded values again', () => {
    const array = new Float32Array(300).map((_, i) => Math.sin(i) * 1000 + 12345);
    const step = gridStepFor(0, array);
    const first = quantizeToGrid(array, 3, step)!;
    const decoded = Float32Array.from(first.q, (q, i) => (first.origin[i % 3]! + q) * step);
    const second = quantizeToGrid(decoded, 3, gridStepFor(0, decoded))!;
    expect(second.origin).toEqual(first.origin);
    expect(Array.from(second.q)).toEqual(Array.from(first.q));
  });

  it('uses a power of two not above the target, but not below the float precision', () => {
    const array = new Float32Array([1000, -2, 3]);
    expect(gridStepFor(0.3, array)).toBe(0.25);
    // 8 float32 ulps of 1000.
    expect(gridStepFor(0, array)).toBe(2 ** -11);
    expect(quantizeToGrid(new Float32Array([NaN]), 1, 1)).toBeNull();
  });
});

describe('writeAttributes / readAttributes', () => {
  it('reads gridded positions as Float32 when they do not fit 16 bits', async () => {
    const writer = new ContainerWriter();
    const wide = new Float32Array([0, 0, 0, 70000, 1, 2]);
    const geometry = new BufferGeometry().setAttribute('position', new BufferAttribute(wide, 3));
    const data = writeAttributes(writer, geometry, () => 1);
    const reader = await ContainerReader.open(await writer.finish('test', null), 'test');
    const position = readAttributes(reader, data).position!;
    expect(position.array).toBeInstanceOf(Float32Array);
    expect(Array.from(position.array)).toEqual(Array.from(wide));
    expect(position.normalized).toBe(false);
  });

  it('writes the normalized and float16 flags only when set', async () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(9).fill(1), 3));
    geometry.setAttribute('color', new BufferAttribute(new Uint8Array(12).fill(200), 4, true));
    const writer = new ContainerWriter();
    const data = writeAttributes(writer, geometry);
    expect(data).toEqual([
      { name: 'position', array: 0, itemSize: 3 },
      { name: 'color', array: 1, itemSize: 4, normalized: true },
    ]);
    const reader = await ContainerReader.open<typeof data>(
      await writer.finish('test', data),
      'test',
    );
    const read = readAttributes(reader, reader.body);
    expect(read.position).toMatchObject({ itemSize: 3, normalized: false, float16: false });
    expect(read.color).toMatchObject({ itemSize: 4, normalized: true, float16: false });
  });
});
