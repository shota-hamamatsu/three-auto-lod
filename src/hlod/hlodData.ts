import { Box3, BufferAttribute, BufferGeometry, Sphere } from 'three';
import type { Material, Object3D, MeshStandardMaterial, Mesh } from 'three';
import {
  gridStepFor,
  gridSpecOf,
  packedGridOf,
  readAttributes,
  readIndex,
  writeAttributes,
  type AttributeData,
  type GridStep,
} from '../io/attributes.js';
import { readGroups, writeGroups, type SavedGroups } from '../io/groups.js';
import { ContainerReader, ContainerWriter, type ArrayRef } from '../io/container.js';
import { readJsonChunks, writeJsonChunks } from '../io/jsonChunks.js';
import type { EncodedArray } from '../io/decodeCore.js';
import type { TypedArray } from '../simplify/prepareCore.js';
import { toBufferAttribute } from '../simplify/simplifyGeometry.js';
import { SimplifyWorkerPool } from '../worker/SimplifyWorkerPool.js';
import { ATLAS_TILE } from '../simplify/mergeCore.js';
import { countGeometryTriangles } from '../utils/countTriangles.js';
import { createSlicer, yieldToEventLoop } from '../utils/slicer.js';
import type { BuildHlodResult } from './buildHlod.js';
import { applyShadowFlags, createProxies, hlodRecords, hlodStats } from './hlodAssembly.js';
import { cloneOriginal, collectItems } from './hlodInputs.js';
import { createBakedMaterial } from './proxyBake.js';
import { adoptPackedPositions, positionStep, unpackedPositions } from './proxyPositions.js';
import { Hlod, texturedProxy, type HlodNode } from './Hlod.js';
import {
  createAtlasMaterial,
  createAtlasTexture,
  isAtlasMaterial,
  type TextureAtlas,
} from './textureAtlas.js';

const KIND = 'hlod';

/** Grid step of proxy UVs (at most; a fraction of a texture repeat). */
const UV_GRID = 2 ** -12;

/** Options of {@link exportHlod}. */
export interface ExportHlodOptions {
  /**
   * Aborts the export: the promise rejects with `signal.reason`.
   */
  signal?: AbortSignal;
}

/** Options of {@link importHlod}. */
export interface ImportHlodOptions {
  /**
   * Aborts the import: the promise rejects with `signal.reason`.
   */
  signal?: AbortSignal;
  /**
   * Decompress the proxies in Web Workers, so that the main thread only builds the objects:
   * in `pool` when given, otherwise in a temporary pool where `Worker` exists. `false`
   * decompresses on the main thread (in short tasks), which is also the fallback for chunks
   * that fail in a worker or are still waiting for a busy pool when they are needed.
   * @default true
   */
  workers?: boolean;
  /**
   * Worker pool to decompress in (also used without a global `Worker`, e.g. with a custom
   * `createWorker`). When omitted, a temporary pool is created (only where `Worker` exists
   * and for data large enough to be worth it) and disposed after the import. A given pool is
   * not disposed; its other jobs are not waited for.
   */
  pool?: SimplifyWorkerPool;
}

/** Sizes of the worker decoding (changed by tests). @internal */
export const importTuning = {
  /**
   * Below this many stored bytes of proxies, a temporary pool is not created: decoding on
   * the main thread takes less than starting workers.
   */
  minWorkerBytes: 2 * 1024 * 1024,
  /** Stored bytes of proxies sent to a worker at once (about; one node at least). */
  chunkBytes: 4 * 1024 * 1024,
  /** Chunks sent (copied) at a time, per worker of the pool. */
  chunksPerWorker: 2,
};

interface HlodBody {
  name: string;
  /** Triangle count of each input mesh in traversal order (for validation). */
  itemTriangles: ArrayRef;
  /**
   * Proxy materials: a material of the input (by first occurrence), the baked material or
   * the atlas material.
   */
  materials: (
    | { source: number }
    | { baked: { roughness: number; metalness: number } }
    | { atlas: { roughness: number; metalness: number } }
  )[];
  /** Texture atlas: tiles (RGBA, sRGB, `tileSize`² texels each) in tile order. */
  atlas?: { tileSize: number; tiles: ArrayRef } | null;
  /**
   * Nodes in `Hlod.nodes` order (root first), as JSON in chunks (parsed in slices: one
   * header with all nodes was a Long Task for large scenes).
   */
  nodes: ArrayRef[];
  bakedMaterials: number;
  bakedTexturedMaterials: number;
  lockedBorderVertices: number;
}

