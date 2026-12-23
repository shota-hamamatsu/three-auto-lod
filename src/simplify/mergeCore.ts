// Merging of several meshes on plain typed arrays. Must not import three.js:
// this module runs inside the simplification worker (HLOD proxies are merged there).
import { decode, positionRemap, weld, type RawAttribute, type RawGeometry } from './prepareCore.js';

/** A triangle range of one merge input, drawn with one material. */
export interface MergeRange {
  /** First index (or vertex, for non-indexed geometry); a multiple of 3. */
  start: number;
  /** Index count; a multiple of 3. */
  count: number;
  /** Material index in the merged result (shared material table). */
  materialIndex: number;
  /** Groups are ordered by rank, then by material index. */
  rank: number;
  /** Color baked into the vertex colors, or null (vertices of the range stay white). */
  color: [number, number, number] | null;
  /** The material multiplies the vertex colors. */
  vertexColors: boolean;
  /** Atlas tile written to the `atlasTile` attribute with `atlas` (see `tileCode`). */
  tile?: [number, number, number, number] | null;
}

/** One mesh to merge. */
export interface MergeInput {
  /** Index into the geometry list passed to {@link mergeArrays}. */
  geometry: number;
  /** Column-major 4x4 transform into the merged space; null = identity. */
  matrix: number[] | null;
  ranges: MergeRange[];
  /**
   * The `color` attribute already holds baked colors (a proxy merged again): copy it for
   * ranges with a color instead of multiplying again.
   */
  colorsBaked: boolean;
}

export interface MergeArraysOptions {
  /** Write baked colors: the result always has a `color` attribute. */
  bake: boolean;
  /**
   * Write the `atlasTile` attribute (4 x Uint8 per vertex): the tile of the first range
   * using each vertex; inputs with `colorsBaked` keep theirs.
   */
  atlas?: boolean;
}

/** Name of the per-vertex atlas tile attribute. */
export const ATLAS_TILE = 'atlasTile';

/** Attributes carried over into merged geometries (see {@link mergeArrays}). */
const MERGED_ATTRIBUTES = ['normal', 'uv', 'uv1', 'color'] as const;

/**
 * Merges meshes into one indexed geometry with Float32 attributes: `position`, plus
 * `normal`, `uv` and `uv1` when any input has them, and `color` when every input has it
 * (always with `bake`).
 *
 * - An input without `uv` / `uv1` gets zeros, which is what three.js reads for a missing
 *   attribute (so its textured materials look the same). Dropping the attribute instead made
 *   every textured material of the merged result sample one texel.
 * - An input without `normal` gets smooth normals computed from its triangles (dropping
 *   them broke the lighting of every material of the merged result).
 *
 * - Positions are transformed by each input's matrix (see {@link transformPoint}), normals by
 *   its normal matrix; triangle winding is flipped for mirroring transforms.
 * - Triangles are sorted into one group per material, ordered by rank then material index.
 * - Non-indexed geometries are welded (bit-identical vertices), and so is the result.
 * - With `bake`, each vertex gets the color of the first range using it (times its vertex
 *   color when the material uses vertex colors), or white / its vertex color otherwise.
 */
