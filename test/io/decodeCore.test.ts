import { describe, expect, it } from 'vitest';
import { ContainerReader, ContainerWriter } from '../../src/io/container.js';
import {
  decodeArrays,
  decoderReady,
  fromGrid,
  type EncodedArray,
  type GridSpec,
} from '../../src/io/decodeCore.js';

/** The expected values of grid coordinates `q`. */
const valuesOf = (q: Uint32Array, { itemSize, origin, step }: GridSpec): number[] =>
  Array.from(q, (v, i) => ((origin[i % itemSize] as number) + v) * step);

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

  it('reuses one buffer for the grid coordinates of arrays of growing size', async () => {
    const writer = new ContainerWriter();
    const sizes = [30, 600, 90, 1200];
    const qs = sizes.map((n, k) => Uint32Array.from({ length: n }, (_, i) => (i * (k + 3)) % 251));
    const refs = qs.map((q) => writer.add(q, { vertex: 12 }));
    const reader = await ContainerReader.open<number[]>(await writer.finish('t', refs), 't');
    await decoderReady();

    const grids: GridSpec[] = refs.map((_, k) => ({ itemSize: 3, origin: [k, -k, 2], step: 0.25 }));
    const arrays: EncodedArray[] = refs.map((ref, k) => {
      const { entry, byteOffset } = reader.stored(ref);
      return { ref, entry, byteOffset, grid: grids[k] as GridSpec };
    });
    const decoded = decodeArrays(reader.buffer, arrays);
    decoded.forEach((values, k) => {
      expect(Array.from(values)).toEqual(valuesOf(qs[k] as Uint32Array, grids[k] as GridSpec));
    });
  });
});

describe('fromGrid', () => {
  it('dequantizes any item size', () => {
    const q = Uint32Array.from({ length: 24 }, (_, i) => i * 5);
    for (const itemSize of [1, 2, 3, 4]) {
      const grid = { itemSize, origin: [3, -1, 7, 0].slice(0, itemSize), step: 0.125 };
      expect(Array.from(fromGrid(q, grid))).toEqual(valuesOf(q, grid));
    }
  });

  it('rejects coordinates that are not Uint32 or an origin of the wrong size', () => {
    const grid = { itemSize: 2, origin: [0, 0], step: 1 };
    expect(() => fromGrid(new Uint16Array(4), grid)).toThrow('bad quantized attribute');
    expect(() => fromGrid(new Uint32Array(4), { ...grid, origin: [0] })).toThrow(
      'bad quantized attribute',
    );
  });
});