interface NodeData {
  depth: number;
  /** min xyz, max xyz */
  box: number[];
  error: number;
  /** Error of the baked variant (`error` when there is none). */
  bakedError: number;
  children: number[];
  /** Input meshes of a leaf, by traversal index. */
  items: number[];
  proxy: {
    attributes: AttributeData[];
    index: ArrayRef;
    groups: SavedGroups;
    /** Groups of the baked variant (same buffers), if any. */
    bakedGroups: SavedGroups | null;
    /** Groups of the atlas variant (same buffers), if any. */
    atlasGroups: SavedGroups | null;
  } | null;
  /** Error of the atlas variant (`error` when there is none). */
  atlasError: number;
}

/**
 * Serializes an {@link Hlod} (hierarchy, errors and proxy meshes) into one `ArrayBuffer`.
 *
 * The original meshes and materials are not included: load the model as usual and pass
 * both to {@link importHlod}. Store the data in IndexedDB or next to the model file to skip
 * merging, simplification and texture analysis on the next load.
 *
 * Proxy vertices and indices are compressed with the meshoptimizer codecs. Proxy positions
 * and UVs are quantized to a grid finer than the proxy error (lossy); everything else is
 * stored losslessly. The work is split into short tasks on the main thread.
 */
export async function exportHlod(
  hlod: Hlod,
  options: ExportHlodOptions = {},
): Promise<ArrayBuffer> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const slice = createSlicer(signal);
  const record = hlodRecords.get(hlod);
  if (!record) throw new Error('exportHlod expects an Hlod created by buildHlod or importHlod.');
  const originals = hlod.nodes.flatMap((n) => n.originals);
  const byIndex: Mesh[] = [];
  for (const mesh of originals) {
    const index = record.originalIndices.get(mesh);
    if (index === undefined) {
      throw new Error('exportHlod: the original meshes of this Hlod were changed.');
    }
    byIndex[index] = mesh;
  }
  if (byIndex.length !== originals.length || byIndex.includes(undefined as unknown as Mesh)) {
    throw new Error('exportHlod: the original meshes of this Hlod were changed.');
  }

  const sources = sourceMaterials(byIndex);
  const sourceIndex = new Map(sources.map((m, i) => [m, i]));
  const materials = hlod.materials.map((material): HlodBody['materials'][number] => {
    const source = sourceIndex.get(material);
    if (source !== undefined) return { source };
    const standard = material as MeshStandardMaterial;
    const values = { roughness: standard.roughness, metalness: standard.metalness };
    if (isAtlasMaterial(material)) return { atlas: values };
    if (!standard.isMeshStandardMaterial || standard.name !== 'hlod-baked') {
      throw new Error(`exportHlod: unknown proxy material "${material.name}".`);
    }
    return { baked: values };
  });
  const atlas = record.atlas;

  const writer = new ContainerWriter();
  const nodeIndex = new Map(hlod.nodes.map((n, i) => [n, i]));
  const nodes: NodeData[] = [];
  for (const node of hlod.nodes) {
    const proxy = texturedProxy(node);
    const baked = node.proxies.find((p) => p.kind === 'baked');
    const atlased = node.proxies.find((p) => p.kind === 'atlas');
    let proxyData: NodeData['proxy'] = null;
    if (proxy) {
      const index = proxy.geometry.getIndex();
      if (!index) throw new Error('exportHlod: a proxy has no index.');
      proxyData = {
        attributes: writeAttributes(writer, ...savedPositions(proxy.geometry, node.error)),
        index: writer.add(index.array, rotationSafe(proxy.geometry) ? 'triangles' : 'index'),
        groups: writeGroups(proxy.geometry),
        bakedGroups: baked ? writeGroups(baked.mesh.geometry) : null,
        atlasGroups: atlased ? writeGroups(atlased.mesh.geometry) : null,
      };
    }
    nodes.push({
      depth: node.depth,
      box: [...node.box.min.toArray(), ...node.box.max.toArray()],
      error: node.error,
      bakedError: baked?.error ?? node.error,
      atlasError: atlased?.error ?? node.error,
      children: node.children.map((c) => nodeIndex.get(c) as number),
      items: node.originals.map((m) => record.originalIndices.get(m) as number),
      proxy: proxyData,
    });
    await slice();
  }

  const body: HlodBody = {
    name: hlod.name,
    itemTriangles: writer.add(
      Uint32Array.from(byIndex, (mesh) => countGeometryTriangles(mesh.geometry)),
      { vertex: 4 },
    ),
    materials,
    atlas: atlas
      ? { tileSize: atlas.tileSize, tiles: writer.add(atlas.pixels, { vertex: 4 }) }
      : null,
    nodes: await writeJsonChunks(writer, nodes, slice),
    bakedMaterials: record.stats.bake.materials,
    bakedTexturedMaterials: record.stats.bake.texturedMaterials,
    lockedBorderVertices: record.stats.lockedBorderVertices,
  };
  return writer.finish(KIND, body, slice);
}

