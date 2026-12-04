import { Color, FrontSide, SRGBColorSpace, Vector2, Vector3 } from 'three';
import type {
  BufferAttribute,
  BufferGeometry,
  InterleavedBufferAttribute,
  Material,
  Matrix4,
  MeshPhongMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  Texture,
} from 'three';

/** Images are analysed at most at this resolution (longest side). */
const MAX_SAMPLE_SIZE = 256;
/**
 * Images are read at most at this resolution (longest side) and then downscaled in linear
 * space: canvas downscaling averages sRGB values, which darkens contrasted textures.
 */
const MAX_READ_SIZE = 512;
/** At most this many triangles are sampled to estimate the UV scale of a geometry. */
const UV_SCALE_SAMPLES = 512;

type AnyAttribute = BufferAttribute | InterleavedBufferAttribute;

/** Result of analysing a texture image (see {@link analyzeTexture}). */
export interface TextureAnalysis {
  /** Average color in linear space. */
  average: Color;
  /**
   * Contrast per mip level: RMS over the texels of level `i` of the largest per-channel
   * difference to `average` (linear units). Level 0 is the analysed base image, the last
   * level is 1x1 (contrast 0). The contrast never increases with the level.
   */
  contrast: number[];
  /** Longest side of the analysed base image, in texels. */
  baseSize: number;
}

interface ImageDataLike {
  data: ArrayLike<number>;
  width: number;
  height: number;
}

const analyses = new WeakMap<Texture, TextureAnalysis | null>();

/**
 * Analyses a texture image (cached per texture): its average color and how much detail
 * remains at each mip level. sRGB textures are decoded per texel before any averaging.
 *
 * Supported: `DataTexture`-style images (`{ data, width, height }` with 8-bit or float
 * RGBA data) and anything `drawImage` accepts (image elements, ImageBitmap, canvases)
 * when a 2D canvas is available. Images are read at up to 1024 texels per side, decoded to
 * linear and box-filtered to at most 256 texels per side.
 * Compressed textures and cross-origin images that taint the canvas give `null`.
 * Alpha is ignored (baked materials are opaque).
 */
export function analyzeTexture(texture: Texture): TextureAnalysis | null {
  if (analyses.has(texture)) return analyses.get(texture) ?? null;
  let analysis: TextureAnalysis | null = null;
  try {
    const base = readLinearTexture(texture);
    analysis = base ? analyse(fitWithin(base, MAX_SAMPLE_SIZE)) : null;
  } catch {
    analysis = null; // e.g. SecurityError for tainted canvases
  }
  analyses.set(texture, analysis);
  return analysis;
}

/** Average color of a texture in linear space, or `null` when it cannot be read. */
export function averageTextureColor(texture: Texture): Color | null {
  return analyzeTexture(texture)?.average ?? null;
}

/**
 * Size of the texture detail that is lost when the texture is replaced by its average
 * color, as a fraction of the texture (UV units, 1 = the whole texture): the texel size of
 * the first mip level whose contrast is at most `tolerance` (linear color units). 0 when
 * the texture is (nearly) uniform, `null` when it cannot be read.
 *
 * Rationale: the original surface is rendered from the mip level whose texels are about
 * one pixel. Once texels of that level are this small on screen, the original looks like
 * the average color within `tolerance`.
 */
export function textureDetailSize(texture: Texture, tolerance: number): number | null {
  const analysis = analyzeTexture(texture);
  if (!analysis) return null;
  const level = analysis.contrast.findIndex((c) => c <= tolerance);
  if (level <= 0) return 0;
  return Math.min(1, 2 ** level / analysis.baseSize);
}

/**
 * Estimates world units per UV unit of `geometry` under `matrix` (for the given UV
 * attribute): sqrt(world area / UV area), summed over (up to 512 sampled) triangles.
 * `null` when the geometry has no such attribute or no UV area.
 */
