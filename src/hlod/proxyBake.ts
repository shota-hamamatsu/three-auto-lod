// What a build folds into proxy vertex colors (baked materials, the texture atlas), the
// texture detail that this loses, and the draw layouts of the resulting proxy variants.
import { MeshStandardMaterial } from 'three';
import type { BufferGeometry, Color, Material, Mesh, Texture } from 'three';
import { ATLAS_TILE } from '../simplify/mergeCore.js';
import { countGeometryTriangles } from '../utils/countTriangles.js';
import type { Group } from '../utils/shareGeometry.js';
import {
  bakedColorOf,
  bakedSurfaceOf,
  textureDetailError,
  textureDetailSize,
  uvWorldScale,
} from './bakeMaterial.js';
import type { ProxyLayouts } from './hlodAssembly.js';
import { materialRank, type MaterialTable, type VertexColorBake } from './mergeMeshes.js';
import {
  atlasTileSize as fitTileSize,
  createAtlasMaterial,
  createAtlasTexture,
  isAtlasable,
  readTile,
  tileCode,
  type TextureAtlas,
} from './textureAtlas.js';

/**
 * Creates the shared vertex-colored material that baked proxies are drawn with. Roughness and
 * metalness are the triangle-weighted averages of the bakeable materials (see
 * `bakedSurfaceOf`).
 */
export function createBakedMaterial(roughness: number, metalness: number): MeshStandardMaterial {
  return new MeshStandardMaterial({ name: 'hlod-baked', vertexColors: true, roughness, metalness });
}

export interface Bake {
  /** How merges fold the materials into vertex colors (drawn with the baked material). */
  vertexColors: VertexColorBake & { material: MeshStandardMaterial };
  /** Textured materials among {@link materials}. */
  textured: number;
  /** Baked materials, in first-use order. */
  materials: Material[];
}

/**
 * Collects the bakeable materials and their triangle-weighted surface. Color maps are analysed
 * here (a few ms per large texture, results cached per texture), in slices.
 */
export async function createBake(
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
  return { vertexColors: { material, colorOf }, textured, materials: [...seen] };
}

/**
 * Largest texture detail (world units) lost by baking the textured materials of these
 * meshes as average colors. Materials that are not baked contribute nothing.
 */
export function leafTextureError(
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

/** The texture atlas of a build and the material that draws proxies from it. */
export interface Atlas {
  atlas: TextureAtlas;
  material: Material;
  /** The atlas tile of a baked material's map (see {@link VertexColorBake.tileOf}). */
  tileOf: (material: Material) => [number, number, number, number] | null;
}

/**
 * The draw layouts of a proxy whose groups are per material, ordered by `materialRank`
 * (see `createMergeJob`):
 *
 * - `textured`: untextured bakeable materials in one vertex-colored group, textured and
 *   non-bakeable materials in their own groups (textures intact).
 * - `atlas`: also the textured materials of the atlas in that group, drawn with the atlas
 *   material. `null` without an atlas material, UVs or atlas tiles, or when no material of
 *   the proxy is in the atlas.
 * - `baked`: all bakeable materials, including textured ones baked as their average color,
 *   in one group. `null` when there is no textured bakeable material (it would equal
 *   `textured`).
 */
export function bakeLayouts(
  geometry: BufferGeometry,
  bake: VertexColorBake,
  table: MaterialTable,
  atlasMaterial: Material | null,
): ProxyLayouts {
  const perMaterial = geometry.groups;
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
  const hasAtlasData =
    atlasMaterial !== null &&
    geometry.getAttribute('uv') !== undefined &&
    geometry.getAttribute(ATLAS_TILE) !== undefined;
  const atlas = hasAtlasData ? collapse(1, atlasMaterial) : textured;
  const baked = collapse(2, bake.material);
  return {
    textured,
    atlas: atlas.length < textured.length ? atlas : null,
    baked: baked.length < textured.length ? baked : null,
  };
}

/**
 * Builds the texture atlas of the baked textured materials whose maps can be atlased,
 * reading the images in slices (yielding between them), and the material that draws it.
 * `null` when no map could be read.
 */
export async function buildAtlas(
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
  const baked = bake.vertexColors.material;
  const material = createAtlasMaterial(atlas, baked.roughness, baked.metalness);
  const tileOf = (m: Material): [number, number, number, number] | null => {
    const map = (m as Partial<MeshStandardMaterial>).map;
    if (!map || !tileOfTexture.has(map) || bake.vertexColors.colorOf(m) === null) return null;
    return tileCode(atlas, map);
  };
  return { atlas, material, tileOf };
}

/**
 * Largest texture detail (world units) lost by drawing the atlased materials of these
 * meshes from the atlas' downscaled tiles: the tile texel size, or the detail lost by
 * averaging if that is smaller (nearly uniform maps). 0 for maps no larger than a tile.
 */
export function leafAtlasError(meshes: readonly Mesh[], atlas: Atlas, tolerance: number): number {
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
