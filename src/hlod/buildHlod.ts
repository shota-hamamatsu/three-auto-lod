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
import type { Color, Material, Object3D } from 'three';
import { toBufferAttribute } from '../io/attributes.js';
import { toRawGeometry, type SimplifyOptions } from '../simplify/simplifyGeometry.js';
import { countGeometryTriangles } from '../utils/countTriangles.js';
import type { PreparedLevels } from '../worker/protocol.js';
import { SimplifyWorkerPool } from '../worker/SimplifyWorkerPool.js';
import { Hlod, type HlodNode } from './Hlod.js';
import { bakedColorOf, textureDetailError } from './bakeMaterial.js';
import {
  MaterialTable,
  materialRank,
  mergeMeshes,
  type MergeItem,
  type VertexColorBake,
} from './mergeMeshes.js';

export interface BuildHlodOptions extends SimplifyOptions {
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

export interface HlodBuildStats {
  /** Meshes placed in the hierarchy. */
  meshes: number;
  /** Meshes ignored (skinned, instanced, batched, morph targets, invisible). */
  skippedMeshes: number;
  nodes: number;
  leaves: number;
  /** Depth of the deepest node (root = 0). */
  depth: number;
  originalTriangles: number;
  /** Total proxy triangles per depth (the whole scene at that depth). */
  trianglesPerDepth: number[];
  /** Total proxy draw calls per depth, using the baked variant where there is one. */
  drawCallsPerDepth: number[];
  /** Total draw calls per depth of the textured (per-material) proxy variants. */
  texturedDrawCallsPerDepth: number[];
  /** Time spent merging meshes on the main thread, in milliseconds. */
  mergeTimeMs: number;
  /** Distinct materials folded into proxy vertex colors. */
  bakedMaterials: number;
  /** Of those, materials with a color map baked as its average color. */
  bakedTexturedMaterials: number;
  /**
   * Nodes whose baked proxy has a larger error than the textured one because of lost
   * texture detail (the baked proxy switches in farther away).
   */
  textureLimitedNodes: number;
  buildTimeMs: number;
}

export interface HlodBuildResult {
  hlod: Hlod;
  stats: HlodBuildStats;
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
): Promise<HlodBuildResult> {
  const startTime = performance.now();
  const signal = options.signal;
  signal?.throwIfAborted();
  const maxPerLeaf = Math.max(1, options.maxMeshesPerLeaf ?? 16);
  const errorRatio = options.proxyErrorRatio ?? 0.01;
  const minRatio = options.minProxyRatio ?? 0;
  const minProxyTriangles = options.minProxyTriangles ?? 64;

  const { items, skippedMeshes, originalTriangles } = collectItems(root);

  const nodes: HlodNode[] = [];
  const nodeItems = new Map<HlodNode, Item[]>();
  const rootNode = partition(items, 0, maxPerLeaf, nodes, nodeItems);
  const itemIndex = new Map(items.map((item, i) => [item, i]));
  for (const [node, list] of nodeItems) {
    node.originals = list.map((item) => cloneOriginal(item, itemIndex.get(item) as number));
  }

  if ((options.proxyVertexColors ?? true) && (options.bakeTextures ?? true)) {
    // Image analysis takes a few ms per large texture; spread it over several tasks.
    await analyzeTextures(items, signal);
  }

  const table = new MaterialTable();
  const bake =
    (options.proxyVertexColors ?? true)
      ? createBake(
          items.map((i) => i.mesh),
          options.bakeTextures ?? true,
        )
      : undefined;
  const bakedMaterials = bake?.count ?? 0;
  const bakedTexturedMaterials = bake?.textured ?? 0;
  const textureTolerance = options.textureDetailTolerance ?? 0.02;
  const measureTextures =
    bake !== undefined && bakedTexturedMaterials > 0 && Number.isFinite(textureTolerance);
  const pool = options.pool ?? new SimplifyWorkerPool();
  const depth = nodes.reduce((max, n) => Math.max(max, n.depth), 0);
  let mergeTimeMs = 0;
  let done = 0;
  options.onProgress?.(0, nodes.length);

  try {
    for (let d = depth; d >= 0; d--) {
      const jobs: Promise<void>[] = [];
      for (const node of nodes.filter((n) => n.depth === d)) {
        await yieldToEventLoop();
        signal?.throwIfAborted();
        const mergeStart = performance.now();
        const inputs: MergeItem[] =
          node.children.length === 0
            ? node.originals.map((m) => ({
                geometry: m.geometry,
                matrix: m.matrix,
                material: m.material,
              }))
            : node.children
                .filter((c) => c.proxy)
                .map((c) => ({
                  geometry: (c.proxy as Mesh).geometry,
                  matrix: null,
                  material: table.list,
                  colorsBaked: true,
                }));
        // Per-material groups (textures intact) with baked vertex colors: the same buffers
        // serve the textured proxy and, with other groups, the one-draw-call baked proxy.
        const merged = mergeMeshes(inputs, table, { bake: bake?.bake, keepMaterialGroups: true });
        const inputTriangles = countGeometryTriangles(merged);
        // Simplify down to the floor; the error budget decides where it actually stops.
        const target = Math.max(minProxyTriangles, Math.floor(inputTriangles * minRatio));
        const budget = node.sphere.radius * errorRatio;
        const { raw, transfer } = toRawGeometry(merged, { forTransfer: true, transferOwned: true });
        mergeTimeMs += performance.now() - mergeStart;

        const childError = Math.max(0, ...node.children.map((c) => c.error));
        node.textureError =
          node.children.length > 0
            ? Math.max(0, ...node.children.map((c) => c.textureError))
            : measureTextures && bake
              ? leafTextureError(node.originals, bake.bake, textureTolerance)
              : 0;
        const job = pool
          .prepareAndSimplify(
            raw,
            [Math.min(1, target / Math.max(1, inputTriangles))],
            {
              ...options,
              // An unbounded error lets Prune drop whole objects even for mild targets.
              maxError: budget,
              compact: true,
            },
            transfer,
            signal,
          )
          .then((result) => {
            node.proxy = createProxy(result, node, table.list);
            node.bakedProxy = bake ? applyBakeLayouts(node.proxy, bake.bake, table) : null;
            node.error = childError + (result.levels[0]?.error ?? 0);
            node.bakedError = Math.max(node.error, node.textureError);
            options.onProgress?.(++done, nodes.length);
          });
        // Jobs started before an abort reject too; keep them from being reported as unhandled.
        job.catch(() => undefined);
        jobs.push(job);
      }
      await Promise.all(jobs);
    }
    signal?.throwIfAborted();
  } catch (error) {
    // Free the proxies built so far.
    for (const node of nodes) node.proxy?.geometry.dispose();
    bake?.bake.material.dispose();
    throw error;
  } finally {
    if (!options.pool) pool.dispose();
  }

  applyShadowFlags(rootNode);
  const hlod = new Hlod(rootNode, table.list);
  hlod.name = root.name ? `${root.name} (HLOD)` : 'HLOD';
  bakeCounts.set(hlod, { bakedMaterials, bakedTexturedMaterials });
  return {
    hlod,
    stats: hlodStats(nodes, {
      meshes: items.length,
      skippedMeshes,
      originalTriangles,
      mergeTimeMs,
      bakedMaterials,
      bakedTexturedMaterials,
      buildTimeMs: performance.now() - startTime,
    }),
  };
}

/**
 * Original meshes that the HLOD of `root` is made of, with their transform relative to
 * `root`, in traversal order.
 * @internal
 */
export function collectItems(root: Object3D): {
  items: Item[];
  skippedMeshes: number;
  originalTriangles: number;
} {
  root.updateMatrixWorld(true);
  const inverseRoot = new Matrix4().copy(root.matrixWorld).invert();
  const items: Item[] = [];
  let skippedMeshes = 0;
  let originalTriangles = 0;
  root.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    const mesh = object as Mesh;
    if (!isSupported(mesh)) {
      skippedMeshes++;
      return;
    }
    const geometry = mesh.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const matrix = new Matrix4().multiplyMatrices(inverseRoot, mesh.matrixWorld);
    const box = (geometry.boundingBox as Box3).clone().applyMatrix4(matrix);
    items.push({ mesh, matrix, box, center: box.getCenter(new Vector3()) });
    originalTriangles += countGeometryTriangles(geometry);
  });
  return { items, skippedMeshes, originalTriangles };
}

