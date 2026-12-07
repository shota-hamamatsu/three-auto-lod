import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Sphere,
  Vector3,
} from 'three';
import type { Color, Material, Object3D, Texture } from 'three';
import { toBufferAttribute } from '../io/attributes.js';
import { transformPoint } from '../simplify/mergeCore.js';
import { toRawGeometry, type SimplifyOptions } from '../simplify/simplifyGeometry.js';
import { emptySkipCounts, type SkipReason } from '../utils/skipReason.js';
import { countGeometryTriangles } from '../utils/countTriangles.js';
import { createSlicer, yieldToEventLoop } from '../utils/slicer.js';
import type { PreparedLevels } from '../worker/protocol.js';
import { SimplifyWorkerPool } from '../worker/SimplifyWorkerPool.js';
import { Hlod, texturedProxy, type HlodNode, type HlodProxy } from './Hlod.js';
import {
  bakedColorOf,
  bakedSurfaceOf,
  textureDetailError,
  textureDetailSize,
  uvWorldScale,
} from './bakeMaterial.js';
import {
  atlasTileSize as fitTileSize,
  createAtlasMaterial,
  createAtlasTexture,
  isAtlasable,
  readTile,
  tileCode,
  type TextureAtlas,
} from './textureAtlas.js';
import {
  createMergeJob,
  MaterialTable,
  materialRank,
  type MergeItem,
  type VertexColorBake,
} from './mergeMeshes.js';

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
   * 12). Positions and UVs stay 32-bit floats.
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

/** @internal */
export interface Item {
  mesh: Mesh;
  /** Mesh transform relative to the HLOD root. */
  matrix: Matrix4;
  box: Box3;
  center: Vector3;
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
  const rootNode = await partition(items, 0, settings.maxPerLeaf, nodes, nodeItems, slice);
  const itemIndex = new Map(items.map((item, i) => [item, i]));
  for (const [node, list] of nodeItems) {
    await slice();
    node.originals = list.map((item) => cloneOriginal(item, itemIndex.get(item) as number));
  }

  const bake = settings.vertexColors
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
  const table = new MaterialTable();
  const pool = options.pool ?? new SimplifyWorkerPool();
  let mergeTimeMs: number;
  let lockedBorderVertices = 0;
  try {
    const locks = settings.lockNodeBorders
      ? await nodeBorderLocks(rootNode, nodeItems, pool, signal, slice)
      : new Map<HlodNode, Float32Array>();
    for (const positions of locks.values()) lockedBorderVertices += positions.length / 3;
    mergeTimeMs = await buildProxies(nodes, {
      settings,
      pool,
      table,
      bake,
      atlas,
      locks,
      signal,
      onProgress: options.onProgress,
    });
  } catch (error) {
    // Free the proxies built so far.
    for (const node of nodes) for (const { mesh } of node.proxies) mesh.geometry.dispose();
    bake?.bake.material.dispose();
    atlas?.material.dispose(); // and the atlas texture
    throw error;
  } finally {
    if (!options.pool) pool.dispose();
  }

  applyShadowFlags(rootNode);
  const ownMaterials = table.list.filter((m) => m === bake?.bake.material || m === atlas?.material);
  // Materials only used by the atlas variants are not in the table if no node needed them.
  if (atlas && !ownMaterials.includes(atlas.material)) atlas.material.dispose();
  const hlod = new Hlod(rootNode, table.list, ownMaterials);
  hlod.name = root.name ? `${root.name} (HLOD)` : 'HLOD';
  const bakedMaterials = bake?.count ?? 0;
  const bakedTexturedMaterials = bake?.textured ?? 0;
  buildCounts.set(hlod, { bakedMaterials, bakedTexturedMaterials, lockedBorderVertices });
  if (atlas && ownMaterials.includes(atlas.material)) hlodAtlases.set(hlod, atlas.atlas);
  return {
    hlod,
    stats: hlodStats(nodes, {
      meshes,
      hlodMeshes: items.length,
      skipped,
      originalTriangles,
      lockedBorderVertices,
      bake: { materials: bakedMaterials, texturedMaterials: bakedTexturedMaterials },
      atlas: { textures: atlas?.atlas.tiles.size ?? 0, tileSize: atlas?.atlas.tileSize ?? 0 },
      mergeTimeMs,
      buildTimeMs: performance.now() - startTime,
    }),
  };
}