export function mergeArrays(
  geometries: readonly RawGeometry[],
  inputs: readonly MergeInput[],
  options: MergeArraysOptions,
): RawGeometry {
  const sources = geometries.map(indexedSource);
  const used = inputs.map((input) => sources[input.geometry] as IndexedSource);
  const names = MERGED_ATTRIBUTES.filter((name) =>
    name === 'color'
      ? options.bake || used.every((s) => s.attributes[name])
      : used.some((s) => s.attributes[name]),
  );
  const sizes: Record<string, number> = { normal: 3, uv: 2, uv1: 2, color: 3 };

  const vertexCounts = used.map((s) => (s.attributes.position as RawAttribute).count);
  const totalVertices = vertexCounts.reduce((a, b) => a + b, 0);
  const position = new Float32Array(totalVertices * 3);
  const extra: Record<string, Float32Array> = {};
  for (const name of names) extra[name] = new Float32Array(totalVertices * (sizes[name] ?? 3));

  // Triangles per material: [inputIndex, start, count] segments.
  const buckets = new Map<number, { rank: number; segments: [number, number, number][] }>();
  const bases: number[] = [];
  let base = 0;
  inputs.forEach((input, i) => {
    const source = used[i] as IndexedSource;
    bases.push(base);
    const decoded = decodedOf(source);
    writePositions(decoded.position, input.matrix, position, base);
    if (extra.normal && decoded.normal) {
      writeNormals(decoded.normal, normalMatrix(input.matrix), extra.normal, base);
    } else if (extra.normal) {
      const mirrored = input.matrix !== null && determinant(input.matrix) < 0;
      writeFaceNormals(
        source.index,
        position,
        extra.normal,
        base,
        vertexCounts[i] as number,
        mirrored,
      );
    }
    // Inputs without them keep zeros.
    if (extra.uv && decoded.uv) extra.uv.set(decoded.uv, base * 2);
    if (extra.uv1 && decoded.uv1) extra.uv1.set(decoded.uv1, base * 2);
    if (extra.color && options.bake) {
      const count = vertexCounts[i] as number;
      writeBakedColors(source.index, input, decoded.color, extra.color, base, count);
    } else if (extra.color) {
      extra.color.set(decoded.color as Float32Array, base * 3);
    }
    for (const range of input.ranges) {
      let bucket = buckets.get(range.materialIndex);
      if (!bucket) buckets.set(range.materialIndex, (bucket = { rank: range.rank, segments: [] }));
      bucket.segments.push([i, range.start, range.count]);
    }
    base += vertexCounts[i] as number;
  });

  let indexCount = 0;
  for (const { segments } of buckets.values()) for (const [, , n] of segments) indexCount += n;
  const index = new Uint32Array(indexCount);
  const groups: RawGeometry['groups'] = [];
  const ordered = [...buckets].sort((a, b) => a[1].rank - b[1].rank || a[0] - b[0]);
  let offset = 0;
  for (const [materialIndex, { segments }] of ordered) {
    const groupStart = offset;
    for (const [i, start, n] of segments) {
      const source = (used[i] as IndexedSource).index;
      const matrix = (inputs[i] as MergeInput).matrix;
      const flip = matrix !== null && determinant(matrix) < 0;
      const vertexBase = bases[i] as number;
      for (let k = start; k < start + n; k += 3) {
        const a = (source[k] as number) + vertexBase;
        const b = (source[k + 1] as number) + vertexBase;
        const c = (source[k + 2] as number) + vertexBase;
        index[offset++] = a;
        index[offset++] = flip ? c : b;
        index[offset++] = flip ? b : c;
      }
    }
    groups.push({ start: groupStart, count: offset - groupStart, materialIndex });
  }

  const attributes: Record<string, RawAttribute> = { position: floatAttribute(position, 3) };
  for (const name of names) {
    attributes[name] = floatAttribute(extra[name] as Float32Array, sizes[name] ?? 3);
  }
  if (options.atlas) {
    const tiles = new Uint8Array(totalVertices * 4);
    inputs.forEach((input, i) => {
      const source = used[i] as IndexedSource;
      writeTiles(source, input, tiles, bases[i] as number, vertexCounts[i] as number);
    });
    attributes[ATLAS_TILE] = {
      array: tiles,
      itemSize: 4,
      normalized: false,
      stride: 4,
      offset: 0,
      count: totalVertices,
      float16: false,
    };
  }
  return { ...weldIndexed(attributes, index), groups, drawRange: { start: 0, count: Infinity } };
}

/**
 * Merges the vertices of an indexed geometry whose attributes are all identical. Indexed
 * inputs can hold such duplicates (e.g. the tip of a `ConeGeometry`, the cap centers of a
 * `CylinderGeometry`, or a UV seam once the UVs are dropped): welded, the proxy stores them
 * once and simplifies further.
 */
function weldIndexed(
  attributes: Record<string, RawAttribute>,
  index: Uint32Array,
): { attributes: Record<string, RawAttribute>; index: Uint32Array } {
  const welded = weldedSource(attributes);
  for (let i = 0; i < index.length; i++) index[i] = welded.index[index[i] as number] as number;
  return { attributes: welded.attributes, index };
}

