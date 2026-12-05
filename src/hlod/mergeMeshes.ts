import { BufferAttribute, BufferGeometry } from 'three';
import type { Color, Material, Matrix4 } from 'three';
import { toBufferAttribute } from '../io/attributes.js';
import {
  ATLAS_TILE,
  mergeArrays,
  type MergeInput,
  type MergeRange,
} from '../simplify/mergeCore.js';
import type { RawGeometry } from '../simplify/prepareCore.js';
import { toRawGeometry } from '../simplify/simplifyGeometry.js';

/** Assigns a stable index to each distinct material (shared by all proxies of an HLOD). */
export class MaterialTable {
  readonly list: Material[] = [];
  private readonly indices = new Map<Material, number>();

  indexOf(material: Material): number {
    let index = this.indices.get(material);
    if (index === undefined) {
      index = this.list.length;
      this.list.push(material);
      this.indices.set(material, index);
    }
    return index;
  }
}

/** One input of {@link mergeMeshes}. */
export interface MergeItem {
  geometry: BufferGeometry;
  /** Transform into the merged space; `null` = identity. */
  matrix: Matrix4 | null;
  /** The mesh material(s); used with the geometry groups like `Mesh` does. */
  material: Material | Material[];
  /**
   * The `color` attribute already holds baked colors for bakeable materials (e.g. a proxy
   * produced by a previous merge with `bake`): copy it instead of baking again.
   */
  colorsBaked?: boolean;
}

/**
 * Folds the colors of simple materials into a `color` vertex attribute so that triangles
 * of different materials can share one material (and one draw call).
 */
export interface VertexColorBake {
  /** The shared material baked triangles are drawn with (should use `vertexColors`). */
  material: Material;
  /**
   * The color that represents a material (e.g. its color times the average color of its
   * map), or `null` when the material cannot be baked and keeps its own group.
   */
  colorOf(material: Material): Color | null;
  /**
   * The atlas tile of a material's map (see `tileCode`), or null when the material is not
   * in the atlas. Materials with a tile rank between untextured and other textured ones.
   */
  tileOf?(material: Material): [number, number, number, number] | null;
}

export interface MergeOptions {
  /** Bake material colors into vertex colors (see {@link VertexColorBake}). */
  bake?: VertexColorBake | undefined;
  /**
   * With `bake`: still write the baked colors, but keep one group per original material,
   * ordered by {@link materialRank} (untextured bakeable, textured bakeable, others), so that
   * each rank is one contiguous index range. The caller can then draw the same buffers
   * with different group layouts (e.g. textures intact, or everything bakeable in one call).
   */
  keepMaterialGroups?: boolean;
  /** With `bake.tileOf`: write the per-vertex `atlasTile` attribute. */
  atlas?: boolean;
}

/**
 * Rank used to order merged groups: 0 = bakeable without a map, 1 = bakeable with a map in
 * the atlas, 2 = other bakeable with a map (baked as its average color), 3 = not bakeable
 * (or no `bake`).
 */
export function materialRank(
  material: Material | undefined,
  bake: VertexColorBake | undefined,
): number {
  if (!material || !bake || bake.colorOf(material) === null) return 3;
  if (!(material as Material & { map?: unknown }).map) return 0;
  return bake.tileOf?.(material) ? 1 : 2;
}

/** Attributes a merge reads. */
const MERGE_ATTRIBUTES = ['position', 'normal', 'uv', 'uv1', 'color', ATLAS_TILE];

/** Plain-data form of a merge, as run by `mergeArrays` (in a worker or in place). */
export interface MergeJob {
  geometries: RawGeometry[];
  inputs: MergeInput[];
  /** Buffers that may be transferred to a worker (copies made for the job). */
  transfer: ArrayBuffer[];
  /** Triangles of the merged result. */
  triangles: number;
}

/**
 * Converts merge items into plain data: geometries (each listed once), ranges per material
 * with their table index, rank and baked color. Runs on the main thread; the vertex work
 * happens in `mergeArrays`.
 */
