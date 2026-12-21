import { BoxGeometry, InstancedBufferAttribute, InstancedMesh, Matrix4 } from 'three';
import type { Camera, Scene, WebGLRenderer } from 'three';
import { describe, expect, it } from 'vitest';
import {
  FADING_OUT,
  LevelSlots,
  MIN_LEVEL_CAPACITY,
  SELECTED,
} from '../../src/lod/instancedLevelSlots.js';
import { INSTANCED_FADE_ATTRIBUTE } from '../../src/render/crossFade.js';

/** A level mesh with buffers (and a fade attribute) for `capacity` instances. */
function levelMesh(capacity: number): InstancedMesh {
  const geometry = new BoxGeometry();
  geometry.setAttribute(
    INSTANCED_FADE_ATTRIBUTE,
    new InstancedBufferAttribute(new Float32Array(capacity * 2), 2),
  );
  return new InstancedMesh(geometry, undefined, capacity);
}

/**
 * A source of `count` instances at x = index, and two level meshes of `capacity` instances
 * (`meshes` follows their replacements; `sizes` lists every resize).
 */
function setup(
  count = 1000,
  capacity = count,
): {
  source: InstancedMesh;
  meshes: InstancedMesh[];
  slots: LevelSlots;
  sizes: [number, number][];
} {
  const source = new InstancedMesh(new BoxGeometry(), undefined, count);
  for (let i = 0; i < count; i++) source.setMatrixAt(i, new Matrix4().makeTranslation(i, 0, 0));
  const meshes = [0, 1].map(() => levelMesh(capacity));
  const sizes: [number, number][] = [];
  const slots = new LevelSlots(source, meshes, (level, size) => {
    sizes.push([level, size]);
    const mesh = levelMesh(size);
    meshes[level] = mesh;
    return mesh;
  });
  return { source, meshes, slots, sizes };
}

/** Instance index drawn in each slot of `mesh` (from its matrix). */
const instances = (mesh: InstancedMesh): number[] =>
  Array.from({ length: mesh.count }, (_, j) => mesh.instanceMatrix.array[j * 16 + 12]!);

/** Calls the mesh's onBeforeRender, as a renderer drawing it does. */
const draw = (mesh: InstancedMesh): void => {
  mesh.onBeforeRender(
    undefined as unknown as WebGLRenderer,
    undefined as unknown as Scene,
    undefined as unknown as Camera,
    mesh.geometry,
    mesh.material as never,
    null as never,
  );
  mesh.instanceMatrix.clearUpdateRanges();
};

