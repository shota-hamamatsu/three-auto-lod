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
    expect(FORMAT_VERSION).toBe(4);
    expect(data.byteLength).toBeLessThan(vertices.byteLength + index.byteLength);

    const reader = await ContainerReader.open<typeof body>(data, 'test');
    expect(Array.from(reader.get(reader.body.raw))).toEqual([1, 2, 3]);
    expect(reader.get(reader.body.vertices)).toEqual(vertices);
    expect(reader.get(reader.body.index)).toEqual(index);
    expect(reader.get(reader.body.odd)).toEqual(odd);
    expect(reader.get(reader.body.empty)).toEqual(new Uint32Array(0));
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
});