export function createMergeJob(
  items: readonly MergeItem[],
  table: MaterialTable,
  options: MergeOptions & { forTransfer?: boolean } = {},
): MergeJob {
  const bake = options.bake;
  const geometryIndex = new Map<BufferGeometry, number>();
  const geometries: RawGeometry[] = [];
  const transfer: ArrayBuffer[] = [];
  let triangles = 0;
  const inputs = items.map((item): MergeInput => {
    let g = geometryIndex.get(item.geometry);
    if (g === undefined) {
      const raw = toRawGeometry(item.geometry, {
        forTransfer: options.forTransfer ?? false,
        only: MERGE_ATTRIBUTES,
      });
      g = geometries.length;
      geometries.push(raw.raw);
      transfer.push(...raw.transfer);
      geometryIndex.set(item.geometry, g);
    }
    const ranges = trianglesByMaterial(item.geometry, item.material).map(
      ({ start, count, material }): MergeRange => {
        const color = bake?.colorOf(material) ?? null;
        const baked = bake !== undefined && !options.keepMaterialGroups && color !== null;
        const materialIndex = table.indexOf(baked && bake ? bake.material : material);
        triangles += count / 3;
        return {
          start,
          count,
          materialIndex,
          rank: materialRank(table.list[materialIndex], bake),
          color: color ? [color.r, color.g, color.b] : null,
          vertexColors: material.vertexColors,
          tile: bake?.tileOf?.(material) ?? null,
        };
      },
    );
    return {
      geometry: g,
      matrix: item.matrix ? [...item.matrix.elements] : null,
      ranges,
      colorsBaked: item.colorsBaked === true,
    };
  });
  return { geometries, inputs, transfer, triangles };
}

/**
 * Merges several meshes into one indexed geometry in a common space (on the calling thread;
 * `buildHlod` runs the same code in a worker).
 *
 * - Positions are transformed by each item's matrix, normals by its normal matrix.
 *   Triangle winding is flipped for mirroring transforms.
 * - `normal`, `uv` and `uv1` are kept when any item has them (items without UVs get zeros,
 *   what three.js reads for a missing attribute; items without normals get smooth normals
 *   from their triangles). `color` is kept when every item has it.
 * - Triangles are sorted by material: the result has one group per material, whose
 *   `materialIndex` refers to `table` (so all merged geometries share one material array).
 * - Non-indexed inputs are welded first (bit-identical vertices).
 * - With `options.bake`, triangles of bakeable materials go into the single group of
 *   `bake.material` and their color (times the vertex color when the material uses
 *   `vertexColors`) is written to the `color` attribute, which is then always present.
 *   Other materials keep their own group. A vertex shared by triangles of different
 *   materials gets the color of the first one. With `keepMaterialGroups`, the groups stay
 *   per material (ordered by {@link materialRank}) instead.
 */
export function mergeMeshes(
  items: readonly MergeItem[],
  table: MaterialTable,
  options: MergeOptions = {},
): BufferGeometry {
  const job = createMergeJob(items, table, options);
  const raw = mergeArrays(job.geometries, job.inputs, {
    bake: options.bake !== undefined,
    atlas: options.atlas ?? false,
  });
  const merged = new BufferGeometry();
  for (const [name, a] of Object.entries(raw.attributes)) {
    merged.setAttribute(name, toBufferAttribute(a));
  }
  merged.setIndex(new BufferAttribute(raw.index as Uint32Array, 1));
  for (const g of raw.groups) merged.addGroup(g.start, g.count, g.materialIndex);
  return merged;
}

/** Triangle ranges of `geometry` with the material each is drawn with (like `Mesh`). */
function trianglesByMaterial(
  geometry: BufferGeometry,
  material: Material | Material[],
): { start: number; count: number; material: Material }[] {
  const index = geometry.getIndex();
  const total = index ? index.count : geometry.getAttribute('position').count;
  const drawStart = Math.max(0, geometry.drawRange.start);
  const drawEnd = Math.min(total, drawStart + geometry.drawRange.count);
  const clip = (start: number, count: number): [number, number] => {
    const s = Math.max(start, drawStart);
    const e = Math.min(start + count, drawEnd);
    return [s, Math.floor(Math.max(0, e - s) / 3) * 3];
  };
  if (Array.isArray(material)) {
    const groups = geometry.groups.length > 0 ? geometry.groups : [];
    return groups
      .map((g) => {
        const [start, count] = clip(g.start, g.count);
        return { start, count, material: material[g.materialIndex ?? 0] };
      })
      .filter((r): r is { start: number; count: number; material: Material } =>
        Boolean(r.material && r.count > 0),
      );
  }
  const [start, count] = clip(drawStart, drawEnd - drawStart);
  return count > 0 ? [{ start, count, material }] : [];
}
