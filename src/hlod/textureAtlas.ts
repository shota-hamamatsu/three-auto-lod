import {
  ClampToEdgeWrapping,
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  MeshStandardMaterial,
  MirroredRepeatWrapping,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
  Vector2,
} from 'three';
import type { Material, Texture, WebGLRenderer } from 'three';
import { ATLAS_TILE } from '../simplify/mergeCore.js';
import { linearToSrgbByte, readLinearTexture, resampleLinear } from './bakeMaterial.js';

/** Largest atlas side in texels (supported by every WebGL 2 device). */
export const MAX_ATLAS_SIZE = 4096;
/** Smallest tile side the atlas is shrunk to before giving up on more textures. */
const MIN_TILE_SIZE = 32;

/**
 * A texture atlas for HLOD proxies: color maps of the baked materials, downscaled to
 * square tiles of one size on a grid, so that proxies can draw all of them in one call.
 */
export interface TextureAtlas {
  texture: DataTexture;
  /** Tile side in texels (a power of two). */
  tileSize: number;
  /** Tiles per row. */
  columns: number;
  /** Tile index of each texture in the atlas. */
  tiles: Map<Texture, number>;
  /** Tile texels (RGBA, sRGB, `tileSize`² each), concatenated in tile order. */
  pixels: Uint8Array;
}

/**
 * Whether a color map can be placed in an atlas tile: sRGB, sampled with the first UV set
 * and without a texture transform (the tile is addressed with the plain UVs).
 */
export function isAtlasable(texture: Texture): boolean {
  if (texture.colorSpace !== SRGBColorSpace || texture.channel !== 0) return false;
  if (texture.offset.x !== 0 || texture.offset.y !== 0) return false;
  if (texture.repeat.x !== 1 || texture.repeat.y !== 1 || texture.rotation !== 0) return false;
  const image = texture.image as { width?: number; height?: number } | null;
  return Boolean(image?.width && image.height);
}

/**
 * Tile size for `count` textures: `preferred` (rounded down to a power of two), halved
 * until the grid fits into {@link MAX_ATLAS_SIZE}. Null when not even the smallest fits.
 */
export function atlasTileSize(count: number, preferred: number): number | null {
  let size = 2 ** Math.floor(Math.log2(Math.max(MIN_TILE_SIZE, preferred)));
  while (size >= MIN_TILE_SIZE) {
    const { width, height } = atlasLayout(count, size);
    if (width <= MAX_ATLAS_SIZE && height <= MAX_ATLAS_SIZE) return size;
    size /= 2;
  }
  return null;
}

/** Grid of `count` tiles of `tileSize`: power-of-two width and height. */
export function atlasLayout(
  count: number,
  tileSize: number,
): { columns: number; width: number; height: number } {
  const columns = 2 ** Math.ceil(Math.log2(Math.max(1, Math.ceil(Math.sqrt(count)))));
  const rows = 2 ** Math.ceil(Math.log2(Math.max(1, Math.ceil(count / columns))));
  return { columns, width: columns * tileSize, height: rows * tileSize };
}

/**
 * Reads a color map into a `size`² RGBA tile (sRGB bytes), with the first row at v = 0.
 * The image is decoded and downscaled in linear space (see `readLinearTexture`). `null`
 * when the image cannot be read (e.g. compressed, or a cross-origin image that taints the
 * canvas).
 */
export function readTile(texture: Texture, size: number): Uint8Array | null {
  const image = readLinearTexture(texture);
  if (!image) return null;
  const tile = resampleLinear(image, size, size);
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    // Image rows start at the top; with flipY the bottom row is at v = 0.
    const row = texture.flipY ? size - 1 - y : y;
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 3;
      const o = (row * size + x) * 4;
      out[o] = linearToSrgbByte(tile.rgb[i] as number);
      out[o + 1] = linearToSrgbByte(tile.rgb[i + 1] as number);
      out[o + 2] = linearToSrgbByte(tile.rgb[i + 2] as number);
      out[o + 3] = 255;
    }
  }
  return out;
}

