// How far a simplified mesh is from the original when both are posed. Must not import three.js:
// this module runs inside the simplification worker.

/** Vertices of the original that are compared. */
const SAMPLES = 4096;
/** The error is the distance that this fraction of the samples stays below. */
const QUANTILE = 0.99;

/**
 * Deviation of the mesh `level` from the mesh `original` (index arrays into the same vertices)
 * in the worst of `poses` (displacements of the vertices) or unposed, in local units.
 *
 * Each sampled vertex of the original is matched with the point of the simplified surface that
 * stays closest to it in all poses, the unposed one included. (The closest point of the
 * unposed surface alone can belong to another part, e.g. the other lip of a closed mouth.)
 */
export function deformedError(
  original: Uint32Array,
  level: Uint32Array,
  positions: Float32Array,
  poses: readonly Float32Array[],
): number {
  if (level.length === 0) return 0;
  const grid = new TriangleGrid(level, positions);
  const distances: number[] = [];
  const seen = new Set<number>();
  const step = Math.max(1, Math.floor(original.length / SAMPLES));
  for (let i = 0; i < original.length; i += step) {
    const v = original[i] as number;
    if (seen.has(v)) continue;
    seen.add(v);
    distances.push(Math.sqrt(matchVertex(v, grid, positions, poses)));
  }
  distances.sort((a, b) => a - b);
  return distances[Math.min(distances.length - 1, Math.floor(distances.length * QUANTILE))] ?? 0;
}

/** Squared distance of vertex `v` to its match on the surface. */
function matchVertex(
  v: number,
  grid: TriangleGrid,
  positions: Float32Array,
  poses: readonly Float32Array[],
): number {
  const point = v * 3;
  const barycentric: Barycentric = [0, 0, 0];
  return grid.search(point, (triangle, best) => {
    const [a, b, c] = grid.corners(triangle);
    closestPoint(positions, point, a, b, c, barycentric);
    let worst = offsetSq(positions, null, point, a, b, c, barycentric);
    for (let p = 0; p < poses.length && worst < best; p++) {
      const d = offsetSq(positions, poses[p]!, point, a, b, c, barycentric);
      if (d > worst) worst = d;
    }
    return worst;
  });
}

type Barycentric = [number, number, number];

/** Squared distance between the vertex and the point of the triangle, both displaced. */
function offsetSq(
  positions: Float32Array,
  displacement: Float32Array | null,
  point: number,
  a: number,
  b: number,
  c: number,
  [u, v, w]: Barycentric,
): number {
  let sum = 0;
  for (let k = 0; k < 3; k++) {
    let d =
      positions[point + k]! -
      (u * positions[a + k]! + v * positions[b + k]! + w * positions[c + k]!);
    if (displacement) {
      d +=
        displacement[point + k]! -
        (u * displacement[a + k]! + v * displacement[b + k]! + w * displacement[c + k]!);
    }
    sum += d * d;
  }
  return sum;
}

/** Barycentric coordinates of the point of triangle `a b c` closest to the vertex. */
function closestPoint(
  p: Float32Array,
  point: number,
  a: number,
  b: number,
  c: number,
  out: Barycentric,
): void {
  let abab = 0;
  let acac = 0;
  let abac = 0;
  let abap = 0;
  let acap = 0;
  for (let k = 0; k < 3; k++) {
    const ab = p[b + k]! - p[a + k]!;
    const ac = p[c + k]! - p[a + k]!;
    const ap = p[point + k]! - p[a + k]!;
    abab += ab * ab;
    acac += ac * ac;
    abac += ab * ac;
    abap += ab * ap;
    acap += ac * ap;
  }
  const area = abab * acac - abac * abac;
  if (area > 0) {
    const v = (acac * abap - abac * acap) / area;
    const w = (abab * acap - abac * abap) / area;
    if (v >= 0 && w >= 0 && v + w <= 1) {
      out[0] = 1 - v - w;
      out[1] = v;
      out[2] = w;
      return;
    }
  }
  // Outside (or degenerate): the closest point is on an edge. `value` is the squared distance
  // to it, up to the constant |ap|².
  const onAb = clamp01(abap / abab);
  const onAc = clamp01(acap / acac);
  const onBc = clamp01((abab - abac - abap + acap) / (abab + acac - 2 * abac));
  const value = (v: number, w: number): number =>
    v * v * abab + w * w * acac + 2 * v * w * abac - 2 * (v * abap + w * acap);
  const ab = value(onAb, 0);
  const ac = value(0, onAc);
  const bc = value(1 - onBc, onBc);
  if (ab <= ac && ab <= bc) [out[0], out[1], out[2]] = [1 - onAb, onAb, 0];
  else if (ac <= bc) [out[0], out[1], out[2]] = [1 - onAc, 0, onAc];
  else [out[0], out[1], out[2]] = [0, 1 - onBc, onBc];
}

const clamp01 = (value: number): number => (value > 0 ? Math.min(value, 1) : 0);

