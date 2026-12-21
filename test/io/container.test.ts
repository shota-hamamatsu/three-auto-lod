import { describe, expect, it } from 'vitest';
import { ContainerReader, ContainerWriter, FORMAT_VERSION } from '../../src/io/container.js';

describe('container', () => {
  it('round-trips raw, vertex and index arrays exactly', async () => {
    const writer = new ContainerWriter();
    const vertices = new Float32Array(3000).map((_, i) => Math.cos(i * 0.01));
    const index = Uint16Array.from({ length: 900 }, (_, i) => (i * 7) % 1000);
    const odd = new Int16Array([1, 2, 3]); // 2-byte elements: stored raw
    const body = {
      raw: writer.add(new Uint8Array([1, 2, 3])),
      vertices: writer.add(vertices, { vertex: 12 }),
      index: writer.add(index, 'index'),
      odd: writer.add(odd, { vertex: 2 }),
      empty: writer.add(new Uint32Array(0), 'index'),
    };
    const data = await writer.finish('test', body);
    expect(new DataView(data).getUint32(4, true)).toBe(FORMAT_VERSION);
    expect(FORMAT_VERSION).toBe(6);
    expect(data.byteLength).toBeLessThan(vertices.byteLength + index.byteLength);

    const reader = await ContainerReader.open<typeof body>(data, 'test');
    expect(Array.from(reader.get(reader.body.raw))).toEqual([1, 2, 3]);
    expect(reader.get(reader.body.vertices)).toEqual(vertices);
    expect(reader.get(reader.body.index)).toEqual(index);
    expect(reader.get(reader.body.odd)).toEqual(odd);
    expect(reader.get(reader.body.empty)).toEqual(new Uint32Array(0));
  });

  it('keeps the list of arrays out of the JSON header', async () => {
    const writer = new ContainerWriter();
    const refs = Array.from({ length: 50 }, (_, i) => writer.add(new Float32Array(12).fill(i)));
    const data = await writer.finish('test', { refs });
    const view = new DataView(data);
    expect(view.getUint32(12, true)).toBe(50);
    const jsonStart = 16 + 50 * 12;
    const json = new TextDecoder().decode(new Uint8Array(data, jsonStart, view.getUint32(8, true)));
    expect(JSON.parse(json)).toEqual({ kind: 'test', body: { refs } });

    const reader = await ContainerReader.open<{ refs: number[] }>(data, 'test');
    for (const [i, ref] of reader.body.refs.entries()) {
      expect(reader.get(ref)).toEqual(new Float32Array(12).fill(i));
    }
    expect(() => reader.get(50)).toThrow('missing array 50');
    // An unknown array type in the table.
    const corrupt = data.slice(0);
    new DataView(corrupt).setUint32(16, 99, true);
    const bad = await ContainerReader.open<{ refs: number[] }>(corrupt, 'test');
    expect(() => bad.get(0)).toThrow('missing array 0');
    expect(bad.get(1)).toEqual(new Float32Array(12).fill(1));
  });

  it('keeps the triangles of the triangle codec (possibly rotated)', async () => {
    const writer = new ContainerWriter();
    const index = Uint32Array.from({ length: 3000 }, (_, i) => (i * 13 + (i % 3) * 5) % 2000);
    const ref = writer.add(index, 'triangles');
    const reader = await ContainerReader.open<{ ref: number }>(
      await writer.finish('test', { ref }),
      'test',
    );
    const decoded = reader.get(reader.body.ref);
    expect(decoded).toBeInstanceOf(Uint32Array);
    for (let t = 0; t < index.length; t += 3) {
      const a = [index[t], index[t + 1], index[t + 2]].join();
      const rotations = [0, 1, 2].map((r) =>
        [0, 1, 2].map((k) => decoded[t + ((r + k) % 3)]).join(),
      );
      expect(rotations).toContain(a);
    }
  });

  it('rejects other kinds, versions and corrupt arrays', async () => {
    const writer = new ContainerWriter();
    const ref = writer.add(new Float32Array(400).fill(1.5), { vertex: 4 });
    const data = await writer.finish('a', { ref });
    await expect(ContainerReader.open(data, 'b')).rejects.toThrow('Expected three-auto-lod b');
    const old = data.slice(0);
    new DataView(old).setUint32(4, 2, true);
    await expect(ContainerReader.open(old, 'a')).rejects.toThrow('data version 2');

    const corrupt = new Uint8Array(data.slice(0));
    corrupt.fill(0xff, corrupt.length - 16);
    const reader = await ContainerReader.open<{ ref: number }>(corrupt, 'a');
    expect(() => reader.get(reader.body.ref)).toThrow('cannot be decoded');
  });

  it('rejects data that is too short or cut off', async () => {
    const writer = new ContainerWriter();
    const ref = writer.add(new Float32Array(400).fill(1.5));
    const data = await writer.finish('a', { ref });
    await expect(ContainerReader.open(new ArrayBuffer(8), 'a')).rejects.toThrow('too short');
    // Cut in the JSON header (16-byte prefix, one 12-byte table row, then JSON).
    await expect(ContainerReader.open(data.slice(0, 32), 'a')).rejects.toThrow('truncated');
    // Cut in the arrays.
    await expect(ContainerReader.open(data.slice(0, data.byteLength - 8), 'a')).rejects.toThrow(
      'truncated',
    );
  });

  it('refuses to write array types it cannot read back', async () => {
    const write = async (): Promise<void> => {
      const writer = new ContainerWriter();
      writer.add(new BigInt64Array(4) as unknown as Float32Array);
      await writer.finish('a', {});
    };
    await expect(write()).rejects.toThrow('Cannot export BigInt64Array');
  });
});
