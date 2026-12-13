import { BoxGeometry, InstancedBufferAttribute, InstancedMesh, Matrix4 } from 'three';
import type { Camera, Scene, WebGLRenderer } from 'three';
import { describe, expect, it } from 'vitest';
import { FADING_OUT, LevelSlots, SELECTED } from '../../src/lod/instancedLevelSlots.js';
import { INSTANCED_FADE_ATTRIBUTE } from '../../src/render/crossFade.js';

/** A source of `count` instances at x = index, and two level meshes with fade attributes. */
function setup(count = 1000): {
  source: InstancedMesh;
  meshes: InstancedMesh[];
  slots: LevelSlots;
} {
  const source = new InstancedMesh(new BoxGeometry(), undefined, count);
  for (let i = 0; i < count; i++) source.setMatrixAt(i, new Matrix4().makeTranslation(i, 0, 0));
  const meshes = [0, 1].map(() => {
    const geometry = new BoxGeometry();
    geometry.setAttribute(
      INSTANCED_FADE_ATTRIBUTE,
      new InstancedBufferAttribute(new Float32Array(count * 2), 2),
    );
    return new InstancedMesh(geometry, undefined, count);
  });
  return { source, meshes, slots: new LevelSlots(source, meshes) };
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
    slots.clear();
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
    slots.clear();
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
    slots.clear();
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
    slots.clear();
    for (let i = 0; i < 20000; i++) slots.set(i, SELECTED, 0, 1);
    slots.flush();
    draw(meshes[0]!);
    for (let i = 0; i < 20000; i += 70) slots.set(i, SELECTED, 0, 0.5);
    slots.flush();
    expect(meshes[0]!.instanceMatrix.updateRanges).toEqual([]);
    expect(meshes[0]!.instanceMatrix.version).toBeGreaterThan(1);
  });
});