export function uvWorldScale(
  geometry: BufferGeometry,
  matrix: Matrix4 | null,
  uvName = 'uv',
): number | null {
  const position = geometry.getAttribute('position') as AnyAttribute | undefined;
  const uv = geometry.getAttribute(uvName) as AnyAttribute | undefined;
  if (!position || !uv) return null;
  const index = geometry.getIndex();
  const triangles = Math.floor((index ? index.count : position.count) / 3);
  if (triangles === 0) return null;
  const step = Math.max(1, Math.floor(triangles / UV_SCALE_SAMPLES));
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  const ta = new Vector2();
  const tb = new Vector2();
  const tc = new Vector2();
  let worldArea = 0;
  let uvArea = 0;
  for (let t = 0; t < triangles; t += step) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    a.fromBufferAttribute(position, i0);
    b.fromBufferAttribute(position, i1);
    c.fromBufferAttribute(position, i2);
    if (matrix) {
      a.applyMatrix4(matrix);
      b.applyMatrix4(matrix);
      c.applyMatrix4(matrix);
    }
    worldArea += b.sub(a).cross(c.sub(a)).length() / 2;
    ta.set(uv.getX(i0), uv.getY(i0));
    tb.set(uv.getX(i1), uv.getY(i1)).sub(ta);
    tc.set(uv.getX(i2), uv.getY(i2)).sub(ta);
    uvArea += Math.abs(tb.cross(tc)) / 2;
  }
  return uvArea > 0 ? Math.sqrt(worldArea / uvArea) : null;
}

/**
 * The color a material can be represented by in a vertex-colored `MeshStandardMaterial`:
 * `material.color`, multiplied by the average color of `material.map` (when
 * `textures` is true). `null` when the material cannot be baked: not a lit material
 * (standard / physical, or Phong / Lambert as made by the OBJ and FBX loaders), transmissive
 * (glass), transparent, double/back-sided, alpha-tested, clipped, emissive, with an alpha map,
 * or with a map whose average color is unavailable (or `textures` is false).
 *
 * Other maps (normal, ao, bump, light) are ignored: their detail is lost in the proxy.
 * Roughness and metalness maps are averaged (see {@link bakedSurfaceOf}).
 */
export function bakedColorOf(material: Material, textures = true): Color | null {
  const m = material as Partial<MeshStandardMaterial>;
  if (!isLitMaterial(material) || !m.color) return null;
  const physical = material as Partial<MeshPhysicalMaterial>;
  // Glass would turn opaque.
  if ((physical.transmission ?? 0) > 0) return null;
  if (material.transparent || material.side !== FrontSide || material.alphaTest > 0) return null;
  if (material.clippingPlanes && material.clippingPlanes.length > 0) return null;
  if (m.alphaMap || m.emissiveMap) return null;
  if (m.emissive && m.emissive.getHex() !== 0) return null;
  if (!m.map) return m.color;
  if (!textures) return null;
  const average = averageTextureColor(m.map);
  return average ? m.color.clone().multiply(average) : null;
}

/**
 * Roughness and metalness a bakeable material contributes to the proxy material: its
 * factors times the average of its `roughnessMap` (green channel) / `metalnessMap` (blue
 * channel), as in the three.js shader. glTF materials usually keep the factors at 1 and
 * put the actual values into the map, so ignoring the maps would make proxies metallic
 * (and nearly black). A map that cannot be read counts as 1 for roughness and 0 for
 * metalness (most surfaces are dielectric).
 */
export function bakedSurfaceOf(material: Material): { roughness: number; metalness: number } {
  const phong = material as Partial<MeshPhongMaterial>;
  // Phong / Lambert: dielectric, roughness from the shininess (the Blinn-Phong exponent that
  // matches a GGX roughness r is about 2 / r^2 - 2).
  if (phong.isMeshPhongMaterial === true) {
    return { roughness: Math.sqrt(2 / (Math.max(0, phong.shininess ?? 30) + 2)), metalness: 0 };
  }
  if ((material as { isMeshLambertMaterial?: boolean }).isMeshLambertMaterial === true) {
    return { roughness: 1, metalness: 0 };
  }
  const m = material as Partial<MeshStandardMaterial>;
  let roughness = m.roughness ?? 1;
  let metalness = m.metalness ?? 0;
  if (m.roughnessMap) {
    const average = averageTextureColor(m.roughnessMap);
    roughness *= average ? average.g : 1;
  }
  if (m.metalnessMap) {
    const average = averageTextureColor(m.metalnessMap);
    metalness *= average ? average.b : 0;
  }
  return { roughness, metalness };
}

/** Lit materials whose color the baked (standard) proxy material can stand in for. */
function isLitMaterial(material: Material): boolean {
  const m = material as {
    isMeshStandardMaterial?: boolean;
    isMeshPhongMaterial?: boolean;
    isMeshLambertMaterial?: boolean;
  };
  return (
    m.isMeshStandardMaterial === true ||
    m.isMeshPhongMaterial === true ||
    m.isMeshLambertMaterial === true
  );
}

/** Whether {@link bakedColorOf} can represent the material (with texture averaging). */
export function canBakeMaterial(material: Material): boolean {
  return bakedColorOf(material) !== null;
}

