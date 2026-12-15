// buildHlod: the flow of an HLOD build (partition, proxies bottom-up in workers, cleanup on
// abort). The parts live in hlodInputs, borderLocks, proxyBake and hlodAssembly.
import { Box3, BufferAttribute, BufferGeometry, Sphere, Vector3 } from 'three';
import type { Mesh, Object3D } from 'three';
import { toBufferAttribute, type SimplifyOptions } from '../simplify/simplifyGeometry.js';
import type { SkipReason } from '../utils/skipReason.js';
import { createSlicer, yieldToEventLoop } from '../utils/slicer.js';
import type { MergedProxy } from '../worker/protocol.js';
import { SimplifyWorkerPool } from '../worker/SimplifyWorkerPool.js';
import { nodeBorderLocks } from './borderLocks.js';
import { Hlod, texturedProxy, type HlodNode } from './Hlod.js';
import { applyShadowFlags, createProxies, hlodRecords, hlodStats } from './hlodAssembly.js';
import { cloneOriginal, collectItems, type Item } from './hlodInputs.js';
import { failFast, type FailFast } from '../utils/failFast.js';
import { createMergeJob, MaterialTable, type MergeItem } from './mergeMeshes.js';
import { MAX_COARSENING, packPositions, positionStep } from './proxyPositions.js';
import {
  bakeLayouts,
  buildAtlas,
  createBake,
  leafAtlasError,
  leafTextureError,
  type Atlas,
  type Bake,
} from './proxyBake.js';

/**
 * Options of {@link buildHlod}. Of the simplification options, only the attribute weights and
 * `prune` apply: the error bound of each proxy comes from `proxyErrorRatio`, and borders are
 * locked where nodes meet (`lockNodeBorders`).
 */
export interface BuildHlodOptions extends Pick<
  SimplifyOptions,
  'normalWeight' | 'colorWeight' | 'prune'
> {
  /**
   * Maximum number of meshes in a leaf node.
   * @default 16
   */
  maxMeshesPerLeaf?: number;
  /**
   * Error budget of a proxy, as a fraction of its node's bounding-sphere radius.
   * A proxy is simplified as far as this budget allows (small objects are dropped
   * entirely once they are below it), like the geometric error of a 3D Tiles tile.
   * Larger values give lighter proxies that switch in later (closer to the camera).
   * @default 0.01
   */
  proxyErrorRatio?: number;
  /**
   * Proxies are not simplified below this fraction of their (merged) input triangles.
   * @default 0 (only the error budget limits simplification)
   */
  minProxyRatio?: number;
  /**
   * Proxies are not simplified below this many triangles.
   * @default 64
   */
  minProxyTriangles?: number;
  /**
   * Fold simple materials (opaque, front-sided MeshStandard / MeshPhysical without emission, alpha map, alpha test or clipping) into vertex colors of the proxies,
   * so that a proxy needs one draw call for all of them instead of one per material.
   * Other materials keep their own group.
   * @default true
   */
  proxyVertexColors?: boolean;
  /**
   * With `proxyVertexColors`, also bake materials with a color map, using the map's
   * average color (computed on the main thread from a downscaled copy of the image).
   * @default true
   */
  bakeTextures?: boolean;
  /**
   * With baked textures, the lost texture detail is added to the proxy error: the
   * world-space size of the texture's mip texels at the first mip level whose contrast
   * (difference to the average color, linear units) is at most this value. Proxies of
   * detailed textures therefore switch in only once that detail is below `pixelError`.
   * `Infinity` ignores texture detail (error is purely geometric).
   * @default 0.02
   */
  textureDetailTolerance?: number;
  /**
   * With baked textures, also put the color maps into a texture atlas (downscaled to
   * square tiles) and give proxies a third variant that draws them from the atlas in the
   * same call as the untextured materials. It is used between the textured proxy (one call
   * per texture, until the atlas' texels are small enough on screen) and the baked proxy
   * (average colors). Maps with a texture transform or a second UV set, non-sRGB maps and
   * images that cannot be read keep their own draw call.
   * @default true
   */
  textureAtlas?: boolean;
  /**
   * Side of an atlas tile in texels (a power of two). Halved when the atlas would exceed
   * 4096 x 4096 texels.
   * @default 256
   */
  atlasTileSize?: number;
  /**
   * Keep vertices fixed in proxies where meshes of different nodes meet (vertices on the
   * open border of a mesh at exactly the same position as one of a mesh in another node),
   * so that neighbouring proxies, and proxies next to original meshes, join without gaps
   * on continuous surfaces such as terrain tiles. Other open borders can still move.
   * @default true
   */
  lockNodeBorders?: boolean;
  /**
   * Store proxy normals and colors as 8-bit integers (4 bytes per vertex each instead of
   * 12), UVs within [-1, 1] as half floats and positions as normalized 16-bit integers on a
   * grid of at most 1/32 of the proxy error (1/4 for proxies that are large compared with
   * their error; the proxy meshes' matrix maps them back).
   * @default true
   */
  quantizeProxies?: boolean;
  /**
   * Worker pool to simplify proxies in. A temporary pool is created when omitted.
   */
  pool?: SimplifyWorkerPool;
  /** Called after each proxy has been generated. */
  onProgress?: (done: number, total: number) => void;
  /**
   * Aborts the build: pending simplifications are cancelled (their workers terminated)
   * and the promise rejects with `signal.reason`.
   */
  signal?: AbortSignal;
}