/**
 * Position of each original clone in the traversal order of the input (see
 * {@link collectItems}); used to export and re-import an HLOD.
 * @internal
 */
export const originalIndices = new WeakMap<Mesh, number>();

/** Baked material counts of each Hlod, kept in exported data. @internal */
export const bakeCounts = new WeakMap<
  Hlod,
  { bakedMaterials: number; bakedTexturedMaterials: number }
>();

/** A clone of an original mesh with its transform relative to the HLOD root. @internal */
export function cloneOriginal(item: Item, index: number): Mesh {
  const clone = item.mesh.clone(false);
  clone.matrixAutoUpdate = false;
  clone.matrix.copy(item.matrix);
  clone.matrixWorldNeedsUpdate = true;
  originalIndices.set(clone, index);
  return clone;
}

/** @internal */
export function hlodStats(
  nodes: readonly HlodNode[],
  base: Omit<
    HlodBuildStats,
    | 'nodes'
    | 'leaves'
    | 'depth'
    | 'trianglesPerDepth'
    | 'drawCallsPerDepth'
    | 'texturedDrawCallsPerDepth'
    | 'textureLimitedNodes'
  >,
): HlodBuildStats {
  const depth = nodes.reduce((max, n) => Math.max(max, n.depth), 0);
  const trianglesPerDepth = new Array<number>(depth + 1).fill(0);
  const drawCallsPerDepth = new Array<number>(depth + 1).fill(0);
  const texturedDrawCallsPerDepth = new Array<number>(depth + 1).fill(0);
  for (const node of nodes) {
    if (!node.proxy) continue;
    const cheapest = node.bakedProxy ?? node.proxy;
    trianglesPerDepth[node.depth] =
      (trianglesPerDepth[node.depth] ?? 0) + countGeometryTriangles(node.proxy.geometry);
    drawCallsPerDepth[node.depth] =
      (drawCallsPerDepth[node.depth] ?? 0) + cheapest.geometry.groups.length;
    texturedDrawCallsPerDepth[node.depth] =
      (texturedDrawCallsPerDepth[node.depth] ?? 0) + node.proxy.geometry.groups.length;
  }
  return {
    ...base,
    nodes: nodes.length,
    leaves: nodes.filter((n) => n.children.length === 0).length,
    depth,
    trianglesPerDepth,
    drawCallsPerDepth,
    texturedDrawCallsPerDepth,
    textureLimitedNodes: nodes.filter((n) => n.bakedProxy && n.textureError > n.error).length,
  };
}