/**
 * World-space size of the texture detail lost when `material` (drawn on `geometry` under
 * `matrix`) is baked as its average color; 0 when it has no map or the map is uniform
 * within `tolerance`. The contrast of the map is scaled by the material color, and the
 * map's `repeat` is taken into account. `null` when it cannot be estimated.
 */
export function textureDetailError(
  material: Material,
  geometry: BufferGeometry,
  matrix: Matrix4 | null,
  tolerance: number,
): number | null {
  const m = material as Partial<MeshStandardMaterial>;
  const map = m.map;
  if (!map) return 0;
  const tint = m.color ? Math.max(m.color.r, m.color.g, m.color.b) : 1;
  if (tint <= 0) return 0;
  const size = textureDetailSize(map, tolerance / tint);
  if (size === null) return null;
  if (size === 0) return 0;
  const uvName = map.channel > 0 ? `uv${map.channel}` : 'uv';
  const scale = uvWorldScale(geometry, matrix, uvName);
  if (scale === null) return null;
  const repeat = Math.max(Math.abs(map.repeat.x), Math.abs(map.repeat.y), 1e-6);
  return (size * scale) / repeat;
}

// ---------------------------------------------------------------------------
// Image reading and analysis
// ---------------------------------------------------------------------------

/** A linear-RGB image. */
export interface LinearImage {
  /** Linear RGB, 3 floats per texel, rows from the first image row. */
  rgb: Float32Array;
  width: number;
  height: number;
}

/**
 * Reads a texture's image as linear RGB (sRGB textures decoded per texel), at up to 1024
 * texels per side (larger images are downscaled once by the canvas, then by the caller in
 * linear space). `null` when the image cannot be read (see {@link analyzeTexture}).
 */
export function readLinearTexture(texture: Texture): LinearImage | null {
  try {
    const srgb = texture.colorSpace === SRGBColorSpace;
    // Canvas downscaling averages the stored values, which is only wrong for sRGB data.
    return readLinearImage(texture.image, srgb, srgb ? MAX_READ_SIZE : MAX_SAMPLE_SIZE);
  } catch {
    return null; // e.g. SecurityError for tainted canvases
  }
}

function readLinearImage(image: unknown, srgb: boolean, maxSize: number): LinearImage | null {
  if (!image) return null;
  if (isImageDataLike(image)) return decodePixels(image, srgb, 'auto');
  const source = image as CanvasImageSource & { width?: number; height?: number };
  if (!source.width || !source.height) return null; // not loaded / not drawable
  const context = getContext();
  if (!context) return null;
  const scale = Math.min(1, maxSize / Math.max(source.width, source.height));
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  context.clearRect(0, 0, MAX_READ_SIZE, MAX_READ_SIZE);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, width, height);
  return decodePixels(context.getImageData(0, 0, width, height), srgb, 'rgba8');
}

/** Box-filters `image` (in linear space) so that its longest side is at most `size`. */
export function fitWithin(image: LinearImage, size: number): LinearImage {
  const scale = Math.min(1, size / Math.max(image.width, image.height));
  if (scale === 1) return image;
  return resampleLinear(
    image,
    Math.max(1, Math.round(image.width * scale)),
    Math.max(1, Math.round(image.height * scale)),
  );
}

/**
 * Resamples a linear image to `width` x `height`: each target texel averages the source
 * texels it covers (box filter; nearest when enlarging).
 */
export function resampleLinear(image: LinearImage, width: number, height: number): LinearImage {
  const rgb = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor((y * image.height) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * image.height) / height));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor((x * image.width) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * image.width) / width));
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * image.width + sx) * 3;
          r += image.rgb[i] as number;
          g += image.rgb[i + 1] as number;
          b += image.rgb[i + 2] as number;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * width + x) * 3;
      rgb[o] = r / n;
      rgb[o + 1] = g / n;
      rgb[o + 2] = b / n;
    }
  }
  return { rgb, width, height };
}

/** Encodes a linear value (0..1) as an 8-bit sRGB value. */
export function linearToSrgbByte(value: number): number {
  const c = Math.min(1, Math.max(0, value));
  const s = c < 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(s * 255);
}

function isImageDataLike(image: unknown): image is ImageDataLike {
  const candidate = image as Partial<ImageDataLike>;
  return (
    typeof candidate.width === 'number' &&
    typeof candidate.height === 'number' &&
    candidate.data !== undefined &&
    candidate.data !== null &&
    typeof candidate.data.length === 'number'
  );
}