/** {@link BuildHlodOptions} with the defaults applied. */
interface Settings {
  maxPerLeaf: number;
  errorRatio: number;
  minRatio: number;
  minProxyTriangles: number;
  vertexColors: boolean;
  bakeTextures: boolean;
  textureTolerance: number;
  textureAtlas: boolean;
  atlasTileSize: number;
  lockNodeBorders: boolean;
  quantize: boolean;
  /** The simplification options passed on to the workers. */
  simplify: Pick<SimplifyOptions, 'normalWeight' | 'colorWeight' | 'prune'>;
}

function resolveOptions(options: BuildHlodOptions): Settings {
  return {
    maxPerLeaf: Math.max(1, options.maxMeshesPerLeaf ?? 16),
    errorRatio: options.proxyErrorRatio ?? 0.01,
    minRatio: options.minProxyRatio ?? 0,
    minProxyTriangles: options.minProxyTriangles ?? 64,
    vertexColors: options.proxyVertexColors ?? true,
    bakeTextures: options.bakeTextures ?? true,
    textureTolerance: options.textureDetailTolerance ?? 0.02,
    textureAtlas: options.textureAtlas ?? true,
    atlasTileSize: options.atlasTileSize ?? 256,
    lockNodeBorders: options.lockNodeBorders ?? true,
    quantize: options.quantizeProxies ?? true,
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
  onProgress: BuildHlodOptions['onProgress'];
}

/**
 * Builds the proxies of all nodes bottom-up, all nodes of a depth in parallel: each node's
 * inputs (original meshes for leaves, child proxies otherwise) are collected here, merged and
 * simplified in a worker. Returns the main-thread time spent collecting, in milliseconds.
 */
async function buildProxies(nodes: readonly HlodNode[], ctx: ProxyContext): Promise<number> {
  const { settings, table, bake, atlas, signal } = ctx;
  const measureTextures =
    bake !== undefined && bake.textured > 0 && Number.isFinite(settings.textureTolerance);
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
    const tolerance = settings.textureTolerance;
    return {
      baked: measureTextures ? leafTextureError(node.originals, bake.bake, tolerance) : 0,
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
      signal?.throwIfAborted();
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
        bake: bake?.bake,
        keepMaterialGroups: true,
        atlas: atlas !== null,
        forTransfer: true,
      });
      mergeTimeMs += performance.now() - mergeStart;
      const inputTriangles = merge.triangles;
      // Simplify down to the floor; the error budget decides where it actually stops.
      const target = Math.max(
        settings.minProxyTriangles,
        Math.floor(inputTriangles * settings.minRatio),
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
            maxError: node.sphere.radius * settings.errorRatio,
            bake: bake !== undefined,
            quantize: settings.quantize,
            lockPositions: ctx.locks.get(node) ?? null,
            atlas: atlas !== null,
          },
          signal,
        )
        .then((result) => {
          if (inputTriangles > 0 && (result.levels[0]?.indices.length ?? 0) === 0) {
            // Everything was pruned (only objects smaller than the error budget, e.g. the
            // root of a large city of small buildings). An empty proxy would make the
            // content vanish: leave the node without one, so its children are drawn.
            markLost();
            return;
          }
          const proxy = createProxy(result, node, table.list);
          const variants = bake
            ? applyBakeLayouts(proxy, bake.bake, table, atlas?.material ?? null)
            : { baked: null, atlas: null };
          node.error = childError + (result.levels[0]?.error ?? 0);
          node.proxies = proxyVariants(node.error, proxy, variants, textureError);
          ctx.onProgress?.(++done, nodes.length);
        });
      // Jobs started before an abort reject too; keep them from being reported as unhandled.
      job.catch(() => undefined);
      jobs.push(job);
    }
    await Promise.all(jobs);
  }
  signal?.throwIfAborted();
  return mergeTimeMs;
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