function isSupported(mesh: Mesh): boolean {
  const flags = mesh as Partial<
    Record<'isSkinnedMesh' | 'isInstancedMesh' | 'isBatchedMesh', boolean>
  >;
  if (flags.isSkinnedMesh || flags.isInstancedMesh || flags.isBatchedMesh) return false;
  if (!mesh.visible) return false;
  const geometry = mesh.geometry;
  if (Object.keys(geometry.morphAttributes).length > 0) return false;
  return geometry.getAttribute('position') !== undefined;
}

/** Median split along the longest axis of the item centers. */
function partition(
  items: Item[],
  depth: number,
  maxPerLeaf: number,
  nodes: HlodNode[],
  leafItems: Map<HlodNode, Item[]>,
): HlodNode {
  const box = new Box3();
  for (const item of items) box.union(item.box);
  const node: HlodNode = {
    depth,
    box,
    sphere: box.getBoundingSphere(new Sphere()),
    error: 0,
    textureError: 0,
    bakedError: 0,
    proxy: null,
    bakedProxy: null,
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
  node.children = [
    partition(sorted.slice(0, half), depth + 1, maxPerLeaf, nodes, leafItems),
    partition(sorted.slice(half), depth + 1, maxPerLeaf, nodes, leafItems),
  ];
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
  for (const proxy of [node.proxy, node.bakedProxy]) {
    if (!proxy) continue;
    proxy.castShadow = cast;
    proxy.receiveShadow = receive;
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

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof MessageChannel === 'undefined') {
      setTimeout(resolve, 0);
      return;
    }
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/**
 * Analyses the color maps of all materials (results are cached per texture), yielding to
 * the event loop whenever a slice of work exceeds a few milliseconds.
 */
async function analyzeTextures(
  items: readonly Item[],
  signal: AbortSignal | undefined,
): Promise<void> {
  const seen = new Set<Material>();
  let sliceStart = performance.now();
  for (const { mesh } of items) {
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      if (seen.has(material)) continue;
      seen.add(material);
      if (!(material as Partial<MeshStandardMaterial>).map) continue;
      if (performance.now() - sliceStart > 8) {
        await yieldToEventLoop();
        signal?.throwIfAborted();
        sliceStart = performance.now();
      }
      bakedColorOf(material, true);
    }
  }
}

/**
 * Creates the shared vertex-colored material for proxies. Roughness and metalness are the
 * triangle-weighted averages of the bakeable materials (one value per proxy material).
 */
/** Material that baked proxies are drawn with. @internal */
export function createBakedMaterial(roughness: number, metalness: number): MeshStandardMaterial {
  return new MeshStandardMaterial({ name: 'hlod-baked', vertexColors: true, roughness, metalness });
}

function createBake(
  meshes: readonly Mesh[],
  textures: boolean,
): { bake: VertexColorBake; count: number; textured: number } | undefined {
  const colorOf = (material: Material): Color | null => bakedColorOf(material, textures);
  const seen = new Set<Material>();
  let textured = 0;
  let weight = 0;
  let roughness = 0;
  let metalness = 0;
  for (const mesh of meshes) {
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const triangles = countGeometryTriangles(mesh.geometry) / list.length;
    for (const material of list) {
      if (colorOf(material) === null) continue;
      const standard = material as MeshStandardMaterial;
      if (!seen.has(material) && standard.map) textured++;
      seen.add(material);
      weight += triangles;
      roughness += standard.roughness * triangles;
      metalness += standard.metalness * triangles;
    }
  }
  if (seen.size === 0) return undefined;
  const material = createBakedMaterial(roughness / weight, metalness / weight);
  // The baked material can itself be baked again when child proxies are merged.
  return { bake: { material, colorOf }, count: seen.size, textured };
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

/**
 * Sets up the two draw layouts of a proxy whose groups are per material, ordered by
 * `materialRank` (see `keepMaterialGroups`):
 *
 * - `proxy` (textured): untextured bakeable materials in one vertex-colored group,
 *   textured and non-bakeable materials in their own groups (textures intact).
 * - returned baked variant: all bakeable materials, including textured ones baked as their
 *   average color, in one group. It shares attributes and index with `proxy` (same GPU
 *   buffers). `null` when there is no textured bakeable material (it would equal `proxy`).
 */
function applyBakeLayouts(proxy: Mesh, bake: VertexColorBake, table: MaterialTable): Mesh | null {
  const source = proxy.geometry;
  const perMaterial = source.groups.map((g) => ({ ...g }));
  const bakedIndex = table.indexOf(bake.material);
  const collapse = (maxRank: number): Group[] => {
    let end = 0;
    let first = 0;
    for (const group of perMaterial) {
      if (materialRank(table.list[group.materialIndex ?? 0], bake) > maxRank) break;
      end = group.start + group.count;
      first++;
    }
    if (first === 0) return perMaterial;
    return [{ start: 0, count: end, materialIndex: bakedIndex }, ...perMaterial.slice(first)];
  };

  const textured = collapse(0);
  source.clearGroups();
  for (const g of textured) source.addGroup(g.start, g.count, g.materialIndex);

  const baked = collapse(1);
  if (baked.length >= textured.length) return null;

  const geometry = new BufferGeometry();
  for (const [name, attribute] of Object.entries(source.attributes)) {
    geometry.setAttribute(name, attribute);
  }
  geometry.setIndex(source.getIndex());
  for (const g of baked) geometry.addGroup(g.start, g.count, g.materialIndex);
  geometry.boundingBox = source.boundingBox?.clone() ?? null;
  geometry.boundingSphere = source.boundingSphere?.clone() ?? null;

  const variant = new Mesh(geometry, proxy.material);
  variant.name = proxy.name + '-baked';
  variant.matrixAutoUpdate = false;
  variant.visible = false;
  return variant;
}