/** Proxy statistics of one depth of the HLOD hierarchy (all proxies at that depth). */
export interface HlodDepthStats {
  /** Total proxy triangles (the whole scene drawn with the proxies of this depth). */
  triangles: number;
  /** Total proxy draw calls, per variant. */
  drawCalls: {
    /** With the baked variant where there is one (otherwise the textured one). */
    baked: number;
    /** With the atlas variant where there is one (otherwise the textured one). */
    atlas: number;
    /** With the textured (per-material) variant. */
    textured: number;
  };
}

/** Statistics of {@link buildHlod} and {@link importHlod}. */
export interface BuildHlodStats {
  /** Number of `Mesh` objects found (including skipped ones). */
  meshes: number;
  /** Number of meshes placed in the hierarchy. */
  hlodMeshes: number;
  /**
   * Number of skipped meshes per reason (`skinned`, `instanced`, `batched`, `morph`,
   * `invisible`, `unsupported`; `small` and `noReduction` are always 0).
   */
  skipped: Record<SkipReason, number>;
  nodes: number;
  leaves: number;
  /** Depth of the deepest node (root = 0). */
  depth: number;
  /** Triangle count of the placed meshes. */
  originalTriangles: number;
  /** Proxy statistics per depth (`depths[0]` = the root). */
  depths: HlodDepthStats[];
  /** Positions kept fixed in proxies because meshes of different nodes meet there. */
  lockedBorderVertices: number;
  /** Folding of materials into proxy vertex colors (`proxyVertexColors`, `bakeTextures`). */
  bake: {
    /** Distinct materials folded into proxy vertex colors. */
    materials: number;
    /** Of those, materials with a color map baked as its average color. */
    texturedMaterials: number;
    /**
     * Nodes whose baked proxy has a larger error than the textured one because of lost
     * texture detail (the baked proxy switches in farther away).
     */
    textureLimitedNodes: number;
  };
  /** The texture atlas (`textureAtlas`); zeros without an atlas. */
  atlas: {
    /** Color maps in the atlas. */
    textures: number;
    /** Tile side in texels. */
    tileSize: number;
  };
  /**
   * Time spent on the main thread preparing merges (collecting the inputs; the merging
   * itself runs in workers), in milliseconds. 0 for {@link importHlod}.
   */
  mergeTimeMs: number;
  /** Wall-clock time of the build (or import), in milliseconds. */
  buildTimeMs: number;
}

export interface BuildHlodResult {
  hlod: Hlod;
  stats: BuildHlodStats;
}

/**
 * Builds a hierarchical LoD for all meshes under `root`.
 *
 * The meshes are partitioned into a binary hierarchy (median split along the longest axis
 * of the mesh centers). Every node gets a proxy: the merged representation of its children
 * (original meshes for leaves, child proxies otherwise), simplified in a worker and
 * compacted to its own vertex buffers. Proxies are built bottom-up, all nodes of a depth
 * in parallel.
 *
 * The input is not modified: originals in the result are clones sharing geometry and
 * materials. Non-mesh objects (lights, cameras, ...) are not carried over.
 */
