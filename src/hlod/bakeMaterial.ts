import { Color, FrontSide, SRGBColorSpace, Vector2, Vector3 } from 'three';
import type {
  BufferAttribute,
  BufferGeometry,
  InterleavedBufferAttribute,
  Material,
  Matrix4,
  MeshStandardMaterial,
  Texture,
} from 'three';

/** Images are analysed at most at this resolution (longest side). */
const MAX_SAMPLE_SIZE = 256;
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
 * when a 2D canvas is available; those are downscaled to at most 256 texels per side first.
 * Compressed textures and cross-origin images that taint the canvas give `null`.
 * Alpha is ignored (baked materials are opaque).
 */
export function analyzeTexture(texture: Texture): TextureAnalysis | null {
  if (analyses.has(texture)) return analyses.get(texture) ?? null;
  let analysis: TextureAnalysis | null = null;
  try {
    const base = readLinearImage(texture.image, texture.colorSpace === SRGBColorSpace);
    analysis = base ? analyse(base) : null;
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
 * `textures` is true). `null` when the material cannot be baked: not a standard/physical
 * material, transparent, double/back-sided, alpha-tested, clipped, emissive, with an
 * alpha map, or with a map whose average color is unavailable (or `textures` is false).
 *
 * Other maps (normal, roughness, metalness, ao, bump, light) are ignored: their detail
 * is lost in the proxy.
 */
export function bakedColorOf(material: Material, textures = true): Color | null {
  const m = material as Partial<MeshStandardMaterial>;
  if (m.isMeshStandardMaterial !== true || !m.color) return null;
  if (material.transparent || material.side !== FrontSide || material.alphaTest > 0) return null;
  if (material.clippingPlanes && material.clippingPlanes.length > 0) return null;
  if (m.alphaMap || m.emissiveMap) return null;
  if (m.emissive && m.emissive.getHex() !== 0) return null;
  if (!m.map) return m.color;
  if (!textures) return null;
  const average = averageTextureColor(m.map);
  return average ? m.color.clone().multiply(average) : null;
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

interface LinearImage {
  /** Linear RGB, 3 floats per texel. */
  rgb: Float32Array;
  width: number;
  height: number;
}

function readLinearImage(image: unknown, srgb: boolean): LinearImage | null {
  if (!image) return null;
  if (isImageDataLike(image)) return decodePixels(image, srgb, 'auto');
  const source = image as CanvasImageSource & { width?: number; height?: number };
  if (!source.width || !source.height) return null; // not loaded / not drawable
  const context = getContext();
  if (!context) return null;
  const scale = Math.min(1, MAX_SAMPLE_SIZE / Math.max(source.width, source.height));
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  context.clearRect(0, 0, MAX_SAMPLE_SIZE, MAX_SAMPLE_SIZE);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, width, height);
  return decodePixels(context.getImageData(0, 0, width, height), srgb, 'rgba8');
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
  for (let p = 0; p < pixels; p++) {
    for (let c = 0; c < 3; c++) {
      let value = data[p * 4 + c] as number;
      if (integer) value /= 255;
      if (srgb) value = srgbToLinear(value);
      rgb[p * 3 + c] = value;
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
  const width = Math.max(1, Math.ceil(image.width / 2));
  const height = Math.max(1, Math.ceil(image.height / 2));
  const rgb = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const xs = [2 * x, Math.min(2 * x + 1, image.width - 1)];
      const ys = [2 * y, Math.min(2 * y + 1, image.height - 1)];
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (const sy of ys)
          for (const sx of xs) sum += image.rgb[(sy * image.width + sx) * 3 + c] as number;
        rgb[(y * width + x) * 3 + c] = sum / 4;
      }
    }
  }
  return { rgb, width, height };
}

function srgbToLinear(c: number): number {
  return c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4);
}

let sharedContext: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined;

function getContext(): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
  if (sharedContext !== undefined) return sharedContext;
  sharedContext = null;
  if (typeof OffscreenCanvas !== 'undefined') {
    sharedContext = new OffscreenCanvas(MAX_SAMPLE_SIZE, MAX_SAMPLE_SIZE).getContext('2d', {
      willReadFrequently: true,
    });
  } else if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = MAX_SAMPLE_SIZE;
    canvas.height = MAX_SAMPLE_SIZE;
    sharedContext = canvas.getContext('2d', { willReadFrequently: true });
  }
  return sharedContext;
}
