// Long lists in saved data, stored as JSON in chunks (arrays of the container) so that
// writing and parsing them is split into short tasks.

import type { ArrayRef, ContainerReader, ContainerWriter } from './container.js';

/**
 * About this many characters of JSON per chunk (one `JSON.parse` of a chunk takes about a
 * millisecond).
 * @internal
 */
export const jsonChunkTuning = { chars: 256 * 1024 };

/**
 * Writes `items` as UTF-8 JSON arrays of consecutive items, one container array per chunk of
 * about {@link jsonChunkTuning} characters. `slice` is awaited between items.
 */
export async function writeJsonChunks(
  writer: ContainerWriter,
  items: readonly unknown[],
  slice: () => Promise<void>,
): Promise<ArrayRef[]> {
  const encoder = new TextEncoder();
  const refs: ArrayRef[] = [];
  let parts: string[] = [];
  let chars = 0;
  const flush = (): void => {
    refs.push(writer.add(encoder.encode(`[${parts.join(',')}]`)));
    parts = [];
    chars = 0;
  };
  for (const item of items) {
    const json = JSON.stringify(item);
    parts.push(json);
    chars += json.length + 1;
    if (chars >= jsonChunkTuning.chars) flush();
    await slice();
  }
  if (parts.length) flush();
  return refs;
}

/** Reads the items written by {@link writeJsonChunks}. `slice` is awaited between chunks. */
export async function readJsonChunks<T>(
  reader: ContainerReader<unknown>,
  refs: readonly ArrayRef[],
  slice: () => Promise<void>,
): Promise<T[]> {
  const decoder = new TextDecoder();
  const items: T[] = [];
  for (const ref of refs) {
    const bytes = reader.get(ref);
    if (!(bytes instanceof Uint8Array)) throw new Error('Corrupt three-auto-lod data (bad JSON).');
    const chunk: unknown = JSON.parse(decoder.decode(bytes));
    if (!Array.isArray(chunk)) throw new Error('Corrupt three-auto-lod data (bad JSON).');
    for (const item of chunk as T[]) items.push(item);
    await slice();
  }
  return items;
}