/**
 * Whether the vertices of each triangle may be rotated (by the index buffer codec): the
 * provoking vertex only matters for the `flat` atlas tile, so it is safe when the three
 * vertices of every triangle have the same tile.
 */
function rotationSafe(geometry: BufferGeometry): boolean {
  const tile = geometry.getAttribute(ATLAS_TILE);
  const index = geometry.getIndex();
  if (!tile) return true;
  if (!index) return false;
  const tiles = tile.array;
  const size = tile.itemSize;
  const indices = index.array;
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const a = (indices[t] as number) * size;
    const b = (indices[t + 1] as number) * size;
    const c = (indices[t + 2] as number) * size;
    for (let k = 0; k < size; k++) {
      const value = tiles[a + k];
      if (tiles[b + k] !== value || tiles[c + k] !== value) return false;
    }
  }
  return true;
}

/**
 * What `writeAttributes` saves of a proxy geometry: packed positions (see `packPositions`) as
 * the Float32 grid values they came from, on their grid.
 */
function savedPositions(geometry: BufferGeometry, error: number): [BufferGeometry, GridStep] {
  const unpacked = unpackedPositions(geometry);
  if (!unpacked) return [geometry, proxyGrid(error)];
  const view = new BufferGeometry();
  for (const [name, attribute] of Object.entries(geometry.attributes)) {
    view.setAttribute(name, attribute);
  }
  view.setAttribute('position', new BufferAttribute(unpacked.array, 3));
  return [view, proxyGrid(error, unpacked.step)];
}

/** Grid steps of the proxy attributes of a node with the given error. */
function proxyGrid(error: number, positionGrid?: number): GridStep {
  return (name, array) => {
    if (name === 'position') return positionGrid ?? positionStep(error, array);
    if (/^uv\d*$/.test(name)) return gridStepFor(UV_GRID, array);
    return null;
  };
}

/**
 * Rebuilds an {@link Hlod} from data saved with {@link exportHlod}, without merging or
 * simplifying.
 *
 * `root` must be the same model the data was built from: meshes are matched in traversal
 * order and checked by count and triangle count (a mismatch rejects). Like `buildHlod`, the
 * input is not modified (nor is `data`). The proxies are decompressed in Web Workers (see
 * {@link ImportHlodOptions.workers}); the rest runs on the main thread in short tasks
 * (yielding to the event loop every few milliseconds). Without workers, decompressing runs
 * there too.
 */
export async function importHlod(
  root: Object3D,
  data: ArrayBuffer | ArrayBufferView,
  options: ImportHlodOptions = {},
): Promise<BuildHlodResult> {
  const startTime = performance.now();
  const signal = options.signal;
  signal?.throwIfAborted();
  const slice = createSlicer(signal);
  // Cancels the decoding jobs when the import ends early (error or abort).
  const decoding = new AbortController();
  const onAbort = (): void => decoding.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const used: { pool: SimplifyWorkerPool | null } = { pool: null };
  try {
    return await importHlodData(root, data, options, startTime, slice, decoding.signal, used);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    decoding.abort();
    if (used.pool && used.pool !== options.pool) used.pool.dispose();
  }
}

