import { BufferAttribute, BufferGeometry, Matrix3 } from 'three';
import type { Color, InterleavedBufferAttribute, Material, Matrix4 } from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

type AnyAttribute = BufferAttribute | InterleavedBufferAttribute;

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
}

/**
 * Rank used to order merged groups: 0 = bakeable without a map, 1 = bakeable with a map
 * (baked as its average color), 2 = not bakeable (or no `bake`).
 */
export function materialRank(
  material: Material | undefined,
  bake: VertexColorBake | undefined,
): number {
  if (!material || !bake || bake.colorOf(material) === null) return 2;
  return (material as Material & { map?: unknown }).map ? 1 : 0;
}

/** Attributes carried over into merged geometries (when every input has them). */
const MERGED_ATTRIBUTES = ['normal', 'uv', 'color'] as const;

const welded = new WeakMap<BufferGeometry, BufferGeometry>();

/**
 * Merges several meshes into one indexed geometry in a common space.
 *
 * - Positions are transformed by each item's matrix, normals by its normal matrix.
 *   Triangle winding is flipped for mirroring transforms.
 * - `normal`, `uv` and `color` are kept only when every item has them.
 * - Triangles are sorted by material: the result has one group per material, whose
 *   `materialIndex` refers to `table` (so all merged geometries share one material array).
 * - Non-indexed inputs are welded first (cached per geometry) so they can be simplified.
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
  const bake = options.bake;
  const inputs = items.map((item) => ({ ...item, geometry: indexed(item.geometry) }));
  const names = MERGED_ATTRIBUTES.filter(
    (name) =>
      (bake !== undefined && name === 'color') ||
      inputs.every((i) => i.geometry.getAttribute(name) !== undefined),
  );
  const itemSizes = Object.fromEntries(
    names.map((name) => [name, name === 'uv' ? 2 : 3]),
  ) as Record<(typeof MERGED_ATTRIBUTES)[number], number>;

  // Vertex data, item after item.
  const vertexCounts = inputs.map((i) => i.geometry.getAttribute('position').count);
  const totalVertices = vertexCounts.reduce((a, b) => a + b, 0);
  const position = new Float32Array(totalVertices * 3);
  const extra = Object.fromEntries(
    names.map((name) => [name, new Float32Array(totalVertices * (itemSizes[name] ?? 3))]),
  ) as Record<string, Float32Array>;

  // Triangles per global material: [itemIndex, start, count] segments.
  const buckets = new Map<number, [number, number, number][]>();
  const normalMatrix = new Matrix3();
  let base = 0;
  inputs.forEach((input, itemIndex) => {
    const { geometry, matrix } = input;
    const count = vertexCounts[itemIndex] as number;
    writePositions(geometry.getAttribute('position'), matrix, position, base);
    if (extra.normal) {
      if (matrix) normalMatrix.getNormalMatrix(matrix);
      writeNormals(
        geometry.getAttribute('normal'),
        matrix ? normalMatrix : null,
        extra.normal,
        base,
      );
    }
    if (extra.uv) copyComponents(geometry.getAttribute('uv'), 2, extra.uv, base);
    const ranges = trianglesByMaterial(geometry, input.material);
    if (extra.color && bake) {
      writeBakedColors(geometry, ranges, bake, extra.color, base, input.colorsBaked === true);
    } else if (extra.color) {
      copyComponents(geometry.getAttribute('color'), 3, extra.color, base);
    }

    for (const { start, count: n, material } of ranges) {
      const baked =
        bake !== undefined && !options.keepMaterialGroups && bake.colorOf(material) !== null;
      const global = table.indexOf(baked && bake ? bake.material : material);
      let list = buckets.get(global);
      if (!list) buckets.set(global, (list = []));
      list.push([itemIndex, start, n]);
    }
    base += count;
  });

  // Indices, material after material.
  const itemBase = new Uint32Array(inputs.length);
  for (let i = 1; i < inputs.length; i++) {
    itemBase[i] = (itemBase[i - 1] as number) + (vertexCounts[i - 1] as number);
  }
  let indexCount = 0;
  for (const list of buckets.values()) for (const [, , n] of list) indexCount += n;
  const index = new Uint32Array(indexCount);
  const merged = new BufferGeometry();
  let offset = 0;
  // Group order (each rank contiguous, then by table index):
  // 0 = bakeable without map, 1 = bakeable with map (averaged texture), 2 = not bakeable.
  const rank = (materialIndex: number): number => materialRank(table.list[materialIndex], bake);
  const ordered = [...buckets].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0] - b[0]);
  for (const [materialIndex, list] of ordered) {
    const groupStart = offset;
    for (const [itemIndex, start, n] of list) {
      const source = inputs[itemIndex] as (typeof inputs)[number];
      const sourceIndex = source.geometry.getIndex() as BufferAttribute;
      const flip = source.matrix !== null && source.matrix.determinant() < 0;
      const vertexBase = itemBase[itemIndex] as number;
      for (let i = start; i < start + n; i += 3) {
        const a = sourceIndex.getX(i) + vertexBase;
        const b = sourceIndex.getX(i + 1) + vertexBase;
        const c = sourceIndex.getX(i + 2) + vertexBase;
        index[offset++] = a;
        index[offset++] = flip ? c : b;
        index[offset++] = flip ? b : c;
      }
    }
    merged.addGroup(groupStart, offset - groupStart, materialIndex);
  }

  merged.setAttribute('position', new BufferAttribute(position, 3));
  for (const name of names) {
    merged.setAttribute(name, new BufferAttribute(extra[name] as Float32Array, itemSizes[name]));
  }
  merged.setIndex(new BufferAttribute(index, 1));
  return merged;
}

function indexed(geometry: BufferGeometry): BufferGeometry {
  if (geometry.getIndex()) return geometry;
  let result = welded.get(geometry);
  if (!result) {
    result = mergeVertices(geometry);
    welded.set(geometry, result);
  }
  return result;
}

/** Triangle ranges of `geometry` with the material each is drawn with (like `Mesh`). */
function trianglesByMaterial(
  geometry: BufferGeometry,
  material: Material | Material[],
): { start: number; count: number; material: Material }[] {
  const index = geometry.getIndex() as BufferAttribute;
  const drawStart = Math.max(0, geometry.drawRange.start);
  const drawEnd = Math.min(index.count, drawStart + geometry.drawRange.count);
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

/**
 * Writes per-vertex colors for one item: baked material color (bakeable materials only) times the
 * vertex color (when the material uses `vertexColors`), white otherwise.
 */
function writeBakedColors(
  geometry: BufferGeometry,
  ranges: readonly { start: number; count: number; material: Material }[],
  bake: VertexColorBake,
  out: Float32Array,
  base: number,
  passThrough: boolean,
): void {
  const index = geometry.getIndex() as BufferAttribute;
  const source = geometry.getAttribute('color') as AnyAttribute | undefined;
  const count = geometry.getAttribute('position').count;
  const written = new Uint8Array(count);
  const write = (v: number, material: Material | null, color: Color | null): void => {
    const useVertexColor =
      source !== undefined &&
      (material === null || material.vertexColors || (passThrough && color !== null));
    let r = useVertexColor ? source.getX(v) : 1;
    let g = useVertexColor ? source.getY(v) : 1;
    let b = useVertexColor ? source.getZ(v) : 1;
    if (color && !passThrough) {
      r *= color.r;
      g *= color.g;
      b *= color.b;
    }
    const o = (base + v) * 3;
    out[o] = r;
    out[o + 1] = g;
    out[o + 2] = b;
    written[v] = 1;
  };
  for (const { start, count: n, material } of ranges) {
    const color = bake.colorOf(material);
    for (let i = start; i < start + n; i++) {
      const v = index.getX(i);
      if (!written[v]) write(v, material, color);
    }
  }
  for (let v = 0; v < count; v++) if (!written[v]) write(v, null, null);
}

function writePositions(
  attribute: AnyAttribute,
  matrix: Matrix4 | null,
  out: Float32Array,
  base: number,
): void {
  const e = matrix?.elements;
  for (let i = 0; i < attribute.count; i++) {
    const x = attribute.getX(i);
    const y = attribute.getY(i);
    const z = attribute.getZ(i);
    const o = (base + i) * 3;
    if (e) {
      const w = 1 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
      out[o] = (e[0] * x + e[4] * y + e[8] * z + e[12]) * w;
      out[o + 1] = (e[1] * x + e[5] * y + e[9] * z + e[13]) * w;
      out[o + 2] = (e[2] * x + e[6] * y + e[10] * z + e[14]) * w;
    } else {
      out[o] = x;
      out[o + 1] = y;
      out[o + 2] = z;
    }
  }
}

function writeNormals(
  attribute: AnyAttribute,
  normalMatrix: Matrix3 | null,
  out: Float32Array,
  base: number,
): void {
  const e = normalMatrix?.elements;
  for (let i = 0; i < attribute.count; i++) {
    let x = attribute.getX(i);
    let y = attribute.getY(i);
    let z = attribute.getZ(i);
    if (e) {
      const nx = e[0] * x + e[3] * y + e[6] * z;
      const ny = e[1] * x + e[4] * y + e[7] * z;
      const nz = e[2] * x + e[5] * y + e[8] * z;
      const length = Math.hypot(nx, ny, nz) || 1;
      x = nx / length;
      y = ny / length;
      z = nz / length;
    }
    const o = (base + i) * 3;
    out[o] = x;
    out[o + 1] = y;
    out[o + 2] = z;
  }
}

function copyComponents(
  attribute: AnyAttribute,
  components: number,
  out: Float32Array,
  base: number,
): void {
  for (let i = 0; i < attribute.count; i++) {
    const o = (base + i) * components;
    out[o] = attribute.getX(i);
    if (components > 1) out[o + 1] = attribute.itemSize > 1 ? attribute.getY(i) : 0;
    if (components > 2) out[o + 2] = attribute.itemSize > 2 ? attribute.getZ(i) : 1;
  }
}