/**
 * Original meshes that the HLOD of `root` is made of, with their transform relative to
 * `root`, in traversal order.
 * @internal
 */
export async function collectItems(
  root: Object3D,
  slice: () => Promise<void> = () => Promise.resolve(),
): Promise<{
  items: Item[];
  meshes: number;
  skipped: Record<SkipReason, number>;
  originalTriangles: number;
}> {
  root.updateMatrixWorld(true);
  const inverseRoot = new Matrix4().copy(root.matrixWorld).invert();
  const meshes: Mesh[] = [];
  root.traverse((object) => {
    if (object instanceof Mesh) meshes.push(object as Mesh);
  });
  const items: Item[] = [];
  const skipped = emptySkipCounts();
  let originalTriangles = 0;
  // 141,200 meshes (generated 200x200 city) took 113-178 ms in one task.
  for (const mesh of meshes) {
    await slice();
    const reason = skipReasonOf(mesh);
    if (reason) {
      skipped[reason]++;
      continue;
    }
    const geometry = mesh.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const matrix = new Matrix4().multiplyMatrices(inverseRoot, mesh.matrixWorld);
    const box = (geometry.boundingBox as Box3).clone().applyMatrix4(matrix);
    items.push({ mesh, matrix, box, center: box.getCenter(new Vector3()) });
    originalTriangles += countGeometryTriangles(geometry);
  }
  return { items, meshes: meshes.length, skipped, originalTriangles };
}

/**
 * Position of each original clone in the traversal order of the input (see
 * {@link collectItems}); used to export and re-import an HLOD.
 * @internal
 */
export const originalIndices = new WeakMap<Mesh, number>();

/** Texture atlas of each Hlod (kept in exported data). @internal */
export const hlodAtlases = new WeakMap<Hlod, TextureAtlas>();

/** Build statistics of each Hlod that are kept in exported data. @internal */
export const buildCounts = new WeakMap<
  Hlod,
  { bakedMaterials: number; bakedTexturedMaterials: number; lockedBorderVertices: number }
>();

/** A clone of an original mesh with its transform relative to the HLOD root. @internal */
export function cloneOriginal(item: Item, index: number): Mesh {
  const source = item.mesh;
  // `clone()` runs `new Mesh()`, whose default arguments create a geometry and a material that
  // `copy` then replaces: constructing with the source's own is the same mesh in 60% of the time
  // (35,299 meshes: 180 -> 115 ms). Subclasses keep `clone()` (their constructors may differ).
  const clone =
    source.constructor === Mesh
      ? new Mesh(source.geometry, source.material).copy(source, false)
      : source.clone(false);
  clone.matrixAutoUpdate = false;
  clone.matrix.copy(item.matrix);
  clone.matrixWorldNeedsUpdate = true;
  originalIndices.set(clone, index);
  return clone;
}

/** @internal */
export function hlodStats(
  nodes: readonly HlodNode[],
  base: Omit<BuildHlodStats, 'nodes' | 'leaves' | 'depth' | 'depths' | 'bake'> & {
    bake: Omit<BuildHlodStats['bake'], 'textureLimitedNodes'>;
  },
): BuildHlodStats {
  const depth = nodes.reduce((max, n) => Math.max(max, n.depth), 0);
  const depths = Array.from({ length: depth + 1 }, (): HlodDepthStats => ({
    triangles: 0,
    drawCalls: { baked: 0, atlas: 0, textured: 0 },
  }));
  for (const node of nodes) {
    const stats = depths[node.depth];
    const textured = texturedProxy(node);
    if (!textured || !stats) continue;
    const drawCalls = (kind: HlodProxy['kind']): number =>
      (node.proxies.find((p) => p.kind === kind)?.mesh ?? textured).geometry.groups.length;
    stats.triangles += countGeometryTriangles(textured.geometry);
    stats.drawCalls.baked += drawCalls('baked');
    stats.drawCalls.atlas += drawCalls('atlas');
    stats.drawCalls.textured += drawCalls('textured');
  }
  return {
    ...base,
    nodes: nodes.length,
    leaves: nodes.filter((n) => n.children.length === 0).length,
    depth,
    depths,
    bake: {
      ...base.bake,
      textureLimitedNodes: nodes.filter((n) =>
        n.proxies.some((p) => p.kind === 'baked' && p.error > n.error),
      ).length,
    },
  };
}

