import { Box3, BufferAttribute, BufferGeometry, Mesh, Sphere } from 'three';
import type { Material, Object3D, MeshStandardMaterial } from 'three';
import {
  gridStepFor,
  readAttributes,
  readIndex,
  toBufferAttribute,
  writeAttributes,
  type AttributeData,
  type GridStep,
} from '../io/attributes.js';
import { ContainerReader, ContainerWriter, type ArrayRef } from '../io/container.js';
import type { EncodedArray } from '../io/decodeCore.js';
import type { TypedArray } from '../simplify/prepareCore.js';
import { SimplifyWorkerPool } from '../worker/SimplifyWorkerPool.js';
import { ATLAS_TILE } from '../simplify/mergeCore.js';
import { countGeometryTriangles } from '../utils/countTriangles.js';
import { createSlicer } from '../utils/slicer.js';
import {
  applyShadowFlags,
  buildCounts,
  cloneOriginal,
  collectItems,
  createBakedMaterial,
  hlodAtlases,
  hlodStats,
  originalIndices,
  type HlodBuildResult,
} from './buildHlod.js';
import { Hlod, type HlodNode } from './Hlod.js';
import {
  createAtlasMaterial,
  createAtlasTexture,
  isAtlasMaterial,
  type TextureAtlas,
} from './textureAtlas.js';

const KIND = 'hlod';

/**
 * Proxy positions are stored on a grid with a step of at most this fraction of the node
 * error (see docs/logic/saved-data.md).
 */
const POSITION_GRID = 1 / 32;
/** Grid step of proxy UVs (at most; a fraction of a texture repeat). */
const UV_GRID = 2 ** -12;

/** Options of {@link exportHlod} and {@link importHlod}. */
export interface HlodDataOptions {
  /**
   * Aborts the export / import: the promise rejects with `signal.reason`.
   */
  signal?: AbortSignal;
}

/** Options of {@link importHlod}. */
export interface ImportHlodOptions extends HlodDataOptions {
  /**
   * Decompress the proxies in Web Workers, so that the main thread only builds the objects.
   * Falls back to the main thread (in short tasks) when workers are not available or fail.
   * @default true where `Worker` exists
   */
  workers?: boolean;
  /**
   * Worker pool to decompress in. When omitted, a temporary pool is created (only for data
   * large enough to be worth it) and disposed after the import.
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
  /** Nodes in `Hlod.nodes` order (root first). */
  nodes: NodeData[];
  bakedMaterials: number;
  bakedTexturedMaterials: number;
  /** Absent in data written before border locking. */
  lockedBorderVertices?: number;
}

type Groups = [number, number, number][];