/**
 * Transforms the point `(x, y, z)` by a column-major 4x4 matrix into `out` (at `o`).
 * Merging and border matching must produce bit-identical results, so both use this.
 */
export function transformPoint(
  e: readonly number[],
  x: number,
  y: number,
  z: number,
  out: Float32Array,
  o: number,
): void {
  const w =
    1 / ((e[3] as number) * x + (e[7] as number) * y + (e[11] as number) * z + (e[15] as number));
  out[o] =
    ((e[0] as number) * x + (e[4] as number) * y + (e[8] as number) * z + (e[12] as number)) * w;
  out[o + 1] =
    ((e[1] as number) * x + (e[5] as number) * y + (e[9] as number) * z + (e[13] as number)) * w;
  out[o + 2] =
    ((e[2] as number) * x + (e[6] as number) * y + (e[10] as number) * z + (e[14] as number)) * w;
}

/**
 * Positions of the vertices on the open border of a mesh: on an edge used by one triangle
 * only, after merging vertices with equal positions (as the simplifier does). Each border
 * position is listed once, as 3 floats.
 */
export function borderPositions(geometry: RawGeometry): Float32Array {
  const source = indexedSource(geometry);
  const positions = decode(source.attributes.position as RawAttribute, 3);
  const remap = positionRemap(positions);
  const index = source.index;
  const drawStart = Math.max(0, geometry.drawRange.start);
  const drawEnd = Math.min(index.length, drawStart + geometry.drawRange.count);

  // Count undirected edges (by position) in an open-addressing table.
  const edgeCount = Math.max(0, drawEnd - drawStart);
  let size = 1;
  while (size < edgeCount * 2) size <<= 1;
  const mask = size - 1;
  const keysA = new Int32Array(size).fill(-1);
  const keysB = new Int32Array(size);
  const counts = new Uint8Array(size);
  const addEdge = (p: number, q: number): void => {
    const a = Math.min(p, q);
    const b = Math.max(p, q);
    let slot = (Math.imul(a, 73856093) ^ Math.imul(b, 19349663)) & mask;
    for (;;) {
      if (keysA[slot] === -1) {
        keysA[slot] = a;
        keysB[slot] = b;
        counts[slot] = 1;
        return;
      }
      if (keysA[slot] === a && keysB[slot] === b) {
        if ((counts[slot] as number) < 255) counts[slot] = (counts[slot] as number) + 1;
        return;
      }
      slot = (slot + 1) & mask;
    }
  };
  for (let i = drawStart; i + 2 < drawEnd; i += 3) {
    const a = remap[index[i] as number] as number;
    const b = remap[index[i + 1] as number] as number;
    const c = remap[index[i + 2] as number] as number;
    if (a === b || b === c || c === a) continue;
    addEdge(a, b);
    addEdge(b, c);
    addEdge(c, a);
  }
  const border = new Uint8Array(positions.length / 3);
  let n = 0;
  for (let slot = 0; slot < size; slot++) {
    if (counts[slot] !== 1) continue;
    for (const v of [keysA[slot] as number, keysB[slot] as number]) {
      if (!border[v]) {
        border[v] = 1;
        n++;
      }
    }
  }
  const out = new Float32Array(n * 3);
  let o = 0;
  for (let v = 0; v < border.length; v++) {
    if (!border[v]) continue;
    out[o++] = positions[v * 3] as number;
    out[o++] = positions[v * 3 + 1] as number;
    out[o++] = positions[v * 3 + 2] as number;
  }
  return out;
}

interface IndexedSource {
  attributes: Record<string, RawAttribute>;
  index: Uint8Array | Uint16Array | Uint32Array;
}

interface Decoded {
  position: Float32Array;
  normal: Float32Array | undefined;
  uv: Float32Array | undefined;
  uv1: Float32Array | undefined;
  color: Float32Array | undefined;
}

const decodedCache = new WeakMap<IndexedSource, Decoded>();