function skipReasonOf(mesh: Mesh): SkipReason | null {
  const flags = mesh as Partial<
    Record<'isSkinnedMesh' | 'isInstancedMesh' | 'isBatchedMesh', boolean>
  >;
  if (flags.isSkinnedMesh) return 'skinned';
  if (flags.isInstancedMesh) return 'instanced';
  if (flags.isBatchedMesh) return 'batched';
  if (!mesh.visible) return 'invisible';
  const geometry = mesh.geometry;
  if (Object.keys(geometry.morphAttributes).length > 0) return 'morph';
  return geometry.getAttribute('position') !== undefined ? null : 'unsupported';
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

/**
 * Proxies cast (receive) shadows when any original mesh below them does, so that switching
 * to a proxy keeps the shadows. Returns the flags of `node`.
 */
/** @internal */
export function applyShadowFlags(node: HlodNode): { cast: boolean; receive: boolean } {
  let cast = node.originals.some((m) => m.castShadow);
  let receive = node.originals.some((m) => m.receiveShadow);
  for (const child of node.children) {
    const flags = applyShadowFlags(child);
    cast ||= flags.cast;
    receive ||= flags.receive;
  }
  for (const { mesh } of node.proxies) {
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
  }
  return { cast, receive };
}

function createProxy(result: PreparedLevels, node: HlodNode, materials: Material[]): Mesh {
  const level = result.levels[0];
  const attributes = result.levelAttributes?.[0];
  if (!level || !attributes) throw new Error('Worker did not return a compacted proxy.');

  const geometry = new BufferGeometry();
  for (const [name, a] of Object.entries(attributes))
    geometry.setAttribute(name, toBufferAttribute(a));
  geometry.setIndex(new BufferAttribute(level.indices, 1));
  let offset = 0;
  result.ranges.forEach((range, i) => {
    const count = level.rangeCounts[i] ?? 0;
    if (count > 0) geometry.addGroup(offset, count, range.materialIndex ?? 0);
    offset += count;
  });
  geometry.boundingBox = node.box.clone();
  geometry.boundingSphere = node.sphere.clone();

  const proxy = new Mesh(geometry, materials);
  proxy.name = `hlod-proxy-d${node.depth}`;
  proxy.matrixAutoUpdate = false;
  proxy.visible = false;
  return proxy;
}

/**
 * The proxies of a node, preferred first (see `HlodNode.proxies`), from the textured proxy
 * and its variants. A variant's error includes the texture detail it loses.
 * @internal
 */
export function proxyVariants(
  error: number,
  textured: Mesh,
  variants: { baked: Mesh | null; atlas: Mesh | null },
  textureError: { baked: number; atlas: number },
): HlodProxy[] {
  const proxies: HlodProxy[] = [];
  if (variants.baked) {
    proxies.push({
      kind: 'baked',
      mesh: variants.baked,
      error: Math.max(error, textureError.baked),
    });
  }
  if (variants.atlas) {
    proxies.push({
      kind: 'atlas',
      mesh: variants.atlas,
      error: Math.max(error, textureError.atlas),
    });
  }
  proxies.push({ kind: 'textured', mesh: textured, error });
  return proxies;
}

/**
 * Positions each node's proxy must keep: open-border positions of its meshes that equal
 * an open-border position of a mesh outside the node (where neighbouring nodes meet).
 * Border positions are found per geometry in workers, then transformed into HLOD space
 * with the same arithmetic as the merge, so that they match bit-exactly.
 */
async function nodeBorderLocks(
  root: HlodNode,
  nodeItems: ReadonlyMap<HlodNode, readonly Item[]>,
  pool: SimplifyWorkerPool,
  signal: AbortSignal | undefined,
  slice: () => Promise<void>,
): Promise<Map<HlodNode, Float32Array>> {
  // Leaves in depth-first order: every subtree covers a contiguous range of leaf numbers.
  const leaves: HlodNode[] = [];
  const range = new Map<HlodNode, [number, number]>();
  const parent = new Map<HlodNode, HlodNode>();
  const visit = (node: HlodNode): void => {
    const first = leaves.length;
    if (node.children.length === 0) leaves.push(node);
    for (const child of node.children) {
      parent.set(child, node);
      visit(child);
    }
    range.set(node, [first, leaves.length]);
  };
  visit(root);

  const geometries = new Map<BufferGeometry, Promise<Float32Array>>();
  for (const items of nodeItems.values()) {
    await slice();
    for (const { mesh } of items) {
      if (geometries.has(mesh.geometry)) continue;
      const { raw, transfer } = toRawGeometry(mesh.geometry, {
        forTransfer: true,
        only: ['position'],
      });
      const job = pool.borderPositions(raw, transfer, signal);
      job.catch(() => undefined);
      geometries.set(mesh.geometry, job);
    }
  }
  const borders = new Map<BufferGeometry, Float32Array>();
  for (const [geometry, job] of geometries) borders.set(geometry, await job);
  signal?.throwIfAborted();

  // Leaves touching each border position (keyed by the bits of the transformed position).
  const touching = new Map<string, { position: [number, number, number]; leaves: number[] }>();
  const point = new Float32Array(3);
  const bits = new Uint32Array(point.buffer);
  for (let leafIndex = 0; leafIndex < leaves.length; leafIndex++) {
    await slice();
    for (const { mesh, matrix } of nodeItems.get(leaves[leafIndex] as HlodNode) ?? []) {
      const local = borders.get(mesh.geometry) as Float32Array;
      for (let i = 0; i < local.length; i += 3) {
        transformPoint(
          matrix.elements,
          local[i] as number,
          local[i + 1] as number,
          local[i + 2] as number,
          point,
          0,
        );
        for (let c = 0; c < 3; c++) if (point[c] === 0) point[c] = 0; // -0 -> 0
        const key = `${bits[0]},${bits[1]},${bits[2]}`;
        let entry = touching.get(key);
        if (!entry) {
          entry = {
            position: [point[0] as number, point[1] as number, point[2] as number],
            leaves: [],
          };
          touching.set(key, entry);
        }
        if (entry.leaves.at(-1) !== leafIndex) entry.leaves.push(leafIndex);
      }
    }
  }

  // A position is locked in every node that contains some, but not all, of its leaves.
  const perNode = new Map<HlodNode, Map<string, [number, number, number]>>();
  for (const [key, { position, leaves: touched }] of touching) {
    if (touched.length < 2) continue;
    await slice();
    const lo = Math.min(...touched);
    const hi = Math.max(...touched);
    for (const leafIndex of touched) {
      let node: HlodNode | undefined = leaves[leafIndex];
      while (node) {
        const [first, end] = range.get(node) as [number, number];
        if (first <= lo && hi < end) break; // contains all of them
        let set = perNode.get(node);
        if (!set) perNode.set(node, (set = new Map<string, [number, number, number]>()));
        set.set(key, position);
        node = parent.get(node);
      }
    }
  }
  const locks = new Map<HlodNode, Float32Array>();
  for (const [node, set] of perNode) {
    const array = new Float32Array(set.size * 3);
    let o = 0;
    for (const p of set.values()) {
      array[o++] = p[0];
      array[o++] = p[1];
      array[o++] = p[2];
    }
    locks.set(node, array);
  }
  return locks;
}

/**
 * Creates the shared vertex-colored material that baked proxies are drawn with. Roughness and
 * metalness are the triangle-weighted averages of the bakeable materials (see
 * `bakedSurfaceOf`). @internal
 */
export function createBakedMaterial(roughness: number, metalness: number): MeshStandardMaterial {
  return new MeshStandardMaterial({ name: 'hlod-baked', vertexColors: true, roughness, metalness });
}

interface Bake {
  bake: VertexColorBake;
  count: number;
  textured: number;
  roughness: number;
  metalness: number;
  /** Baked materials, in first-use order. */
  materials: Material[];
}

/**
 * Collects the bakeable materials and their triangle-weighted surface. Color maps are analysed
 * here (a few ms per large texture, results cached per texture), in slices.
 */
async function createBake(
  meshes: readonly Mesh[],
  textures: boolean,
  slice: () => Promise<void>,
): Promise<Bake | undefined> {
  const colorOf = (material: Material): Color | null => bakedColorOf(material, textures);
  const seen = new Set<Material>();
  let textured = 0;
  let weight = 0;
  let roughness = 0;
  let metalness = 0;
  for (const mesh of meshes) {
    await slice();
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const triangles = countGeometryTriangles(mesh.geometry) / list.length;
    for (const material of list) {
      if (colorOf(material) === null) continue;
      const standard = material as MeshStandardMaterial;
      if (!seen.has(material) && standard.map) textured++;
      seen.add(material);
      weight += triangles;
      const surface = bakedSurfaceOf(material);
      roughness += surface.roughness * triangles;
      metalness += surface.metalness * triangles;
    }
  }
  if (seen.size === 0) return undefined;
  const material = createBakedMaterial(roughness / weight, metalness / weight);
  // The baked material can itself be baked again when child proxies are merged.
  return {
    bake: { material, colorOf },
    count: seen.size,
    textured,
    roughness: roughness / weight,
    metalness: metalness / weight,
    materials: [...seen],
  };
}

/**
 * Largest texture detail (world units) lost by baking the textured materials of these
 * meshes as average colors. Materials that are not baked contribute nothing.
 */
function leafTextureError(
  meshes: readonly Mesh[],
  bake: VertexColorBake,
  tolerance: number,
): number {
  let error = 0;
  for (const mesh of meshes) {
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of new Set(list)) {
      if (!(material as Partial<MeshStandardMaterial>).map || bake.colorOf(material) === null)
        continue;
      const e = textureDetailError(material, mesh.geometry, mesh.matrix, tolerance);
      if (e !== null) error = Math.max(error, e);
    }
  }
  return error;
}