export async function buildHlod(
  root: Object3D,
  options: BuildHlodOptions = {},
): Promise<BuildHlodResult> {
  const startTime = performance.now();
  const signal = options.signal;
  signal?.throwIfAborted();
  const settings = resolveOptions(options);

  // Large scenes (tens of thousands of meshes) take hundreds of milliseconds to collect,
  // split and clone: yield to the event loop now and then.
  const slice = createSlicer(signal);
  const { items, meshes, skipped, originalTriangles } = await collectItems(root, slice);

  const nodes: HlodNode[] = [];
  const nodeItems = new Map<HlodNode, Item[]>();
  const rootNode = await partition(items, 0, settings.maxMeshesPerLeaf, nodes, nodeItems, slice);
  const itemIndex = new Map(items.map((item, i) => [item, i]));
  const originalIndices = new Map<Mesh, number>();
  for (const [node, list] of nodeItems) {
    await slice();
    node.originals = list.map((item) => {
      const clone = cloneOriginal(item);
      originalIndices.set(clone, itemIndex.get(item) as number);
      return clone;
    });
  }

  const bake = settings.proxyVertexColors
    ? await createBake(
        items.map((i) => i.mesh),
        settings.bakeTextures,
        slice,
      )
    : undefined;
  const atlas =
    bake && bake.textured > 0 && settings.textureAtlas
      ? await buildAtlas(bake, settings.atlasTileSize, slice)
      : null;
  // Merges also give the atlased materials their tiles.
  const proxyBake =
    bake && atlas
      ? { ...bake, vertexColors: { ...bake.vertexColors, tileOf: atlas.tileOf } }
      : bake;
  const table = new MaterialTable();
  const pool = options.pool ?? new SimplifyWorkerPool();
  let mergeTimeMs: number;
  let lockedBorderVertices = 0;
  // A failed job cancels the others.
  const jobs = failFast(signal);
  try {
    const locks = settings.lockNodeBorders
      ? await nodeBorderLocks(rootNode, nodeItems, pool, jobs, slice)
      : new Map<HlodNode, Float32Array>();
    for (const positions of locks.values()) lockedBorderVertices += positions.length / 3;
    mergeTimeMs = await buildProxies(nodes, {
      settings,
      pool,
      table,
      bake: proxyBake,
      atlas,
      locks,
      signal,
      jobs,
      onProgress: options.onProgress,
    });
  } catch (error) {
    // Free the proxies built so far.
    for (const node of nodes) for (const { mesh } of node.proxies) mesh.geometry.dispose();
    bake?.vertexColors.material.dispose();
    atlas?.material.dispose(); // and the atlas texture
    throw error;
  } finally {
    jobs.done();
    if (!options.pool) pool.dispose();
  }

  applyShadowFlags(rootNode);
  const ownMaterials = table.list.filter(
    (m) => m === bake?.vertexColors.material || m === atlas?.material,
  );
  // Materials only used by the atlas variants are not in the table if no node needed them.
  if (atlas && !ownMaterials.includes(atlas.material)) atlas.material.dispose();
  const hlod = new Hlod(rootNode, table.list, ownMaterials);
  hlod.name = root.name ? `${root.name} (HLOD)` : 'HLOD';
  const stats = hlodStats(nodes, {
    meshes,
    hlodMeshes: items.length,
    skipped,
    originalTriangles,
    lockedBorderVertices,
    bake: { materials: bake?.materials.length ?? 0, texturedMaterials: bake?.textured ?? 0 },
    atlas: { textures: atlas?.atlas.tiles.size ?? 0, tileSize: atlas?.atlas.tileSize ?? 0 },
    mergeTimeMs,
    buildTimeMs: performance.now() - startTime,
  });
  hlodRecords.set(hlod, {
    originalIndices,
    atlas: atlas && ownMaterials.includes(atlas.material) ? atlas.atlas : null,
    stats,
  });
  return { hlod, stats };
}

/**
 * {@link BuildHlodOptions} with the defaults applied (same names), and the simplification
 * options passed on to the workers.
 */
type Settings = Required<
  Omit<
    BuildHlodOptions,
    'normalWeight' | 'colorWeight' | 'prune' | 'pool' | 'onProgress' | 'signal'
  >
> & { simplify: Pick<SimplifyOptions, 'normalWeight' | 'colorWeight' | 'prune'> };

function resolveOptions(options: BuildHlodOptions): Settings {
  return {
    maxMeshesPerLeaf: Math.max(1, options.maxMeshesPerLeaf ?? 16),
    proxyErrorRatio: options.proxyErrorRatio ?? 0.01,
    minProxyRatio: options.minProxyRatio ?? 0,
    minProxyTriangles: options.minProxyTriangles ?? 64,
    proxyVertexColors: options.proxyVertexColors ?? true,
    bakeTextures: options.bakeTextures ?? true,
    textureDetailTolerance: options.textureDetailTolerance ?? 0.02,
    textureAtlas: options.textureAtlas ?? true,
    atlasTileSize: options.atlasTileSize ?? 256,
    lockNodeBorders: options.lockNodeBorders ?? true,
    quantizeProxies: options.quantizeProxies ?? true,
    simplify: {
      ...(options.normalWeight !== undefined && { normalWeight: options.normalWeight }),
      ...(options.colorWeight !== undefined && { colorWeight: options.colorWeight }),
      ...(options.prune !== undefined && { prune: options.prune }),
    },
  };
}

