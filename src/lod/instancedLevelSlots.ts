// Which slot of which level mesh draws each instance of an InstancedLod, updated in place so that
// a frame where a few instances switch levels writes and uploads only their slots; each level's
// buffers are sized to the instances it holds.
import type { InstancedBufferAttribute, InstancedMesh } from 'three';
import { INSTANCED_FADE_ATTRIBUTE } from '../render/crossFade.js';

/** Role of an instance in a level: the selected level, or the level fading out. */
export const SELECTED = 0;
export const FADING_OUT = 1;

/** Slots closer than this are uploaded as one range (fewer buffer uploads). */
const RANGE_GAP = 64;
/** Above this many ranges, a level's buffers are uploaded whole. */
const MAX_RANGES = 256;
/** Smallest buffer size (instances) of a level mesh, below which it is not shrunk. */
export const MIN_LEVEL_CAPACITY = 64;

/**
 * Creates the mesh that replaces level `level`'s mesh, with buffers for `capacity` instances
 * (their content is copied by {@link LevelSlots}).
 */
export type ResizeLevel = (level: number, capacity: number) => InstancedMesh;

/**
 * The instance slots of the level meshes of an `InstancedLod`. Each instance has up to two
 * entries (its selected level and the level fading out); removing one moves the level's last
 * slot into its place.
 *
 * A level's buffers grow (doubling) when it gets more instances than they hold, and shrink when
 * it holds less than a quarter of them: the level mesh is then replaced (`resize`), since
 * renderers do not follow a buffer that changes size.
 */
export class LevelSlots {
  readonly capacity: number;
  private readonly meshes: InstancedMesh[];
  private readonly fades: Float32Array[];
  /** Per level: instances its buffers hold. */
  private readonly sizes: number[];
  private readonly counts: number[];
  /** Per level and slot: `instance * 2 + role`. */
  private readonly owners: Int32Array[];
  /** Per `instance * 2 + role`: level, or -1. */
  private readonly levelOf: Int8Array;
  /** Per `instance * 2 + role`: slot in its level. */
  private readonly slotOf: Int32Array;
  /** Slots written since the last {@link flush}, per level (`null`: upload all). */
  private readonly written: (number[] | null)[];
  /** Per level: what the renderer has yet to upload since the mesh was last drawn. */
  private readonly pending: ('none' | 'ranges' | 'all')[];

  constructor(
    private readonly source: InstancedMesh,
    meshes: readonly InstancedMesh[],
    private readonly resize: ResizeLevel,
  ) {
    const capacity = source.instanceMatrix.count;
    this.capacity = capacity;
    this.meshes = [...meshes];
    this.fades = meshes.map(fadeArray);
    this.sizes = meshes.map((m) => m.instanceMatrix.count);
    this.counts = meshes.map(() => 0);
    this.owners = this.sizes.map((size) => new Int32Array(size));
    this.levelOf = new Int8Array(capacity * 2).fill(-1);
    this.slotOf = new Int32Array(capacity * 2);
    this.written = meshes.map(() => null);
    this.pending = meshes.map(() => 'none');
    meshes.forEach((mesh, l) => this.watchDraw(mesh, l));
  }

  /** Whether the slots were made for these level meshes and capacity. */
  matches(meshes: readonly InstancedMesh[], capacity: number): boolean {
    return (
      capacity === this.capacity &&
      meshes.length === this.meshes.length &&
      meshes.every((m, l) => m === this.meshes[l])
    );
  }

  /**
   * Empties every level, sizing its buffers for `needed[level]` instances (kept if they hold
   * that many and not four times more); the next {@link flush} uploads the buffers whole.
   */
  clear(needed: readonly number[]): void {
    this.counts.fill(0);
    this.levelOf.fill(-1);
    this.meshes.forEach((_, l) => {
      const need = needed[l] ?? 0;
      const size = this.sizes[l] as number;
      if (size < need || this.tooLarge(size, need)) {
        this.resizeLevel(l, Math.min(this.capacity, levelSize(need + (need >> 1))));
      }
    });
    this.written.fill(null);
  }

  /**
   * Shows instance `i` in `level` (or moves it there) with the given opacity: the selected level
   * (`role` {@link SELECTED}) or the level fading out ({@link FADING_OUT}).
   */
  set(i: number, role: number, level: number, opacity: number): void {
    const key = i * 2 + role;
    const current = this.levelOf[key] as number;
    if (current === level) {
      const slot = this.slotOf[key] as number;
      const fade = this.fades[level] as Float32Array;
      if (fade[slot * 2] !== opacity) {
        fade[slot * 2] = opacity;
        this.written[level]?.push(slot);
      }
      return;
    }
    if (current >= 0) this.remove(i, role);
    const slot = this.counts[level] as number;
    const size = this.sizes[level] as number;
    if (slot >= size) this.resizeLevel(level, Math.min(this.capacity, levelSize(size * 2)));
    this.counts[level] = slot + 1;
    (this.owners[level] as Int32Array)[slot] = key;
    this.levelOf[key] = level;
    this.slotOf[key] = slot;
    this.write(level, slot, i, opacity, role === SELECTED ? 1 : 0);
  }

  /** Removes instance `i` from the level it has in `role`, if any. */
  remove(i: number, role: number): void {
    const key = i * 2 + role;
    const level = this.levelOf[key] as number;
    if (level < 0) return;
    this.levelOf[key] = -1;
    const slot = this.slotOf[key] as number;
    const last = (this.counts[level] as number) - 1;
    this.counts[level] = last;
    if (slot === last) return;
    // Move the last slot into the hole.
    const owners = this.owners[level] as Int32Array;
    const moved = owners[last] as number;
    owners[slot] = moved;
    this.slotOf[moved] = slot;
    const fade = this.fades[level] as Float32Array;
    this.write(level, slot, moved >> 1, fade[last * 2] as number, fade[last * 2 + 1] as number);
  }