/** Decodes RGBA texels to linear RGB. 8-bit data is divided by 255; float data is used as is. */
function decodePixels(
  image: ImageDataLike,
  srgb: boolean,
  format: 'auto' | 'rgba8',
): LinearImage | null {
  const { data, width, height } = image;
  const pixels = width * height;
  if (pixels === 0 || data.length < pixels * 4) return null; // only RGBA is supported
  const integer =
    format === 'rgba8' || data instanceof Uint8Array || data instanceof Uint8ClampedArray;
  if (!integer && !(data instanceof Float32Array)) return null;
  const rgb = new Float32Array(pixels * 3);
  if (integer) {
    const table = srgb ? SRGB_TO_LINEAR : UNORM_TO_FLOAT;
    for (let p = 0; p < pixels; p++) {
      rgb[p * 3] = table[data[p * 4] as number] as number;
      rgb[p * 3 + 1] = table[data[p * 4 + 1] as number] as number;
      rgb[p * 3 + 2] = table[data[p * 4 + 2] as number] as number;
    }
    return { rgb, width, height };
  }
  for (let p = 0; p < pixels; p++) {
    for (let c = 0; c < 3; c++) {
      const value = data[p * 4 + c] as number;
      rgb[p * 3 + c] = srgb ? srgbToLinear(value) : value;
    }
  }
  return { rgb, width, height };
}

function analyse(base: LinearImage): TextureAnalysis {
  const pixels = base.width * base.height;
  let r = 0;
  let g = 0;
  let b = 0;
  for (let p = 0; p < pixels; p++) {
    r += base.rgb[p * 3] as number;
    g += base.rgb[p * 3 + 1] as number;
    b += base.rgb[p * 3 + 2] as number;
  }
  const average = new Color(r / pixels, g / pixels, b / pixels);

  const contrast: number[] = [];
  let level = base;
  for (;;) {
    contrast.push(levelContrast(level, average));
    if (level.width === 1 && level.height === 1) break;
    level = downsample(level);
  }
  // Box filtering can make the RMS fluctuate slightly; enforce the documented monotony.
  for (let i = contrast.length - 2; i >= 0; i--) {
    contrast[i] = Math.max(contrast[i] as number, contrast[i + 1] as number);
  }
  return { average, contrast, baseSize: Math.max(base.width, base.height) };
}

function levelContrast(image: LinearImage, average: Color): number {
  const pixels = image.width * image.height;
  let sum = 0;
  for (let p = 0; p < pixels; p++) {
    const d = Math.max(
      Math.abs((image.rgb[p * 3] as number) - average.r),
      Math.abs((image.rgb[p * 3 + 1] as number) - average.g),
      Math.abs((image.rgb[p * 3 + 2] as number) - average.b),
    );
    sum += d * d;
  }
  return Math.sqrt(sum / pixels);
}

/** Next mip level: 2x2 box filter (odd sizes clamp at the edge). */
function downsample(image: LinearImage): LinearImage {
  const { width: w, height: h, rgb: src } = image;
  const width = Math.max(1, Math.ceil(w / 2));
  const height = Math.max(1, Math.ceil(h / 2));
  const rgb = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const row0 = 2 * y * w;
    const row1 = Math.min(2 * y + 1, h - 1) * w;
    for (let x = 0; x < width; x++) {
      const x0 = 2 * x;
      const x1 = Math.min(2 * x + 1, w - 1);
      const a = (row0 + x0) * 3;
      const b = (row0 + x1) * 3;
      const c = (row1 + x0) * 3;
      const d = (row1 + x1) * 3;
      const o = (y * width + x) * 3;
      for (let k = 0; k < 3; k++) {
        rgb[o + k] =
          ((src[a + k] as number) +
            (src[b + k] as number) +
            (src[c + k] as number) +
            (src[d + k] as number)) /
          4;
      }
    }
  }
  return { rgb, width, height };
}

function srgbToLinear(c: number): number {
  return c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4);
}

const SRGB_TO_LINEAR = Float32Array.from({ length: 256 }, (_, i) => srgbToLinear(i / 255));
const UNORM_TO_FLOAT = Float32Array.from({ length: 256 }, (_, i) => i / 255);

let sharedContext: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined;

function getContext(): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
  if (sharedContext !== undefined) return sharedContext;
  sharedContext = null;
  if (typeof OffscreenCanvas !== 'undefined') {
    sharedContext = new OffscreenCanvas(MAX_READ_SIZE, MAX_READ_SIZE).getContext('2d', {
      willReadFrequently: true,
    });
  } else if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = MAX_READ_SIZE;
    canvas.height = MAX_READ_SIZE;
    sharedContext = canvas.getContext('2d', { willReadFrequently: true });
  }
  return sharedContext;
}