interface ProxyContext {
  settings: Settings;
  pool: SimplifyWorkerPool;
  table: MaterialTable;
  bake: Bake | undefined;
  atlas: Atlas | null;
  /** Positions each node's proxy must keep (see `nodeBorderLocks`). */
  locks: ReadonlyMap<HlodNode, Float32Array>;
  signal: AbortSignal | undefined;
  /** The signal of the pool jobs (also aborted when one fails). */
  jobs: FailFast;
  onProgress: BuildHlodOptions['onProgress'];
}

/**
 * Builds the proxies of all nodes bottom-up, all nodes of a depth in parallel: each node's
 * inputs (original meshes for leaves, child proxies otherwise) are collected here, merged and
 * simplified in a worker. Returns the main-thread time spent collecting, in milliseconds.
 */
async function buildProxies(nodes: readonly HlodNode[], ctx: ProxyContext): Promise<number> {
  const { settings, table, bake, atlas, signal, jobs: jobAbort } = ctx;
  const slice = createSlicer(signal);
  const measureTextures =
    bake !== undefined && bake.textured > 0 && Number.isFinite(settings.textureDetailTolerance);
  /** Nodes left without a proxy although they have content (see below). */
  const lost = new Set<HlodNode>();
  /** Texture detail lost by baking (averages) and by the atlas' tiles, per node. */
  const textureErrors = new Map<HlodNode, { baked: number; atlas: number }>();
  const childMax = (node: HlodNode, error: (child: HlodNode) => number): number =>
    Math.max(0, ...node.children.map(error));
  const textureErrorOf = (node: HlodNode): { baked: number; atlas: number } => {
    if (node.children.length > 0) {
      return {
        baked: childMax(node, (c) => textureErrors.get(c)?.baked ?? 0),
        atlas: childMax(node, (c) => textureErrors.get(c)?.atlas ?? 0),
      };
    }
    const tolerance = settings.textureDetailTolerance;
    return {
      baked: measureTextures ? leafTextureError(node.originals, bake.vertexColors, tolerance) : 0,
      atlas: measureTextures && atlas ? leafAtlasError(node.originals, atlas, tolerance) : 0,
    };
  };
  let mergeTimeMs = 0;
  let done = 0;
  ctx.onProgress?.(0, nodes.length);

  const depth = nodes.reduce((max, n) => Math.max(max, n.depth), 0);
  for (let d = depth; d >= 0; d--) {
    const jobs: Promise<void>[] = [];
    for (const node of nodes.filter((n) => n.depth === d)) {
      // Posting copies the merge inputs; yield between nodes to keep frames flowing.
      await yieldToEventLoop();
      jobAbort.signal.throwIfAborted();
      const childError = childMax(node, (c) => c.error);
      const markLost = (): void => {
        lost.add(node);
        node.error = childError;
        ctx.onProgress?.(++done, nodes.length);
      };
      if (node.children.some((c) => lost.has(c))) {
        // A merge without that child would leave a hole where its content is.
        markLost();
        continue;
      }
      const mergeStart = performance.now();
      // Per-material groups (textures intact) with baked vertex colors: the same buffers
      // serve the textured proxy and, with other groups, the one-draw-call baked proxy.
      const merge = createMergeJob(mergeInputs(node, table), table, {
        bake: bake?.vertexColors,
        atlas: atlas !== null,
      });
      mergeTimeMs += performance.now() - mergeStart;
      const inputTriangles = merge.triangles;
      // Simplify down to the floor; the error budget decides where it actually stops.
      const target = Math.max(
        settings.minProxyTriangles,
        Math.floor(inputTriangles * settings.minProxyRatio),
      );
      const textureError = textureErrorOf(node);
      textureErrors.set(node, textureError);
      const job = ctx.pool
        .mergeAndSimplify(
          merge,
          Math.min(1, target / Math.max(1, inputTriangles)),
          {
            ...settings.simplify,
            // An unbounded error lets Prune drop whole objects even for mild targets.
            maxError: node.sphere.radius * settings.proxyErrorRatio,
            bake: bake !== undefined,
            quantize: settings.quantizeProxies,
            lockPositions: ctx.locks.get(node) ?? null,
            atlas: atlas !== null,
          },
          jobAbort.signal,
        )
        .then((result) => {
          if (inputTriangles > 0 && result.indices.length === 0) {
            // Everything was pruned (only objects smaller than the error budget, e.g. the
            // root of a large city of small buildings). An empty proxy would make the
            // content vanish: leave the node without one, so its children are drawn.
            markLost();
            return;
          }
          const geometry = createProxyGeometry(result);
          const layouts = bake
            ? bakeLayouts(geometry, bake.vertexColors, table, atlas?.material ?? null)
            : { textured: geometry.groups, atlas: null, baked: null };
          node.error = childError + result.error;
          node.proxies = createProxies(node, geometry, table.list, layouts, textureError);
          ctx.onProgress?.(++done, nodes.length);
        });
      // Also keeps jobs that reject after an abort from being reported as unhandled.
      job.catch(jobAbort.fail);
      jobs.push(job);
    }
    await Promise.all(jobs);
    // The children's proxies were the last merge inputs that needed exact positions.
    if (settings.quantizeProxies) await packProxyPositions(nodes, d + 1, slice);
  }
  signal?.throwIfAborted();
  if (settings.quantizeProxies) await packProxyPositions(nodes, 0, slice);
  return mergeTimeMs;
}