describe('LevelSlots', () => {
  it('moves instances between levels, filling holes with the last slot', () => {
    const { meshes, slots } = setup(5);
    for (let i = 0; i < 5; i++) slots.set(i, SELECTED, 0, 1);
    slots.set(1, SELECTED, 1, 0.5);
    slots.set(1, FADING_OUT, 0, 0.5);
    slots.flush();
    expect(instances(meshes[0]!)).toEqual([0, 4, 2, 3, 1]);
    expect(instances(meshes[1]!)).toEqual([1]);
    const fade = meshes[0]!.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE);
    expect([fade.getX(4), fade.getY(4)]).toEqual([0.5, 0]);
    expect([fade.getX(1), fade.getY(1)]).toEqual([1, 1]);

    slots.remove(1, FADING_OUT);
    slots.remove(1, FADING_OUT);
    slots.flush();
    expect(instances(meshes[0]!)).toEqual([0, 4, 2, 3]);
    expect(meshes[1]!.visible).toBe(true);
    expect(meshes[0]!.visible).toBe(true);
  });

  it('uploads whole buffers after clear, then only the written slots', () => {
    const { meshes, slots } = setup();
    slots.clear([1000, 1000]);
    for (let i = 0; i < 1000; i++) slots.set(i, SELECTED, 0, 1);
    slots.flush();
    const matrices = meshes[0]!.instanceMatrix;
    expect(matrices.updateRanges).toEqual([]);
    const version = matrices.version;
    meshes.forEach(draw);

    // Instance 10 moves to level 1: slot 10 of level 0 gets the last instance.
    slots.set(10, SELECTED, 1, 1);
    slots.flush();
    expect(matrices.version).toBeGreaterThan(version);
    expect(matrices.updateRanges).toEqual([{ start: 160, count: 16 }]);
    expect(
      (meshes[0]!.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE) as InstancedBufferAttribute)
        .updateRanges,
    ).toEqual([{ start: 20, count: 2 }]);
    expect(meshes[1]!.instanceMatrix.updateRanges).toEqual([{ start: 0, count: 16 }]);
    expect(meshes[0]!.count).toBe(999);
  });

  it('keeps a whole upload until the mesh is drawn', () => {
    const { meshes, slots } = setup();
    slots.clear([1000, 1000]);
    for (let i = 0; i < 1000; i++) slots.set(i, SELECTED, 0, 1);
    slots.flush();
    slots.set(10, SELECTED, 1, 1);
    slots.flush();
    expect(meshes[0]!.instanceMatrix.updateRanges).toEqual([]);
    draw(meshes[0]!);
    slots.set(20, SELECTED, 1, 1);
    slots.flush();
    expect(meshes[0]!.instanceMatrix.updateRanges).toEqual([{ start: 320, count: 16 }]);
  });

  it('merges nearby slots into one range', () => {
    const { meshes, slots } = setup();
    slots.clear([1000, 1000]);
    for (let i = 0; i < 1000; i++) slots.set(i, SELECTED, 0, 1);
    slots.flush();
    draw(meshes[0]!);
    // Changing opacities in place: slots 100, 110 merge, 500 is apart.
    for (const i of [100, 110, 500]) slots.set(i, SELECTED, 0, 0.5);
    slots.flush();
    expect(meshes[0]!.instanceMatrix.updateRanges).toEqual([
      { start: 1600, count: 11 * 16 },
      { start: 8000, count: 16 },
    ]);
    draw(meshes[0]!);
    for (let i = 0; i < 1000; i += 100) slots.set(i, SELECTED, 0, 0.25);
    slots.flush();
    expect(meshes[0]!.instanceMatrix.updateRanges).toHaveLength(10);
  });

  it('uploads whole buffers past too many ranges', () => {
    const { meshes, slots } = setup(20000);
    slots.clear([20000, 0]);
    for (let i = 0; i < 20000; i++) slots.set(i, SELECTED, 0, 1);
    slots.flush();
    draw(meshes[0]!);
    for (let i = 0; i < 20000; i += 70) slots.set(i, SELECTED, 0, 0.5);
    slots.flush();
    expect(meshes[0]!.instanceMatrix.updateRanges).toEqual([]);
    expect(meshes[0]!.instanceMatrix.version).toBeGreaterThan(1);
  });

  it('grows a level that gets more instances than its buffers hold, keeping its slots', () => {
    const { meshes, slots, sizes } = setup(1000, MIN_LEVEL_CAPACITY);
    slots.clear([0, 0]);
    for (let i = 0; i < 300; i++) slots.set(i, SELECTED, 0, 1);
    slots.set(5, SELECTED, 1, 0.25);
    slots.set(5, FADING_OUT, 0, 0.75);
    slots.flush();
    expect(sizes).toEqual([
      [0, 128],
      [0, 256],
      [0, 512],
    ]);
    expect(meshes[0]!.instanceMatrix.count).toBe(512);
    expect(meshes[0]!.count).toBe(300);
    expect(new Set(instances(meshes[0]!))).toEqual(
      new Set(Array.from({ length: 300 }, (_, i) => i)),
    );
    const fade = meshes[0]!.geometry.getAttribute(INSTANCED_FADE_ATTRIBUTE);
    const slot = instances(meshes[0]!).indexOf(5);
    expect([fade.getX(slot), fade.getY(slot)]).toEqual([0.75, 0]);
    expect(meshes[0]!.instanceMatrix.updateRanges).toEqual([]);
  });

  it('never grows a level past the instance count', () => {
    const { meshes, slots } = setup(100, MIN_LEVEL_CAPACITY);
    slots.clear([0, 0]);
    for (let i = 0; i < 100; i++) slots.set(i, SELECTED, 0, 1);
    slots.flush();
    expect(meshes[0]!.instanceMatrix.count).toBe(100);
  });

  it('sizes levels on clear and shrinks a level holding less than a quarter', () => {
    const { meshes, slots, sizes } = setup(10000, MIN_LEVEL_CAPACITY);
    slots.clear([8000, 2000]);
    expect(sizes).toEqual([
      [0, 10000],
      [1, 3000],
    ]);
    for (let i = 0; i < 8000; i++) slots.set(i, SELECTED, 0, 1);
    for (let i = 8000; i < 10000; i++) slots.set(i, SELECTED, 1, 1);
    slots.flush();
    expect(sizes).toHaveLength(2);
    meshes.forEach(draw);

    // 7,500 instances move to level 1: it doubles, and level 0 (500 left) shrinks.
    for (let i = 500; i < 8000; i++) slots.set(i, SELECTED, 1, 1);
    slots.flush();
    expect(sizes.slice(2)).toEqual([
      [1, 6000],
      [1, 10000],
      [0, 1000],
    ]);
    expect(meshes[0]!.count).toBe(500);
    expect(new Set(instances(meshes[0]!))).toEqual(
      new Set(Array.from({ length: 500 }, (_, i) => i)),
    );
    expect(meshes[1]!.count).toBe(9500);
    expect(meshes[1]!.instanceMatrix.updateRanges).toEqual([]);

    // Kept on clear when the need is within the buffers and above a quarter of them.
    slots.clear([500, 9500]);
    expect(sizes).toHaveLength(5);
  });
});
