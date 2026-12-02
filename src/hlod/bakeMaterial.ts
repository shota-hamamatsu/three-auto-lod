import { Color, FrontSide, SRGBColorSpace } from 'three';
import type { Material, MeshStandardMaterial, Texture } from 'three';

/** Size of the canvas an image is downscaled to before averaging. */
const SAMPLE_SIZE = 32;

const textureColors = new WeakMap<Texture, Color | null>();

interface ImageDataLike {
  data: ArrayLike<number>;
  width: number;
  height: number;
}

/**
 * Average color of a texture in linear space (sRGB textures are decoded per pixel before
 * averaging), or `null` when it cannot be read. Results are cached per texture.
 *
 * Supported: `DataTexture`-style images (`{ data, width, height }` with 8-bit or float
 * RGBA data) and anything `drawImage` accepts (image elements, ImageBitmap, canvases)
 * when a 2D canvas is available. Compressed textures and cross-origin images that taint
 * the canvas give `null`. Alpha is ignored (the material is opaque).
 */
export function averageTextureColor(texture: Texture): Color | null {
  if (textureColors.has(texture)) return textureColors.get(texture) ?? null;
  let color: Color | null = null;
  try {
    color = averageImage(texture.image, texture.colorSpace === SRGBColorSpace);
  } catch {
    color = null; // e.g. SecurityError for tainted canvases
  }
  textureColors.set(texture, color);
  return color;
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

function averageImage(image: unknown, srgb: boolean): Color | null {
  if (!image) return null;
  if (isImageDataLike(image)) return averagePixels(image, srgb, 'auto');
  const source = image as CanvasImageSource & { width?: number; height?: number };
  if (!source.width || !source.height) return null; // not loaded / not drawable
  const context = createContext();
  if (!context) return null;
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  return averagePixels(context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE), srgb, 'rgba8');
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

/** Averages RGBA pixels. 8-bit data is divided by 255; float data is used as is. */
function averagePixels(
  image: ImageDataLike,
  srgb: boolean,
  format: 'auto' | 'rgba8',
): Color | null {
  const { data, width, height } = image;
  const pixels = width * height;
  if (pixels === 0 || data.length < pixels * 4) return null; // only RGBA is supported
  const integer =
    format === 'rgba8' || data instanceof Uint8Array || data instanceof Uint8ClampedArray;
  if (!integer && !(data instanceof Float32Array)) return null;
  let r = 0;
  let g = 0;
  let b = 0;
  for (let p = 0; p < pixels; p++) {
    const o = p * 4;
    let pr = data[o] as number;
    let pg = data[o + 1] as number;
    let pb = data[o + 2] as number;
    if (integer) {
      pr /= 255;
      pg /= 255;
      pb /= 255;
    }
    if (srgb) {
      pr = srgbToLinear(pr);
      pg = srgbToLinear(pg);
      pb = srgbToLinear(pb);
    }
    r += pr;
    g += pg;
    b += pb;
  }
  return new Color(r / pixels, g / pixels, b / pixels);
}

function srgbToLinear(c: number): number {
  return c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4);
}

let sharedContext: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined;

function createContext(): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
  if (sharedContext !== undefined) return sharedContext;
  sharedContext = null;
  if (typeof OffscreenCanvas !== 'undefined') {
    sharedContext = new OffscreenCanvas(SAMPLE_SIZE, SAMPLE_SIZE).getContext('2d', {
      willReadFrequently: true,
    });
  } else if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = SAMPLE_SIZE;
    canvas.height = SAMPLE_SIZE;
    sharedContext = canvas.getContext('2d', { willReadFrequently: true });
  }
  return sharedContext;
}