type Group = BufferGeometry['groups'][number];

/** The texture atlas of a build and the material that draws proxies from it. */
interface Atlas {
  atlas: TextureAtlas;
  material: Material;
}

/**
 * Sets up the draw layouts of a proxy whose groups are per material, ordered by
 * `materialRank` (see `keepMaterialGroups`):
 *
 * - `proxy` (textured): untextured bakeable materials in one vertex-colored group,
 *   textured and non-bakeable materials in their own groups (textures intact).
 * - `atlas`: also the textured materials of the atlas in that group, drawn with the atlas
 *   material. `null` without an atlas material, UVs or atlas tiles, or when no material of
 *   the proxy is in the atlas.
 * - `baked`: all bakeable materials, including textured ones baked as their average color,
 *   in one group. `null` when there is no textured bakeable material (it would equal `proxy`).
 *
 * The variants share attributes and index with `proxy` (same GPU buffers).
 */
function applyBakeLayouts(
  proxy: Mesh,
  bake: VertexColorBake,
  table: MaterialTable,
  atlasMaterial: Material | null,
): { baked: Mesh | null; atlas: Mesh | null } {
  const source = proxy.geometry;
  const perMaterial = source.groups.map((g) => ({ ...g }));
  const collapse = (maxRank: number, material: Material): Group[] => {
    let end = 0;
    let first = 0;
    for (const group of perMaterial) {
      if (materialRank(table.list[group.materialIndex ?? 0], bake) > maxRank) break;
      end = group.start + group.count;
      first++;
    }
    if (first === 0) return perMaterial;
    const merged = { start: 0, count: end, materialIndex: table.indexOf(material) };
    return [merged, ...perMaterial.slice(first)];
  };

  const textured = collapse(0, bake.material);
  source.clearGroups();
  for (const g of textured) source.addGroup(g.start, g.count, g.materialIndex);

  const variant = (groups: Group[], suffix: string): Mesh => {
    const geometry = new BufferGeometry();
    for (const [name, attribute] of Object.entries(source.attributes)) {
      geometry.setAttribute(name, attribute);
    }
    geometry.setIndex(source.getIndex());
    for (const g of groups) geometry.addGroup(g.start, g.count, g.materialIndex);
    geometry.boundingBox = source.boundingBox?.clone() ?? null;
    geometry.boundingSphere = source.boundingSphere?.clone() ?? null;
    const mesh = new Mesh(geometry, proxy.material);
    mesh.name = `${proxy.name}-${suffix}`;
    mesh.matrixAutoUpdate = false;
    mesh.visible = false;
    return mesh;
  };

  const hasAtlasData =
    atlasMaterial !== null &&
    source.getAttribute('uv') !== undefined &&
    source.getAttribute('atlasTile') !== undefined;
  const atlasGroups = hasAtlasData ? collapse(1, atlasMaterial) : textured;
  const baked = collapse(2, bake.material);
  return {
    atlas: atlasGroups.length < textured.length ? variant(atlasGroups, 'atlas') : null,
    baked: baked.length < textured.length ? variant(baked, 'baked') : null,
  };
}

