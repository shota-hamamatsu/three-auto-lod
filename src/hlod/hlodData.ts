import { Box3, BufferAttribute, BufferGeometry, Mesh, Sphere } from 'three';
import type { Material, Object3D, MeshStandardMaterial } from 'three';
import {
  readAttributes,
  readIndex,
  toBufferAttribute,
  writeAttributes,
  type AttributeData,
} from '../io/attributes.js';
import { ContainerReader, ContainerWriter, type ArrayRef } from '../io/container.js';
import { countGeometryTriangles } from '../utils/countTriangles.js';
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
 */
export function exportHlod(hlod: Hlod): ArrayBuffer {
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
  const nodes = hlod.nodes.map((node): NodeData => {
    const proxy = node.proxy;
    let proxyData: NodeData['proxy'] = null;
    if (proxy) {
      const index = proxy.geometry.getIndex();
      if (!index) throw new Error('exportHlod: a proxy has no index.');
      proxyData = {
        attributes: writeAttributes(writer, proxy.geometry),
        index: writer.add(index.array),
        groups: groupsOf(proxy.geometry),
        bakedGroups: node.bakedProxy ? groupsOf(node.bakedProxy.geometry) : null,
        atlasGroups: node.atlasProxy ? groupsOf(node.atlasProxy.geometry) : null,
      };
    }
    return {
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
    };
  });

  const body: HlodBody = {
    name: hlod.name,
    itemTriangles: writer.add(
      Uint32Array.from(byIndex, (mesh) => countGeometryTriangles(mesh.geometry)),
    ),
    materials,
    atlas: atlas ? { tileSize: atlas.tileSize, tiles: writer.add(atlas.pixels) } : null,
    nodes,
    bakedMaterials: buildCounts.get(hlod)?.bakedMaterials ?? 0,
    bakedTexturedMaterials: buildCounts.get(hlod)?.bakedTexturedMaterials ?? 0,
    lockedBorderVertices: buildCounts.get(hlod)?.lockedBorderVertices ?? 0,
  };
  return writer.finish(KIND, body);
}

/**
 * Rebuilds an {@link Hlod} from data saved with {@link exportHlod}, without merging or
 * simplifying.
 *
 * `root` must be the same model the data was built from: meshes are matched in traversal
 * order and checked by count and triangle count (a mismatch throws). Like `buildHlod`, the
 * input is not modified. Needs no worker.
 */
export function importHlod(root: Object3D, data: ArrayBuffer | ArrayBufferView): HlodBuildResult {
  const startTime = performance.now();
  const reader = new ContainerReader<HlodBody>(data, KIND);
  const body = reader.body;
  const { items, skippedMeshes, originalTriangles } = collectItems(root);

  const itemTriangles = reader.get(body.itemTriangles);
  if (itemTriangles.length !== items.length) {
    throw new Error(
      `The HLOD data does not match this model: ${itemTriangles.length} meshes were saved, ` +
        `the model has ${items.length}.`,
    );
  }
  items.forEach((item, i) => {
    const triangles = countGeometryTriangles(item.mesh.geometry);
    if (triangles !== itemTriangles[i]) {
      throw new Error(
        `The HLOD data does not match this model: mesh #${i} ("${item.mesh.name}") has ` +
          `${triangles} triangles, the data expects ${itemTriangles[i]}.`,
      );
    }
  });

  const sources = sourceMaterials(items.map((i) => i.mesh));
  let atlas: TextureAtlas | null = null;
  if (body.atlas) {
    const pixels = reader.get(body.atlas.tiles) as Uint8Array;
    const { texture, columns } = createAtlasTexture(pixels, body.atlas.tileSize);
    atlas = { texture, columns, tileSize: body.atlas.tileSize, tiles: new Map(), pixels };
  }
  const ownMaterials: Material[] = [];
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
    if (!material) throw new Error('The HLOD data does not match the materials of this model.');
    return material;
  });

  const nodes: HlodNode[] = body.nodes.map((n) => {
    const box = new Box3().setFromArray(n.box);
    return {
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
    };
  });
  body.nodes.forEach((n, i) => {
    const node = nodes[i] as HlodNode;
    node.children = n.children.map((c) => nodes[c] as HlodNode);
    if (!n.proxy) return;
    const geometry = new BufferGeometry();
    for (const [name, a] of Object.entries(readAttributes(reader, n.proxy.attributes))) {
      geometry.setAttribute(name, toBufferAttribute(a));
    }
    geometry.setIndex(new BufferAttribute(readIndex(reader, n.proxy.index), 1));
    node.proxy = proxyMesh(geometry, n.proxy.groups, node, materials, '');
    const variant = (groups: Groups, suffix: string): Mesh => {
      const shared = new BufferGeometry();
      for (const [name, attribute] of Object.entries(geometry.attributes)) {
        shared.setAttribute(name, attribute);
      }
      shared.setIndex(geometry.getIndex());
      return proxyMesh(shared, groups, node, materials, suffix);
    };
    if (n.proxy.bakedGroups) node.bakedProxy = variant(n.proxy.bakedGroups, '-baked');
    if (n.proxy.atlasGroups) node.atlasProxy = variant(n.proxy.atlasGroups, '-atlas');
  });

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