/** Packs the proxy positions of the nodes at `depth` (see `packPositions`). */
async function packProxyPositions(
  nodes: readonly HlodNode[],
  depth: number,
  slice: () => Promise<void>,
): Promise<void> {
  for (const node of nodes) {
    const proxy = texturedProxy(node);
    if (node.depth !== depth || !proxy) continue;
    const positions = proxy.geometry.getAttribute('position').array;
    if (!(positions instanceof Float32Array)) continue;
    const step = positionStep(node.error, positions);
    packPositions(
      proxy.geometry,
      step,
      node.proxies.map((p) => p.mesh),
      step * MAX_COARSENING,
    );
    await slice();
  }
}

/** What a node's proxy is merged from: its original meshes (leaves) or its children's proxies. */
function mergeInputs(node: HlodNode, table: MaterialTable): MergeItem[] {
  if (node.children.length === 0) {
    return node.originals.map((m) => ({
      geometry: m.geometry,
      matrix: m.matrix,
      material: m.material,
    }));
  }
  return node.children
    .map(texturedProxy)
    .filter((proxy) => proxy !== null)
    .map((proxy) => ({
      geometry: proxy.geometry,
      matrix: null,
      material: table.list,
      colorsBaked: true,
    }));
}

/** Median split along the longest axis of the item centers. */
async function partition(
  items: Item[],
  depth: number,
  maxPerLeaf: number,
  nodes: HlodNode[],
  leafItems: Map<HlodNode, Item[]>,
  slice: () => Promise<void>,
): Promise<HlodNode> {
  await slice();
  const box = new Box3();
  for (const item of items) box.union(item.box);
  const node: HlodNode = {
    depth,
    box,
    sphere: box.getBoundingSphere(new Sphere()),
    error: 0,
    proxies: [],
    children: [],
    originals: [],
  };
  nodes.push(node);

  if (items.length <= maxPerLeaf) {
    leafItems.set(node, items);
    return node;
  }
  const centers = new Box3();
  for (const item of items) centers.expandByPoint(item.center);
  const size = centers.getSize(new Vector3());
  const axis = size.x >= size.y && size.x >= size.z ? 'x' : size.y >= size.z ? 'y' : 'z';
  const sorted = [...items].sort((a, b) => a.center[axis] - b.center[axis]);
  const half = Math.ceil(sorted.length / 2);
  // In order: nodes are numbered depth-first (saved data relies on it).
  const first = await partition(
    sorted.slice(0, half),
    depth + 1,
    maxPerLeaf,
    nodes,
    leafItems,
    slice,
  );
  const second = await partition(
    sorted.slice(half),
    depth + 1,
    maxPerLeaf,
    nodes,
    leafItems,
    slice,
  );
  node.children = [first, second];
  return node;
}

/** The geometry of a proxy compacted by a worker, with one group per merge range. */
function createProxyGeometry(result: MergedProxy): BufferGeometry {
  const geometry = new BufferGeometry();
  for (const [name, a] of Object.entries(result.attributes)) {
    geometry.setAttribute(name, toBufferAttribute(a));
  }
  geometry.setIndex(new BufferAttribute(result.indices, 1));
  let offset = 0;
  result.ranges.forEach((range, i) => {
    const count = result.rangeCounts[i] ?? 0;
    if (count > 0) geometry.addGroup(offset, count, range.materialIndex ?? 0);
    offset += count;
  });
  return geometry;
}
