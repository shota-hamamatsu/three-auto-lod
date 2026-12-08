// Putting an Hlod together from built or imported parts (shared by buildHlod and importHlod):
// proxy meshes, shadow flags, statistics and the record that exportHlod reads.
import { Mesh } from 'three';
import type { BufferGeometry, Material } from 'three';
import { countGeometryTriangles } from '../utils/countTriangles.js';
import { shareGeometry, type Group } from '../utils/shareGeometry.js';
import type { BuildHlodStats, HlodDepthStats } from './buildHlod.js';
import { texturedProxy, type Hlod, type HlodNode, type HlodProxy } from './Hlod.js';
import type { TextureAtlas } from './textureAtlas.js';

/**
 * What `exportHlod` needs to know about an {@link Hlod} that is not in the object itself.
 */
export interface HlodRecord {
  /**
   * Position of each original clone in the traversal order of the input (see
   * `collectItems`), by which saved data refers to the meshes.
   */
  originalIndices: ReadonlyMap<Mesh, number>;
  /** The texture atlas the proxies are drawn with, if any. */
  atlas: TextureAtlas | null;
  /** Build statistics that are kept in saved data. */
  bakedMaterials: number;
  bakedTexturedMaterials: number;
  lockedBorderVertices: number;
}

/** The {@link HlodRecord} of each Hlod created by `buildHlod` or `importHlod`. */
export const hlodRecords = new WeakMap<Hlod, HlodRecord>();

/** The statistics of an HLOD made of `nodes` (per depth, bake, atlas) plus `base`. */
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

/**
 * Proxies cast (receive) shadows when any original mesh below them does, so that switching
 * to a proxy keeps the shadows. Returns the flags of `node`.
 */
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

/** The groups of each variant of a proxy (see `bakeLayouts`); `null` for a missing variant. */
export interface ProxyLayouts {
  textured: readonly Group[];
  atlas: readonly Group[] | null;
  baked: readonly Group[] | null;
}

/**
 * The proxies of `node`, preferred first (see `HlodNode.proxies`): `geometry` (attributes and
 * index) drawn with each layout. The textured proxy owns `geometry`; the variants share its
 * buffers. A variant's error includes the texture detail it loses.
 */
export function createProxies(
  node: HlodNode,
  geometry: BufferGeometry,
  materials: Material[],
  layouts: ProxyLayouts,
  textureError: { baked: number; atlas: number },
): HlodProxy[] {
  const textured = [...layouts.textured];
  geometry.clearGroups();
  for (const g of textured) geometry.addGroup(g.start, g.count, g.materialIndex);
  geometry.boundingBox = node.box.clone();
  geometry.boundingSphere = node.sphere.clone();
  const mesh = (meshGeometry: BufferGeometry, suffix: string): Mesh => {
    const proxy = new Mesh(meshGeometry, materials);
    proxy.name = `hlod-proxy-d${node.depth}${suffix}`;
    proxy.matrixAutoUpdate = false;
    proxy.visible = false;
    return proxy;
  };
  const proxies: HlodProxy[] = [];
  if (layouts.baked) {
    proxies.push({
      kind: 'baked',
      mesh: mesh(shareGeometry(geometry, layouts.baked), '-baked'),
      error: Math.max(node.error, textureError.baked),
    });
  }
  if (layouts.atlas) {
    proxies.push({
      kind: 'atlas',
      mesh: mesh(shareGeometry(geometry, layouts.atlas), '-atlas'),
      error: Math.max(node.error, textureError.atlas),
    });
  }
  proxies.push({ kind: 'textured', mesh: mesh(geometry, ''), error: node.error });
  return proxies;
}