/**
 * Builds the texture atlas of the baked textured materials whose maps can be atlased,
 * reading the images in slices (yielding between them), and the material that draws it.
 * Sets `bake.tileOf`. `null` when no map could be read.
 */
async function buildAtlas(
  bake: Bake,
  preferredTileSize: number,
  slice: () => Promise<void>,
): Promise<Atlas | null> {
  const textures: Texture[] = [];
  for (const material of bake.materials) {
    const map = (material as Partial<MeshStandardMaterial>).map;
    if (map && isAtlasable(map) && !textures.includes(map)) textures.push(map);
  }
  const tileSize = fitTileSize(textures.length, preferredTileSize);
  if (textures.length === 0 || tileSize === null) return null;

  const tiles: Uint8Array[] = [];
  const tileOfTexture = new Map<Texture, number>();
  for (const texture of textures) {
    await slice();
    const pixels = readTile(texture, tileSize);
    if (!pixels) continue;
    tileOfTexture.set(texture, tiles.length);
    tiles.push(pixels);
  }
  if (tiles.length === 0) return null;

  const pixels = new Uint8Array(tiles.length * tileSize * tileSize * 4);
  tiles.forEach((tile, i) => pixels.set(tile, i * tile.length));
  const { texture, columns } = createAtlasTexture(pixels, tileSize);
  const atlas: TextureAtlas = { texture, tileSize, columns, tiles: tileOfTexture, pixels };
  const material = createAtlasMaterial(atlas, bake.roughness, bake.metalness);
  bake.bake.tileOf = (m: Material) => {
    const map = (m as Partial<MeshStandardMaterial>).map;
    if (!map || !tileOfTexture.has(map) || bake.bake.colorOf(m) === null) return null;
    return tileCode(atlas, map);
  };
  return { atlas, material };
}

/**
 * Largest texture detail (world units) lost by drawing the atlased materials of these
 * meshes from the atlas' downscaled tiles: the tile texel size, or the detail lost by
 * averaging if that is smaller (nearly uniform maps). 0 for maps no larger than a tile.
 */
function leafAtlasError(meshes: readonly Mesh[], atlas: Atlas, tolerance: number): number {
  const { tiles, tileSize } = atlas.atlas;
  let error = 0;
  for (const mesh of meshes) {
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of new Set(list)) {
      const m = material as Partial<MeshStandardMaterial>;
      const map = m.map;
      if (!map || !tiles.has(map)) continue;
      const image = map.image as { width: number; height: number };
      if (Math.max(image.width, image.height) <= tileSize) continue;
      const tint = m.color ? Math.max(m.color.r, m.color.g, m.color.b) : 1;
      if (tint <= 0) continue;
      const averaged = textureDetailSize(map, tolerance / tint);
      const size = Math.min(averaged ?? 1, 1 / tileSize);
      if (size === 0) continue;
      const scale = uvWorldScale(mesh.geometry, mesh.matrix);
      if (scale !== null) error = Math.max(error, size * scale);
    }
  }
  return error;
}