async function importHlodData(
  root: Object3D,
  data: ArrayBuffer | ArrayBufferView,
  options: ImportHlodOptions,
  startTime: number,
  slice: () => Promise<void>,
  decodingSignal: AbortSignal,
  used: { pool: SimplifyWorkerPool | null },
): Promise<BuildHlodResult> {
  const signal = options.signal;
  const reader = await ContainerReader.open<HlodBody>(data, KIND);
  await slice();
  signal?.throwIfAborted();
  const body = reader.body;
  const savedNodes = await readJsonChunks<NodeData>(reader, body.nodes, slice);
  const { items, meshes, skipped, originalTriangles } = await collectItems(root, slice);
  await slice();

  const itemTriangles = reader.get(body.itemTriangles);
  if (itemTriangles.length !== items.length) {
    throw new Error(
      `The HLOD data does not match this model: ${itemTriangles.length} meshes were saved, ` +
        `the model has ${items.length}.`,
    );
  }
  for (const [i, item] of items.entries()) {
    const triangles = countGeometryTriangles(item.mesh.geometry);
    if (triangles !== itemTriangles[i]) {
      throw new Error(
        `The HLOD data does not match this model: mesh #${i} ("${item.mesh.name}") has ` +
          `${triangles} triangles, the data expects ${itemTriangles[i]}.`,
      );
    }
    await slice();
  }

  // Start decompressing the proxies in workers while the originals are cloned.
  const decoded = new Map<ArrayRef, TypedArray>();
  let take = (_node: number): Promise<void> => Promise.resolve();
  const pool = decodePool(reader, savedNodes, options);
  if (pool) {
    used.pool = pool;
    take = await decodeInWorkers(reader, savedNodes, pool, decoded, decodingSignal, slice);
  }

  const sources = sourceMaterials(items.map((i) => i.mesh));
  let atlas: TextureAtlas | null = null;
  const ownMaterials: Material[] = [];
  const geometries: BufferGeometry[] = [];
  try {
    if (body.atlas) {
      const pixels = reader.get(body.atlas.tiles) as Uint8Array;
      const { texture, columns } = createAtlasTexture(pixels, body.atlas.tileSize);
      atlas = { texture, columns, tileSize: body.atlas.tileSize, tiles: new Map(), pixels };
    }
    const materials: Material[] = body.materials.map((m) => {
      if ('baked' in m) {
        const baked = createBakedMaterial(m.baked.roughness, m.baked.metalness);
        ownMaterials.push(baked);
        return baked;
      }
      if ('atlas' in m) {
        if (!atlas) throw new Error('Corrupt HLOD data (atlas material without atlas).');
        const material = createAtlasMaterial(atlas, m.atlas.roughness, m.atlas.metalness);
        ownMaterials.push(material);
        return material;
      }
      const material = sources[m.source];
      if (!material) {
        throw new Error('The HLOD data does not match the materials of this model.');
      }
      return material;
    });

    const nodes: HlodNode[] = [];
    const originalIndices = new Map<Mesh, number>();
    for (const n of savedNodes) {
      const box = new Box3().setFromArray(n.box);
      nodes.push({
        depth: n.depth,
        box,
        sphere: box.getBoundingSphere(new Sphere()),
        error: n.error,
        proxies: [],
        children: [],
        originals: n.items.map((i) => {
          const item = items[i];
          if (!item) throw new Error('Corrupt HLOD data (mesh index out of range).');
          const clone = cloneOriginal(item);
          originalIndices.set(clone, i);
          return clone;
        }),
      });
      await slice();
    }
    for (const [i, n] of savedNodes.entries()) {
      const node = nodes[i] as HlodNode;
      node.children = n.children.map((c) => {
        const child = nodes[c];
        if (!child) throw new Error('Corrupt HLOD data (node index out of range).');
        return child;
      });
      if (!n.proxy) continue;
      // Arrays a worker did not decode (no worker, still queued, or failed) are decoded here.
      await take(i);
      signal?.throwIfAborted();
      const geometry = new BufferGeometry();
      geometries.push(geometry);
      const attributes = readAttributes(reader, n.proxy.attributes, decoded);
      for (const [name, a] of Object.entries(attributes)) {
        geometry.setAttribute(name, toBufferAttribute(a));
      }
      geometry.setIndex(new BufferAttribute(readIndex(reader, n.proxy.index, decoded), 1));
      node.proxies = createProxies(
        node,
        geometry,
        materials,
        {
          textured: readGroups(n.proxy.groups),
          baked: n.proxy.bakedGroups ? readGroups(n.proxy.bakedGroups) : null,
          atlas: n.proxy.atlasGroups ? readGroups(n.proxy.atlasGroups) : null,
        },
        { baked: n.bakedError, atlas: n.atlasError },
      );
      // Positions read as 16-bit grid coordinates (see `packPositions`).
      const packed = attributes.position && packedGridOf(attributes.position.array);
      if (packed) {
        adoptPackedPositions(
          geometry,
          packed,
          node.proxies.map((p) => p.mesh),
        );
      }
      for (const { mesh } of node.proxies) {
        if (mesh.geometry !== geometry) geometries.push(mesh.geometry);
      }
      await slice();
    }

    const rootNode = nodes[0];
    if (!rootNode) throw new Error('Corrupt HLOD data (no nodes).');
    applyShadowFlags(rootNode);
    const hlod = new Hlod(rootNode, materials, ownMaterials);
    hlod.name = body.name;
    const stats = hlodStats(nodes, {
      meshes,
      hlodMeshes: items.length,
      skipped,
      originalTriangles,
      lockedBorderVertices: body.lockedBorderVertices,
      bake: { materials: body.bakedMaterials, texturedMaterials: body.bakedTexturedMaterials },
      atlas: {
        textures: atlas ? atlas.pixels.length / (atlas.tileSize * atlas.tileSize * 4) : 0,
        tileSize: atlas?.tileSize ?? 0,
      },
      mergeTimeMs: 0,
      buildTimeMs: performance.now() - startTime,
    });
    hlodRecords.set(hlod, { originalIndices, atlas: atlas ?? null, stats });
    return { hlod, stats };
  } catch (error) {
    // Nothing was uploaded yet, but dispose anyway in case a renderer saw the objects.
    for (const geometry of geometries) geometry.dispose();
    for (const material of ownMaterials) material.dispose();
    atlas?.texture.dispose();
    throw error;
  }
}

