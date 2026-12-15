import { Mesh } from 'three';
import type { Object3D } from 'three';
import { FadeMaterials } from './crossFade.js';

/** Current time in seconds used when no time is passed (overridable, e.g. in tests). */
export const fadeClock = {
  now: (): number => performance.now() / 1000,
};

/**
 * Cross-fades between sets of objects: each {@link update} moves the opacity of the
 * selected objects towards 1 and of all others towards 0 over {@link duration} seconds.
 * Partly faded objects are drawn with shared dithering clones of their materials (every
 * `Mesh` in their subtree, see `FadeMaterialCache`), so an object fading in and one fading out with the
 * same progress cover complementary pixels.
 *
 * Objects never passed as selected are left alone; an object becomes managed once
 * selected and is hidden (`visible = false`) when its opacity reaches 0.
 */
export class FadeController {
  /** Fade duration in seconds. 0 switches instantly. */
  duration = 0.25;
  /** Number of objects that were partly faded after the last {@link update}. */
  fading = 0;
  private readonly opacity = new Map<Object3D, number>();
  /** Objects at opacity 1 (with their own materials). */
  private readonly settled = new Set<Object3D>();
  private readonly materials = new FadeMaterials();
  private lastTime: number | null = null;

  /**
   * Advances the fades to `time` (seconds). The first call switches instantly.
   * @param selected The objects that should be (fully) visible.
   * @param all Optional: every object that may be shown. Those that are neither selected
   *   nor fading are hidden (useful when objects start out visible, like `THREE.LOD` levels).
   * @param instant Optional: objects for which it returns true are shown or hidden at once
   *   instead of fading (e.g. ones outside the view, where a fade would only be seen late).
   */
  update(
    selected: ReadonlySet<Object3D>,
    time: number = fadeClock.now(),
    all: Iterable<Object3D> = [],
    instant?: (object: Object3D) => boolean,
  ): void {
    const dt = this.lastTime === null ? Infinity : Math.max(0, time - this.lastTime);
    this.lastTime = time;
    const step = this.duration > 0 ? dt / this.duration : Infinity;

    // Only objects whose state can change are visited: settled objects that stay selected
    // (the common case) cost one set lookup and are not traversed.
    let fading = 0;
    const visit = (object: Object3D): void => {
      const current = this.opacity.get(object) ?? 0;
      const isSelected = selected.has(object);
      // Selected objects move towards 1, others towards 0 (an object at its target stays).
      const objectStep = instant?.(object) ? Infinity : step;
      const next = isSelected
        ? Math.min(1, current + objectStep)
        : Math.max(0, current - objectStep);

      if (next <= 0) {
        this.opacity.delete(object);
        this.settled.delete(object);
        this.restore(object);
        object.visible = false;
        return;
      }
      this.opacity.set(object, next);
      object.visible = true;
      if (next >= 1) {
        if (!this.settled.has(object)) {
          this.settled.add(object);
          this.restore(object);
        }
      } else {
        this.settled.delete(object);
        const mode = isSelected ? 'in' : 'out';
        forEachMesh(object, (mesh) => this.materials.apply(mesh, next, mode));
        fading++;
      }
    };
    for (const object of [...this.opacity.keys()]) {
      if (!this.settled.has(object) || !selected.has(object)) visit(object);
    }
    for (const object of selected) if (!this.opacity.has(object)) visit(object);
    for (const object of all) {
      if (!this.opacity.has(object) && !selected.has(object)) visit(object);
    }
    this.fading = fading;
  }

  /**
   * Advances the clock without changing the selection (nothing is fading). Lets callers skip
   * {@link update} when nothing changed, while the next fade still starts from `time`.
   */
  idle(time: number = fadeClock.now()): void {
    this.lastTime = time;
  }

  /** Opacity of `object` (0 when hidden or never selected). */
  opacityOf(object: Object3D): number {
    return this.opacity.get(object) ?? 0;
  }

  /** Restores the materials of all fading meshes (the shared clones stay cached). */
  dispose(): void {
    this.materials.dispose();
    this.opacity.clear();
    this.settled.clear();
    this.lastTime = null;
    this.fading = 0;
  }

  private restore(object: Object3D): void {
    forEachMesh(object, (mesh) => this.materials.restore(mesh));
  }
}

function forEachMesh(object: Object3D, callback: (mesh: Mesh) => void): void {
  object.traverse((child) => {
    if (child instanceof Mesh) callback(child as Mesh);
  });
}
