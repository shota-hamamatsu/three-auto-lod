import { Group, Mesh, MeshStandardMaterial, SphereGeometry, type Material } from 'three';
import { describe, expect, it } from 'vitest';
import { FadeController } from '../../src/render/FadeController.js';

const isFaded = (mesh: Mesh): boolean => (mesh.material as Material).name.endsWith('(fade)');

function meshes(): [Mesh, Mesh] {
  const geometry = new SphereGeometry();
  return [
    new Mesh(geometry, new MeshStandardMaterial()),
    new Mesh(geometry, new MeshStandardMaterial()),
  ];
}

describe('FadeController', () => {
  it('switches instantly on the first update and hides "all" objects that are not selected', () => {
    const fader = new FadeController();
    const [a, b] = meshes();
    fader.update(new Set([a]), 0, [a, b]);
    expect(a.visible).toBe(true);
    expect(b.visible).toBe(false);
    expect(fader.fading).toBe(0);
  });

  it('cross-fades with complementary progress and restores materials when done', () => {
    const fader = new FadeController();
    fader.duration = 1;
    const [a, b] = meshes();
    fader.update(new Set([a]), 0, [a, b]);
    fader.update(new Set([b]), 0.25);
    expect(fader.opacityOf(a)).toBeCloseTo(0.75);
    expect(fader.opacityOf(b)).toBeCloseTo(0.25);
    expect(a.visible && b.visible).toBe(true);
    expect(isFaded(a) && isFaded(b)).toBe(true);
    expect(fader.fading).toBe(2);

    fader.update(new Set([b]), 2);
    expect(a.visible).toBe(false);
    expect(b.visible).toBe(true);
    expect(isFaded(a) || isFaded(b)).toBe(false);
    expect(fader.fading).toBe(0);
  });

  it('keeps a settled selection unchanged over many updates', () => {
    const fader = new FadeController();
    fader.duration = 0.5;
    const [a] = meshes();
    for (const t of [0, 0.1, 0.2, 5, 5.01]) {
      fader.update(new Set([a]), t);
      expect(a.visible).toBe(true);
      expect(fader.opacityOf(a)).toBe(1);
    }
  });

  it('fades every mesh in an object subtree', () => {
    const fader = new FadeController();
    fader.duration = 1;
    const [a, b] = meshes();
    const group = new Group().add(a, b);
    const other = new Group();
    fader.update(new Set([other]), 0, [group, other]);
    fader.update(new Set([group]), 0.5);
    expect(group.visible).toBe(true);
    expect(isFaded(a) && isFaded(b)).toBe(true);
    fader.dispose();
    expect(isFaded(a) || isFaded(b)).toBe(false);
  });
});