  /**
   * Shrinks the buffers of levels that hold less than a quarter of them, sets the level meshes'
   * counts and marks what changed for upload.
   */
  flush(): void {
    const source = this.source;
    this.meshes.forEach((_, l) => {
      const count = this.counts[l] as number;
      if (this.tooLarge(this.sizes[l] as number, count)) this.resizeLevel(l, levelSize(count * 2));
      const mesh = this.meshes[l] as InstancedMesh;
      mesh.count = count;
      mesh.visible = count > 0;
      const written = this.written[l];
      this.written[l] = [];
      if (written?.length === 0) return;
      // A whole upload that has not happened yet (the mesh was not drawn) must stay whole.
      const ranges = written && this.pending[l] !== 'all' ? toRanges(written, count) : null;
      const attributes: InstancedBufferAttribute[] = [
        mesh.instanceMatrix,
        mesh.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE) as InstancedBufferAttribute,
      ];
      if (mesh.instanceColor && source.instanceColor) attributes.push(mesh.instanceColor);
      for (const attribute of attributes) {
        // Ranges of an upload that has not happened yet are kept (the renderer clears them).
        if (!ranges) attribute.clearUpdateRanges();
        else {
          const size = attribute.itemSize;
          for (let r = 0; r < ranges.length; r += 2) {
            const start = ranges[r] as number;
            attribute.addUpdateRange(start * size, ((ranges[r + 1] as number) - start) * size);
          }
        }
        attribute.needsUpdate = true;
      }
      this.pending[l] = ranges ? 'ranges' : 'all';
    });
  }

  /** Whether buffers of `size` instances are too large for `count` (four times or more). */
  private tooLarge(size: number, count: number): boolean {
    return size > MIN_LEVEL_CAPACITY && size >= count * 4;
  }

  /**
   * Replaces level `level`'s mesh with one holding `size` instances, copying its slots; the next
   * {@link flush} uploads it whole.
   */
  private resizeLevel(level: number, size: number): void {
    const old = this.meshes[level] as InstancedMesh;
    const count = this.counts[level] as number;
    const mesh = this.resize(level, size);
    mesh.instanceMatrix.array.set(old.instanceMatrix.array.subarray(0, count * 16));
    if (old.instanceColor && mesh.instanceColor) {
      const colors = old.instanceColor;
      mesh.instanceColor.array.set(colors.array.subarray(0, count * colors.itemSize));
    }
    const fade = fadeArray(mesh);
    fade.set((this.fades[level] as Float32Array).subarray(0, count * 2));
    const owners = new Int32Array(size);
    owners.set((this.owners[level] as Int32Array).subarray(0, count));
    this.meshes[level] = mesh;
    this.fades[level] = fade;
    this.owners[level] = owners;
    this.sizes[level] = size;
    this.written[level] = null;
    this.pending[level] = 'none';
    this.watchDraw(mesh, level);
  }

  /** Drawing the mesh uploads its pending buffers (renderers update attributes first). */
  private watchDraw(mesh: InstancedMesh, level: number): void {
    mesh.onBeforeRender = () => {
      if (this.meshes[level] === mesh) this.pending[level] = 'none';
    };
  }

  /** Copies instance `i` (matrix, color) and its fade into `slot` of `level`. */
  private write(level: number, slot: number, i: number, opacity: number, mode: number): void {
    const mesh = this.meshes[level] as InstancedMesh;
    const matrices = this.source.instanceMatrix.array;
    const dst = mesh.instanceMatrix.array;
    for (let c = 0; c < 16; c++) dst[slot * 16 + c] = matrices[i * 16 + c] as number;
    const colors = this.source.instanceColor;
    if (colors && mesh.instanceColor) {
      const size = colors.itemSize;
      const src = colors.array;
      const out = mesh.instanceColor.array;
      for (let c = 0; c < size; c++) out[slot * size + c] = src[i * size + c] as number;
    }
    const fade = this.fades[level] as Float32Array;
    fade[slot * 2] = opacity;
    fade[slot * 2 + 1] = mode;
    this.written[level]?.push(slot);
  }
}

/** The per-instance fade values of a level mesh. */
function fadeArray(mesh: InstancedMesh): Float32Array {
  const fade = mesh.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE) as InstancedBufferAttribute;
  return fade.array as Float32Array;
}

/** Buffer size (instances) of a level holding up to `count`: at least {@link MIN_LEVEL_CAPACITY}. */
function levelSize(count: number): number {
  return Math.max(MIN_LEVEL_CAPACITY, count);
}

/**
 * Merges written slots below `count` into `[start, end)` pairs, or returns `null` to upload the
 * whole buffer when there are too many ranges.
 */
function toRanges(slots: number[], count: number): number[] | null {
  slots.sort((a, b) => a - b);
  const ranges: number[] = [];
  for (const slot of slots) {
    if (slot >= count) break;
    const end = ranges.length > 0 ? (ranges[ranges.length - 1] as number) : -Infinity;
    if (slot < end + RANGE_GAP) ranges[ranges.length - 1] = Math.max(end, slot + 1);
    else ranges.push(slot, slot + 1);
  }
  return ranges.length / 2 > MAX_RANGES ? null : ranges;
}