/** Assembles the atlas texture from tiles (`tileSize`² RGBA texels each, in tile order). */
export function createAtlasTexture(
  pixels: Uint8Array,
  tileSize: number,
): {
  texture: DataTexture;
  columns: number;
} {
  const tileBytes = tileSize * tileSize * 4;
  const count = Math.floor(pixels.length / tileBytes);
  const { columns, width, height } = atlasLayout(count, tileSize);
  const data = new Uint8Array(width * height * 4);
  for (let t = 0; t < count; t++) {
    const x0 = (t % columns) * tileSize;
    const y0 = Math.floor(t / columns) * tileSize;
    for (let y = 0; y < tileSize; y++) {
      const from = t * tileBytes + y * tileSize * 4;
      data.set(pixels.subarray(from, from + tileSize * 4), ((y0 + y) * width + x0) * 4);
    }
  }
  const texture = new DataTexture(
    data,
    width,
    height,
    RGBAFormat,
    UnsignedByteType,
    undefined,
    undefined,
    undefined,
    LinearFilter,
    LinearMipmapLinearFilter,
    1,
    SRGBColorSpace,
  );
  texture.name = 'hlod-atlas';
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return { texture, columns };
}

/**
 * Per-vertex atlas tile of a material: `[column, row, wrap, 1]` for an atlas tile
 * (`wrap = wrapS + 3 * wrapT`, each 0 = repeat, 1 = clamp, 2 = mirror), `[0, 0, 0, 0]`
 * for "no texture" (the vertex color alone).
 */
export function tileCode(
  atlas: TextureAtlas,
  texture: Texture | null,
): [number, number, number, number] {
  const tile = texture ? atlas.tiles.get(texture) : undefined;
  if (tile === undefined || !texture) return [0, 0, 0, 0];
  const mode = (wrap: number): number =>
    wrap === ClampToEdgeWrapping ? 1 : wrap === MirroredRepeatWrapping ? 2 : 0;
  return [
    tile % atlas.columns,
    Math.floor(tile / atlas.columns),
    mode(texture.wrapS) + 3 * mode(texture.wrapT),
    1,
  ];
}

const VERTEX_DECLARATIONS = `
attribute vec4 ${ATLAS_TILE};
flat varying vec4 vHlodTile;
varying vec2 vHlodUv;
`;

const FRAGMENT_DECLARATIONS = `
uniform sampler2D hlodAtlas;
uniform float hlodTileSize;
uniform vec2 hlodAtlasSize;
flat varying vec4 vHlodTile;
varying vec2 vHlodUv;
float hlodWrap( float x, float mode ) {
  if ( mode < 0.5 ) return fract( x );
  if ( mode < 1.5 ) return clamp( x, 0.0, 1.0 );
  return 1.0 - abs( mod( x, 2.0 ) - 1.0 );
}
`;

/**
 * Samples the vertex's tile with the unwrapped UV derivatives (no seams at wrap edges),
 * the footprint limited to the tile (at most its 1-texel mip) and the coordinates kept half
 * a texel of the sampled mip level inside the tile (no bleeding from neighbours). The
 * vertex color holds the material color times the texture's average color, so the sample
 * is divided by the tile's average (its last mip level).
 */
const FRAGMENT_CODE = `
  if ( vHlodTile.w > 0.5 ) {
    float hlodWrapT = floor( ( vHlodTile.z + 0.5 ) / 3.0 );
    float hlodWrapS = vHlodTile.z - 3.0 * hlodWrapT;
    vec2 hlodLocal = vec2( hlodWrap( vHlodUv.x, hlodWrapS ), hlodWrap( vHlodUv.y, hlodWrapT ) );
    vec2 hlodDx = dFdx( vHlodUv ) * hlodTileSize;
    vec2 hlodDy = dFdy( vHlodUv ) * hlodTileSize;
    float hlodFootprint = max( length( hlodDx ), length( hlodDy ) );
    if ( hlodFootprint > hlodTileSize ) {
      hlodDx *= hlodTileSize / hlodFootprint;
      hlodDy *= hlodTileSize / hlodFootprint;
      hlodFootprint = hlodTileSize;
    }
    float hlodInset = 0.5 * max( hlodFootprint, 1.0 );
    vec2 hlodOrigin = vHlodTile.xy * hlodTileSize;
    vec2 hlodTexel = hlodOrigin + clamp( hlodLocal * hlodTileSize, vec2( hlodInset ), vec2( hlodTileSize - hlodInset ) );
    vec4 hlodSample = textureGrad( hlodAtlas, hlodTexel / hlodAtlasSize, hlodDx / hlodAtlasSize, hlodDy / hlodAtlasSize );
    vec3 hlodAverage = textureLod( hlodAtlas, ( hlodOrigin + 0.5 * hlodTileSize ) / hlodAtlasSize, log2( hlodTileSize ) ).rgb;
    diffuseColor.rgb *= hlodSample.rgb / max( hlodAverage, vec3( 0.004 ) );
  }
`;

