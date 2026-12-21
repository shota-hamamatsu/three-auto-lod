import { afterEach, describe, expect, it } from 'vitest';
import { ContainerReader, ContainerWriter } from '../../src/io/container.js';
import { jsonChunkTuning, readJsonChunks, writeJsonChunks } from '../../src/io/jsonChunks.js';

const noSlice = (): Promise<void> => Promise.resolve();
const chars = jsonChunkTuning.chars;

afterEach(() => {
  jsonChunkTuning.chars = chars;
});

describe('jsonChunks', () => {
  it('round-trips items in chunks of about the given size', async () => {
    jsonChunkTuning.chars = 100;
    const items = Array.from({ length: 40 }, (_, i) => ({
      i,
      name: `item ${i}`,
      list: [i, i * 2],
    }));
    const writer = new ContainerWriter();
    const body = { items: await writeJsonChunks(writer, items, noSlice) };
    expect(body.items.length).toBeGreaterThan(5);
    const reader = await ContainerReader.open<typeof body>(await writer.finish('t', body), 't');
    expect(await readJsonChunks(reader, reader.body.items, noSlice)).toEqual(items);
  });

  it('writes no chunk for no items, and slices between items and chunks', async () => {
    const writer = new ContainerWriter();
    expect(await writeJsonChunks(writer, [], noSlice)).toEqual([]);
    let slices = 0;
    const slice = (): Promise<void> => {
      slices++;
      return Promise.resolve();
    };
    jsonChunkTuning.chars = 10;
    const refs = await writeJsonChunks(writer, [1, 2, 3, 4], slice);
    expect(slices).toBe(4);
    const reader = await ContainerReader.open(await writer.finish('t', { refs }), 't');
    slices = 0;
    expect(await readJsonChunks(reader, refs, slice)).toEqual([1, 2, 3, 4]);
    expect(slices).toBe(refs.length);
  });

  it('rejects a chunk that is not a JSON array', async () => {
    const writer = new ContainerWriter();
    const refs = [writer.add(new TextEncoder().encode('{}')), writer.add(new Uint16Array(2))];
    const reader = await ContainerReader.open(await writer.finish('t', { refs }), 't');
    await expect(readJsonChunks(reader, [refs[0]!], noSlice)).rejects.toThrow('bad JSON');
    await expect(readJsonChunks(reader, [refs[1]!], noSlice)).rejects.toThrow('bad JSON');
  });
});