/** The pool to decompress the proxies in, or `null` to decompress on the main thread. */
function decodePool(
  reader: ContainerReader<HlodBody>,
  nodes: readonly NodeData[],
  options: ImportHlodOptions,
): SimplifyWorkerPool | null {
  if (options.workers === false) return null;
  if (options.pool) return options.pool;
  if (typeof Worker === 'undefined') return null;
  let bytes = 0;
  for (const node of nodes) {
    for (const array of proxyArrays(node)) bytes += reader.stored(array.ref).byteLength;
    if (bytes >= importTuning.minWorkerBytes) return new SimplifyWorkerPool();
  }
  return null;
}

/** The arrays of a node's proxy (positions and UVs dequantized as well). */
function proxyArrays(node: NodeData): Omit<EncodedArray, 'entry' | 'byteOffset'>[] {
  if (!node.proxy) return [];
  const arrays: Omit<EncodedArray, 'entry' | 'byteOffset'>[] = node.proxy.attributes.map((a) =>
    a.grid ? { ref: a.array, grid: gridSpecOf(a) } : { ref: a.array },
  );
  arrays.push({ ref: node.proxy.index });
  return arrays;
}

interface Chunk {
  arrays: Omit<EncodedArray, 'byteOffset'>[];
  /** Byte range of the stored arrays in the container. */
  start: number;
  end: number;
  /**
   * `waiting`: not sent yet; `queued`: sent, no worker has taken it; `running`: in a worker;
   * `done`: decoded; `main`: left to the main thread (taken back, or failed in the worker).
   */
  state: 'waiting' | 'queued' | 'running' | 'done' | 'main';
  job: AbortController | null;
  settled: Promise<void> | null;
}

/**
 * Decodes the stored proxy arrays in `pool`, in chunks of consecutive nodes (copies of their
 * bytes: `data` is not detached), and puts the decoded arrays in `decoded`. At most
 * `chunksPerWorker` chunks per worker are copied and sent at a time (the next one when one
 * settles), so the copies do not all exist at once. One chunk is copied and sent per task
 * (a copy takes a few milliseconds), and the chunks are planned in slices.
 *
 * Returns `take(node)`, to call before building a node's proxy: it waits for the node's chunk
 * only while a worker is decoding it. A chunk not sent yet, or still queued behind other jobs
 * of the pool (e.g. a build), is taken back and its arrays are decoded on the main thread (the
 * import does not wait for busy workers). Taking a chunk back does not stop the others: new
 * chunks are only held back while other jobs wait in the pool's queue or hold all of its
 * workers, and sending resumes when they are done. It never rejects (a chunk that failed in
 * a worker is decoded on the main thread as well).
 */