interface NodeData {
  depth: number;
  /** min xyz, max xyz */
  box: number[];
  error: number;
  textureError: number;
  bakedError: number;
  children: number[];
  /** Input meshes of a leaf, by traversal index. */
  items: number[];
  proxy: {
    attributes: AttributeData[];
    index: ArrayRef;
    groups: Groups;
    /** Groups of the baked variant (same buffers), if any. */
    bakedGroups: Groups | null;
    /** Groups of the atlas variant (same buffers), if any. */
    atlasGroups?: Groups | null;
  } | null;
  atlasTextureError?: number;
  atlasError?: number;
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
export async function exportHlod(hlod: Hlod, options: HlodDataOptions = {}): Promise<ArrayBuffer> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const slice = createSlicer(signal);
  const originals = hlod.nodes.flatMap((n) => n.originals);
  const byIndex: Mesh[] = [];
  for (const mesh of originals) {
    const index = originalIndices.get(mesh);
    if (index === undefined) {
      throw new Error('exportHlod expects an Hlod created by buildHlod or importHlod.');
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
  const atlas = hlodAtlases.get(hlod);

  const writer = new ContainerWriter();
  const nodeIndex = new Map(hlod.nodes.map((n, i) => [n, i]));
  const nodes: NodeData[] = [];
  for (const node of hlod.nodes) {
    const proxy = node.proxy;
    let proxyData: NodeData['proxy'] = null;
    if (proxy) {
      const index = proxy.geometry.getIndex();
      if (!index) throw new Error('exportHlod: a proxy has no index.');
      proxyData = {
        attributes: writeAttributes(writer, proxy.geometry, proxyGrid(node.error)),
        index: writer.add(index.array, rotationSafe(proxy.geometry) ? 'triangles' : 'index'),
        groups: groupsOf(proxy.geometry),
        bakedGroups: node.bakedProxy ? groupsOf(node.bakedProxy.geometry) : null,
        atlasGroups: node.atlasProxy ? groupsOf(node.atlasProxy.geometry) : null,
      };
    }
    nodes.push({
      depth: node.depth,
      box: [...node.box.min.toArray(), ...node.box.max.toArray()],
      error: node.error,
      textureError: node.textureError,
      bakedError: node.bakedError,
      atlasTextureError: node.atlasTextureError,
      atlasError: node.atlasError,
      children: node.children.map((c) => nodeIndex.get(c) as number),
      items: node.originals.map((m) => originalIndices.get(m) as number),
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
    nodes,
    bakedMaterials: buildCounts.get(hlod)?.bakedMaterials ?? 0,
    bakedTexturedMaterials: buildCounts.get(hlod)?.bakedTexturedMaterials ?? 0,
    lockedBorderVertices: buildCounts.get(hlod)?.lockedBorderVertices ?? 0,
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

/** Grid steps of the proxy attributes of a node with the given error. */
function proxyGrid(error: number): GridStep {
  return (name, array) => {
    if (name === 'position') return gridStepFor(error * POSITION_GRID, array);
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
): Promise<HlodBuildResult> {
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
): Promise<HlodBuildResult> {
  const signal = options.signal;
  const reader = await ContainerReader.open<HlodBody>(data, KIND);
  await slice();
  signal?.throwIfAborted();
  const body = reader.body;
  const { items, skippedMeshes, originalTriangles } = collectItems(root);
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
  let nodeChunks: Promise<void>[] = [];
  const pool = decodePool(reader, body, options);
  if (pool) {
    used.pool = pool;
    nodeChunks = await decodeInWorkers(reader, body, pool, decoded, decodingSignal, slice);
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
    for (const n of body.nodes) {
      const box = new Box3().setFromArray(n.box);
      nodes.push({
        depth: n.depth,
        box,
        sphere: box.getBoundingSphere(new Sphere()),
        error: n.error,
        textureError: n.textureError,
        bakedError: n.bakedError,
        atlasTextureError: n.atlasTextureError ?? 0,
        atlasError: n.atlasError ?? n.error,
        proxy: null,
        bakedProxy: null,
        atlasProxy: null,
        children: [],
        originals: n.items.map((i) => {
          const item = items[i];
          if (!item) throw new Error('Corrupt HLOD data (mesh index out of range).');
          return cloneOriginal(item, i);
        }),
      });
      await slice();
    }
    for (const [i, n] of body.nodes.entries()) {
      const node = nodes[i] as HlodNode;
      node.children = n.children.map((c) => {
        const child = nodes[c];
        if (!child) throw new Error('Corrupt HLOD data (node index out of range).');
        return child;
      });
      if (!n.proxy) continue;
      // Arrays a worker did not decode (no worker, or it failed) are decoded here.
      await nodeChunks[i];
      signal?.throwIfAborted();
      const geometry = new BufferGeometry();
      geometries.push(geometry);
      const attributes = readAttributes(reader, n.proxy.attributes, decoded);
      for (const [name, a] of Object.entries(attributes)) {
        geometry.setAttribute(name, toBufferAttribute(a));
      }
      geometry.setIndex(new BufferAttribute(readIndex(reader, n.proxy.index, decoded), 1));
      node.proxy = proxyMesh(geometry, n.proxy.groups, node, materials, '');
      const variant = (groups: Groups, suffix: string): Mesh => {
        const shared = new BufferGeometry();
        for (const [name, attribute] of Object.entries(geometry.attributes)) {
          shared.setAttribute(name, attribute);
        }
        shared.setIndex(geometry.getIndex());
        geometries.push(shared);
        return proxyMesh(shared, groups, node, materials, suffix);
      };
      if (n.proxy.bakedGroups) node.bakedProxy = variant(n.proxy.bakedGroups, '-baked');
      if (n.proxy.atlasGroups) node.atlasProxy = variant(n.proxy.atlasGroups, '-atlas');
      await slice();
    }

    const rootNode = nodes[0];
    if (!rootNode) throw new Error('Corrupt HLOD data (no nodes).');
    applyShadowFlags(rootNode);
    const hlod = new Hlod(rootNode, materials, ownMaterials);
    hlod.name = body.name;
    if (atlas) hlodAtlases.set(hlod, atlas);
    const stats = hlodStats(nodes, {
      meshes: items.length,
      skippedMeshes,
      originalTriangles,
      mergeTimeMs: 0,
      lockedBorderVertices: body.lockedBorderVertices ?? 0,
      bakedMaterials: body.bakedMaterials,
      bakedTexturedMaterials: body.bakedTexturedMaterials,
      atlasTextures: atlas ? atlas.pixels.length / (atlas.tileSize * atlas.tileSize * 4) : 0,
      atlasTileSize: atlas?.tileSize ?? 0,
      buildTimeMs: performance.now() - startTime,
    });
    buildCounts.set(hlod, stats);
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
  body: HlodBody,
  options: ImportHlodOptions,
): SimplifyWorkerPool | null {
  if (options.workers === false) return null;
  if (options.pool) return options.pool;
  if (typeof Worker === 'undefined') return null;
  let bytes = 0;
  for (const node of body.nodes) {
    for (const array of proxyArrays(node)) bytes += reader.stored(array.ref).byteLength;
    if (bytes >= importTuning.minWorkerBytes) return new SimplifyWorkerPool();
  }
  return null;
}

/** The arrays of a node's proxy (positions and UVs dequantized as well). */
function proxyArrays(node: NodeData): Omit<EncodedArray, 'entry' | 'byteOffset'>[] {
  if (!node.proxy) return [];
  const arrays: Omit<EncodedArray, 'entry' | 'byteOffset'>[] = node.proxy.attributes.map((a) =>
    a.grid
      ? { ref: a.array, grid: { itemSize: a.itemSize, origin: a.grid.origin, step: a.grid.step } }
      : { ref: a.array },
  );
  arrays.push({ ref: node.proxy.index });
  return arrays;
}

/**
 * Sends the stored proxy arrays to `pool` in chunks of consecutive nodes (copies of their
 * bytes: `data` is not detached) and puts the decoded arrays in `decoded`. Returns, per
 * node, a promise that settles when its chunk is done; it never rejects (a failed chunk is
 * left to the main thread).
 */
async function decodeInWorkers(
  reader: ContainerReader<HlodBody>,
  body: HlodBody,
  pool: SimplifyWorkerPool,
  decoded: Map<ArrayRef, TypedArray>,
  signal: AbortSignal,
  slice: () => Promise<void>,
): Promise<Promise<void>[]> {
  const nodeChunks: Promise<void>[] = [];
  // One listener on `signal` for all jobs (not one each: many listeners warn in Node).
  const jobs: AbortController[] = [];
  signal.addEventListener('abort', () => {
    for (const job of jobs) job.abort(signal.reason);
  });
  let chunk: { arrays: Omit<EncodedArray, 'byteOffset'>[]; start: number; end: number } | null =
    null;
  let chunkNodes = 0;
  const send = (): void => {
    if (!chunk) {
      for (let k = 0; k < chunkNodes; k++) nodeChunks.push(Promise.resolve());
      chunkNodes = 0;
      return;
    }
    const { start, end } = chunk;
    const arrays = chunk.arrays.map((a) => ({
      ...a,
      byteOffset: reader.stored(a.ref).byteOffset - start,
    }));
    const job = new AbortController();
    jobs.push(job);
    const done = pool.decodeArrays(reader.buffer.slice(start, end), arrays, job.signal).then(
      (results) => {
        for (const [i, array] of results.entries()) decoded.set(arrays[i]?.ref as number, array);
      },
      () => {
        // Decoded on the main thread instead (or the import was aborted).
      },
    );
    for (let k = 0; k < chunkNodes; k++) nodeChunks.push(done);
    chunk = null;
    chunkNodes = 0;
  };
  for (const node of body.nodes) {
    for (const array of proxyArrays(node)) {
      const { entry, byteOffset, byteLength } = reader.stored(array.ref);
      chunk ??= { arrays: [], start: byteOffset, end: byteOffset };
      chunk.arrays.push({ ...array, entry });
      chunk.start = Math.min(chunk.start, byteOffset);
      chunk.end = Math.max(chunk.end, byteOffset + byteLength);
    }
    chunkNodes++;
    if (chunk && chunk.end - chunk.start >= importTuning.chunkBytes) {
      send();
      await slice();
    }
  }
  send();
  return nodeChunks;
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

function groupsOf(geometry: BufferGeometry): Groups {
  return geometry.groups.map((g) => [g.start, g.count, g.materialIndex ?? 0]);
}

function proxyMesh(
  geometry: BufferGeometry,
  groups: Groups,
  node: HlodNode,
  materials: Material[],
  suffix: string,
): Mesh {
  for (const [start, count, materialIndex] of groups)
    geometry.addGroup(start, count, materialIndex);
  geometry.boundingBox = node.box.clone();
  geometry.boundingSphere = node.sphere.clone();
  const mesh = new Mesh(geometry, materials);
  mesh.name = `hlod-proxy-d${node.depth}${suffix}`;
  mesh.matrixAutoUpdate = false;
  mesh.visible = false;
  return mesh;
}