function decodedOf(source: IndexedSource): Decoded {
  let decoded = decodedCache.get(source);
  if (!decoded) {
    const a = source.attributes;
    decoded = {
      position: decode(a.position as RawAttribute, 3),
      normal: a.normal ? decode(a.normal, 3) : undefined,
      uv: a.uv ? decode(a.uv, 2) : undefined,
      uv1: a.uv1 ? decode(a.uv1, 2) : undefined,
      color: a.color ? decodeColor(a.color) : undefined,
    };
    decodedCache.set(source, decoded);
  }
  return decoded;
}

/** Decodes colors as RGB; a missing blue channel reads as 1 (like three.js `getZ`). */
function decodeColor(attribute: RawAttribute): Float32Array {
  const out = decode(attribute, 3);
  if (attribute.itemSize < 3) for (let i = 2; i < out.length; i += 3) out[i] = 1;
  return out;
}

function indexedSource(geometry: RawGeometry): IndexedSource {
  if (geometry.index) return { attributes: geometry.attributes, index: geometry.index };
  return weldedSource(geometry.attributes);
}

/** The distinct vertices of `source`, and the remap from its vertices to them. */
function weldedSource(source: Record<string, RawAttribute>): {
  attributes: Record<string, RawAttribute>;
  index: Uint32Array;
} {
  const welded = weld(source);
  const attributes: Record<string, RawAttribute> = {};
  for (const [name, a] of Object.entries(welded.attributes)) {
    attributes[name] = {
      array: a.array,
      itemSize: a.itemSize,
      normalized: a.normalized,
      stride: a.itemSize,
      offset: 0,
      count: a.array.length / a.itemSize,
      float16: a.float16,
    };
  }
  return { attributes, index: welded.remap };
}

function floatAttribute(array: Float32Array, itemSize: number): RawAttribute {
  return {
    array,
    itemSize,
    normalized: false,
    stride: itemSize,
    offset: 0,
    count: array.length / itemSize,
    float16: false,
  };
}

function writePositions(
  source: Float32Array,
  matrix: readonly number[] | null,
  out: Float32Array,
  base: number,
): void {
  if (!matrix) {
    out.set(source, base * 3);
    return;
  }
  for (let i = 0; i < source.length; i += 3) {
    transformPoint(
      matrix,
      source[i] as number,
      source[i + 1] as number,
      source[i + 2] as number,
      out,
      base * 3 + i,
    );
  }
}

/** Inverse transpose of the upper 3x3 of `m` (column-major), or null for identity. */
function normalMatrix(m: readonly number[] | null): number[] | null {
  if (!m) return null;
  const [a, b, c, , d, e, f, , g, h, i] = m as number[] as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // Columns of the 3x3: (a b c), (d e f), (g h i).
  const det = a * (e * i - f * h) - d * (b * i - c * h) + g * (b * f - c * e);
  if (det === 0) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const s = 1 / det;
  // Inverse transpose = cofactor matrix / det (column-major).
  return [
    (e * i - f * h) * s,
    (f * g - d * i) * s,
    (d * h - e * g) * s,
    (c * h - b * i) * s,
    (a * i - c * g) * s,
    (b * g - a * h) * s,
    (b * f - c * e) * s,
    (c * d - a * f) * s,
    (a * e - b * d) * s,
  ];
}

function writeNormals(
  source: Float32Array,
  m: readonly number[] | null,
  out: Float32Array,
  base: number,
): void {
  if (!m) {
    out.set(source, base * 3);
    return;
  }
  for (let i = 0; i < source.length; i += 3) {
    const x = source[i] as number;
    const y = source[i + 1] as number;
    const z = source[i + 2] as number;
    const nx = (m[0] as number) * x + (m[3] as number) * y + (m[6] as number) * z;
    const ny = (m[1] as number) * x + (m[4] as number) * y + (m[7] as number) * z;
    const nz = (m[2] as number) * x + (m[5] as number) * y + (m[8] as number) * z;
    const length = Math.hypot(nx, ny, nz) || 1;
    const o = base * 3 + i;
    out[o] = nx / length;
    out[o + 1] = ny / length;
    out[o + 2] = nz / length;
  }
}

/**
 * Smooth normals of an input without normals: the sum of the (area-weighted) normals of the
 * triangles using each vertex, from the positions already written in merged space.
 */