async function decodeInWorkers(
  reader: ContainerReader<HlodBody>,
  nodes: readonly NodeData[],
  pool: SimplifyWorkerPool,
  decoded: Map<ArrayRef, TypedArray>,
  signal: AbortSignal,
  slice: () => Promise<void>,
): Promise<(node: number) => Promise<void>> {
  const chunks: Chunk[] = [];
  /** Chunk of each node with a proxy. */
  const nodeChunk: (Chunk | undefined)[] = [];
  let chunk: Chunk | null = null;
  for (const [i, node] of nodes.entries()) {
    for (const array of proxyArrays(node)) {
      const { entry, byteOffset, byteLength } = reader.stored(array.ref);
      if (!chunk) {
        chunk = {
          arrays: [],
          start: byteOffset,
          end: byteOffset,
          state: 'waiting',
          job: null,
          settled: null,
        };
        chunks.push(chunk);
      }
      chunk.arrays.push({ ...array, entry });
      chunk.start = Math.min(chunk.start, byteOffset);
      chunk.end = Math.max(chunk.end, byteOffset + byteLength);
      nodeChunk[i] = chunk;
    }
    if (chunk && chunk.end - chunk.start >= importTuning.chunkBytes) chunk = null;
    await slice();
  }

  // One listener on `signal` for all jobs (not one each: many listeners warn in Node).
  signal.addEventListener('abort', () => {
    for (const c of chunks) c.job?.abort(signal.reason);
  });
  const maxInFlight = Math.max(1, pool.size * importTuning.chunksPerWorker);
  /** Chunks sent and not settled. */
  const inFlight = new Set<Chunk>();
  let next = 0;
  /**
   * Whether other jobs (e.g. a build) wait in the pool's queue or hold all its workers: new
   * chunks would only be copied to wait behind them, and then be taken back. Chunks of this
   * import waiting behind each other are fine (the workers take them in turn).
   */
  const poolBusy = (): boolean => {
    let queued = 0;
    let running = 0;
    for (const c of inFlight) {
      if (c.state === 'queued') queued++;
      else if (c.state === 'running') running++;
    }
    return pool.pending > queued || pool.busyWorkers - running >= pool.size;
  };
  const send = (c: Chunk): void => {
    const arrays = c.arrays.map((a) => ({
      ...a,
      byteOffset: reader.stored(a.ref).byteOffset - c.start,
    }));
    c.state = 'queued';
    c.job = new AbortController();
    inFlight.add(c);
    c.settled = pool
      .decodeArrays(reader.buffer.slice(c.start, c.end), arrays, c.job.signal, () => {
        if (c.state === 'queued') c.state = 'running';
      })
      .then(
        (results) => {
          for (const [k, array] of results.entries()) decoded.set(arrays[k]?.ref as number, array);
          c.state = 'done';
        },
        () => {
          // Decoded on the main thread instead (or the import was aborted).
          c.state = 'main';
        },
      )
      .finally(() => {
        inFlight.delete(c);
        c.job = null;
        pump();
      });
  };
  let pumpScheduled = false;
  /** Sends the next chunk if there is room, and comes back in a new task for the one after. */
  const pump = (): void => {
    if (inFlight.size >= maxInFlight || signal.aborted || poolBusy()) return;
    while (next < chunks.length && chunks[next]?.state !== 'waiting') next++;
    const c = chunks[next++];
    if (!c) return;
    send(c);
    if (pumpScheduled) return;
    pumpScheduled = true;
    void yieldToEventLoop().then(() => {
      pumpScheduled = false;
      pump();
    });
  };
  pump();

  return async (node) => {
    const c = nodeChunk[node];
    // Decide about the chunk needed now before sending more, so that it is not sent only to
    // be taken back.
    if (c?.state === 'waiting') {
      c.state = 'main';
    } else if (c?.state === 'queued') {
      // Behind other jobs (or this import's own): do not wait for busy workers.
      c.state = 'main';
      c.job?.abort();
    }
    // Resumes sending (later chunks) when the pool has become free again (nothing else would).
    pump();
    if (c?.state === 'running') await c.settled;
  };
}

/** Distinct materials of the meshes, in order of first occurrence. */
function sourceMaterials(meshes: readonly Mesh[]): Material[] {
  const seen = new Set<Material>();
  for (const mesh of meshes) {
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      seen.add(material);
    }
  }
  return [...seen];
}
