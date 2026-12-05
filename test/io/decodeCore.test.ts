import { describe, expect, it } from 'vitest';
import { ContainerReader, ContainerWriter } from '../../src/io/container.js';
import { decodeArrays, decoderReady, type EncodedArray } from '../../src/io/decodeCore.js';

describe('decodeArrays', () => {
  it('decodes and dequantizes arrays into buffers of their own', async () => {
    const writer = new ContainerWriter();
    const q = Uint32Array.from({ length: 300 }, (_, i) => (i * 13) % 97);
    const index = Uint16Array.from({ length: 300 }, (_, i) => (i * 7) % 100);
    const raw = new Float32Array([1, 2, 3, 4]);
    const body = {
      q: writer.add(q, { vertex: 12 }),
      index: writer.add(index, 'index'),
      raw: writer.add(raw),
    };
    const reader = await ContainerReader.open<typeof body>(await writer.finish('t', body), 't');
    await decoderReady();

    // Pack the stored bytes like importHlod does: a copy starting at the first array.
    const first = reader.stored(body.q).byteOffset;
    const last = reader.stored(body.raw);
    const data = reader.buffer.slice(first, last.byteOffset + last.byteLength);
    const arrays: EncodedArray[] = [body.q, body.index, body.raw].map((ref) => {
      const { entry, byteOffset } = reader.stored(ref);
      return { ref, entry, byteOffset: byteOffset - first };
    });
    const grid = { itemSize: 3, origin: [1, -2, 0], step: 0.5 };
    (arrays[0] as EncodedArray).grid = grid;

    const [values, decodedIndex, decodedRaw] = decodeArrays(data, arrays);
    expect(values).toBeInstanceOf(Float32Array);
    expect(Array.from(values!)).toEqual(
      Array.from(q, (v, i) => ((grid.origin[i % 3] as number) + v) * grid.step),
    );
    expect(decodedIndex).toEqual(index);
    expect(decodedRaw).toEqual(raw);
    for (const array of [values, decodedIndex, decodedRaw]) {
      expect(array!.buffer).not.toBe(data);
      expect(array!.byteOffset).toBe(0);
    }
  });
});