/** The triangles of a mesh by the cells of a uniform grid that their bounding boxes touch. */
class TriangleGrid {
  private readonly min = [Infinity, Infinity, Infinity];
  private readonly size: [number, number, number] = [1, 1, 1];
  private readonly cell: number;
  /** Triangles of cell `i`: `items[starts[i]..starts[i + 1]]`. */
  private readonly starts: Uint32Array;
  private readonly items: Uint32Array;
  /** The search in which each triangle was last visited. */
  private readonly visited: Uint32Array;
  private searches = 0;

  constructor(
    private readonly index: Uint32Array,
    private readonly positions: Float32Array,
  ) {
    const max = [-Infinity, -Infinity, -Infinity];
    for (const v of index) {
      for (let k = 0; k < 3; k++) {
        this.min[k] = Math.min(this.min[k]!, positions[v * 3 + k]!);
        max[k] = Math.max(max[k]!, positions[v * 3 + k]!);
      }
    }
    const triangles = index.length / 3;
    const extents = max.map((m, k) => m - this.min[k]!);
    // Surfaces fill about the square of the resolution: a few triangles per occupied cell.
    const resolution = Math.min(64, Math.max(1, Math.ceil(Math.sqrt(triangles / 4))));
    this.cell = Math.max(...extents) / resolution || 1;
    extents.forEach((e, k) => {
      this.size[k] = Math.max(1, Math.min(resolution, Math.ceil(e / this.cell)));
    });
    const [nx, ny, nz] = this.size;
    this.starts = new Uint32Array(nx * ny * nz + 1);
    for (let t = 0; t < triangles; t++) this.eachCell(t, (i) => this.starts[i + 1]!++);
    for (let i = 1; i < this.starts.length; i++) this.starts[i]! += this.starts[i - 1]!;
    this.items = new Uint32Array(this.starts[this.starts.length - 1]!);
    const next = this.starts.slice();
    for (let t = 0; t < triangles; t++) this.eachCell(t, (i) => (this.items[next[i]!++] = t));
    this.visited = new Uint32Array(triangles);
  }

  /** Offsets of the corners of `triangle` in the position array. */
  corners(triangle: number): [number, number, number] {
    const i = triangle * 3;
    return [this.index[i]! * 3, this.index[i + 1]! * 3, this.index[i + 2]! * 3];
  }

  /**
   * The smallest `distanceSq(triangle, best so far)` for the vertex at offset `point`. It must
   * not be below the squared distance to the triangle, which bounds the search.
   */
  search(point: number, distanceSq: (triangle: number, best: number) => number): number {
    const search = ++this.searches;
    const [nx, ny, nz] = this.size;
    const at = [0, 1, 2].map((k) => (this.positions[point + k]! - this.min[k]!) / this.cell);
    const [cx, cy, cz] = at.map((x, k) =>
      Math.min(this.size[k]! - 1, Math.max(0, Math.floor(x))),
    ) as [number, number, number];
    // Vertices outside the grid are farther from the cells than their own cell's rings say,
    // never nearer.
    let best = Infinity;
    const rings = Math.max(nx, ny, nz);
    for (let ring = 0; ring < rings; ring++) {
      const near = Math.max(0, ring - 1) * this.cell;
      if (near * near > best) break;
      for (let z = Math.max(0, cz - ring); z <= Math.min(nz - 1, cz + ring); z++) {
        for (let y = Math.max(0, cy - ring); y <= Math.min(ny - 1, cy + ring); y++) {
          const shell = Math.abs(z - cz) === ring || Math.abs(y - cy) === ring;
          const stride = shell || ring === 0 ? 1 : ring * 2;
          for (let x = cx - ring; x <= cx + ring; x += stride) {
            if (x < 0 || x >= nx) continue;
            const cell = (z * ny + y) * nx + x;
            for (let i = this.starts[cell]!; i < this.starts[cell + 1]!; i++) {
              const triangle = this.items[i]!;
              if (this.visited[triangle] === search) continue;
              this.visited[triangle] = search;
              best = Math.min(best, distanceSq(triangle, best));
            }
          }
        }
      }
    }
    return best;
  }

  private eachCell(triangle: number, visit: (cell: number) => void): void {
    const corners = this.corners(triangle);
    const [x, y, z] = [0, 1, 2].map((k) => {
      const values = corners.map((c) => (this.positions[c + k]! - this.min[k]!) / this.cell);
      const last = this.size[k]! - 1;
      return [
        Math.min(last, Math.floor(Math.min(...values))),
        Math.min(last, Math.floor(Math.max(...values))),
      ];
    }) as [[number, number], [number, number], [number, number]];
    const [nx, ny] = this.size;
    for (let k = z[0]; k <= z[1]; k++) {
      for (let j = y[0]; j <= y[1]; j++) {
        for (let i = x[0]; i <= x[1]; i++) visit((k * ny + j) * nx + i);
      }
    }
  }
}