interface CompileShader {
  uniforms: Record<string, { value: unknown }>;
  vertexShader: string;
  fragmentShader: string;
}

/** What an atlas material samples (also read by the WebGPU shader in `three-auto-lod/webgpu`). */
export interface AtlasShaderInputs {
  texture: DataTexture;
  /** Tile side in texels. */
  tileSize: number;
  /** Atlas size in texels. */
  size: Vector2;
}

/**
 * Gives an atlas material (or a fade clone of one) its shader on node-based renderers
 * (`WebGPURenderer` ignores `onBeforeCompile`). Set by `enableWebGPU()`.
 */
export type AtlasNodeApplier = (material: Material, inputs: AtlasShaderInputs) => void;

let atlasNodeApplier: AtlasNodeApplier | null = null;

/** Sets how atlas materials made from now on get their node shader (`null` = none). */
export function setAtlasNodeApplier(applier: AtlasNodeApplier | null): void {
  atlasNodeApplier = applier;
}

const atlasInputs = new WeakMap<Material, AtlasShaderInputs>();

/**
 * Material that atlas proxies are drawn with: the vertex-colored proxy material whose
 * textured vertices sample their atlas tile.
 */
export function createAtlasMaterial(
  atlas: Pick<TextureAtlas, 'texture' | 'tileSize'>,
  roughness: number,
  metalness: number,
): MeshStandardMaterial {
  const material = new MeshStandardMaterial({
    name: 'hlod-atlas',
    vertexColors: true,
    roughness,
    metalness,
  });
  const image = atlas.texture.image as { width: number; height: number };
  const inputs: AtlasShaderInputs = {
    texture: atlas.texture,
    tileSize: atlas.tileSize,
    size: new Vector2(image.width, image.height),
  };
  const uniforms = {
    hlodAtlas: { value: inputs.texture },
    hlodTileSize: { value: inputs.tileSize },
    hlodAtlasSize: { value: inputs.size },
  };
  material.onBeforeCompile = (shader: CompileShader, _renderer: WebGLRenderer) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = (VERTEX_DECLARATIONS + shader.vertexShader).replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
  vHlodTile = ${ATLAS_TILE};
  vHlodUv = uv;`,
    );
    shader.fragmentShader = (FRAGMENT_DECLARATIONS + shader.fragmentShader).replace(
      '#include <color_fragment>',
      `#include <color_fragment>
${FRAGMENT_CODE}`,
    );
  };
  // The texture is part of the key: node-based renderers share the built shader (with its
  // texture) between materials of the same key.
  material.customProgramCacheKey = () => `hlod-atlas|${inputs.texture.uuid}`;
  atlasInputs.set(material, inputs);
  atlasNodeApplier?.(material, inputs);
  // Dispose the atlas texture with the material (it is owned by the HLOD).
  material.addEventListener('dispose', () => {
    atlas.texture.dispose();
  });
  return material;
}

/** Whether a material is an atlas material made by {@link createAtlasMaterial}. */
export function isAtlasMaterial(material: Material): boolean {
  return atlasInputs.has(material);
}

/** What an atlas material made by {@link createAtlasMaterial} samples (undefined otherwise). */
export function atlasInputsOf(material: Material): AtlasShaderInputs | undefined {
  return atlasInputs.get(material);
}