function writeFaceNormals(
  index: ArrayLike<number>,
  position: Float32Array,
  out: Float32Array,
  base: number,
  count: number,
  mirrored: boolean,
): void {
  // Mirroring transforms flip the winding (the merged index is flipped back).
  const sign = mirrored ? -1 : 1;
  for (let k = 0; k + 2 < index.length; k += 3) {
    const a = ((index[k] as number) + base) * 3;
    const b = ((index[k + 1] as number) + base) * 3;
    const c = ((index[k + 2] as number) + base) * 3;
    const ux = (position[b] as number) - (position[a] as number);
    const uy = (position[b + 1] as number) - (position[a + 1] as number);
    const uz = (position[b + 2] as number) - (position[a + 2] as number);
    const vx = (position[c] as number) - (position[a] as number);
    const vy = (position[c + 1] as number) - (position[a + 1] as number);
    const vz = (position[c + 2] as number) - (position[a + 2] as number);
    const nx = (uy * vz - uz * vy) * sign;
    const ny = (uz * vx - ux * vz) * sign;
    const nz = (ux * vy - uy * vx) * sign;
    for (const v of [a, b, c]) {
      out[v] = (out[v] as number) + nx;
      out[v + 1] = (out[v + 1] as number) + ny;
      out[v + 2] = (out[v + 2] as number) + nz;
    }
  }
  for (let v = base * 3; v < (base + count) * 3; v += 3) {
    const length = Math.hypot(out[v] as number, out[v + 1] as number, out[v + 2] as number) || 1;
    out[v] = (out[v] as number) / length;
    out[v + 1] = (out[v + 1] as number) / length;
    out[v + 2] = (out[v + 2] as number) / length;
  }
}

function determinant(m: readonly number[]): number {
  const [a, b, c, , d, e, f, , g, h, i] = m as number[] as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return a * (e * i - f * h) - d * (b * i - c * h) + g * (b * f - c * e);
}

/** Writes the atlas tile of each vertex of one input (the first range using it wins). */
function writeTiles(
  source: IndexedSource,
  input: MergeInput,
  out: Uint8Array,
  base: number,
  count: number,
): void {
  const existing = source.attributes[ATLAS_TILE];
  if (input.colorsBaked) {
    if (existing) out.set(decode(existing, 4).map(Math.round), base * 4);
    return;
  }
  const written = new Uint8Array(count);
  for (const range of input.ranges) {
    const tile = range.tile;
    for (let k = range.start; k < range.start + range.count; k++) {
      const v = source.index[k] as number;
      if (written[v]) continue;
      written[v] = 1;
      if (tile) out.set(tile, (base + v) * 4);
    }
  }
}

/**
 * Writes the colors of one input: the baked color of the first range using each vertex
 * (times the vertex color when the material uses vertex colors), otherwise the vertex
 * color or white. With `colorsBaked`, vertex colors of baked ranges are copied as they are.
 */
function writeBakedColors(
  index: Uint8Array | Uint16Array | Uint32Array,
  input: MergeInput,
  source: Float32Array | undefined,
  out: Float32Array,
  base: number,
  count: number,
): void {
  const written = new Uint8Array(count);
  const passThrough = input.colorsBaked;
  const write = (v: number, useVertexColor: boolean, color: MergeRange['color']): void => {
    const o = (base + v) * 3;
    let r = 1;
    let g = 1;
    let b = 1;
    if (useVertexColor && source) {
      r = source[v * 3] as number;
      g = source[v * 3 + 1] as number;
      b = source[v * 3 + 2] as number;
    }
    if (color && !passThrough) {
      r *= color[0];
      g *= color[1];
      b *= color[2];
    }
    out[o] = r;
    out[o + 1] = g;
    out[o + 2] = b;
    written[v] = 1;
  };
  for (const range of input.ranges) {
    const useVertexColor = range.vertexColors || (passThrough && range.color !== null);
    for (let i = range.start; i < range.start + range.count; i++) {
      const v = index[i] as number;
      if (!written[v]) write(v, useVertexColor, range.color);
    }
  }
  for (let v = 0; v < count; v++) if (!written[v]) write(v, true, null);
}
