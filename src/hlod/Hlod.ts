import { Frustum, Group, Matrix4, Object3D, Sphere, Vector3 } from 'three';
import type { Box3, Camera, Material, Mesh } from 'three';
import { distanceFactor } from '../lod/AutoLod.js';
import { FadeMaterials } from './crossFade.js';

/** One node of the HLOD hierarchy. Bounds and errors are in the {@link Hlod}'s local space. */
export interface HlodNode {
  depth: number;
  box: Box3;
  sphere: Sphere;
  /**
   * Geometric error of `proxy` relative to the original meshes, in local units
   * (accumulated over the levels below, so it never decreases towards the root).
   */
  error: number;
  /**
   * World-space size of texture detail lost in this node's proxy because textured materials
   * were baked as their average color (0 when none). Included in `bakedError`.
   */
  textureError: number;
  /**
   * Merged and simplified stand-in for everything below this node. Textured materials keep
   * their textures (one draw call each); untextured bakeable materials share one draw call.
   */
  proxy: Mesh | null;
  /**
   * The same proxy with textured materials baked as their average color too, so all
   * bakeable materials share one draw call (shares the buffers of `proxy`). `null` when
   * nothing textured was baked (it would equal `proxy`).
   */
  bakedProxy: Mesh | null;
  /** Error of `bakedProxy`: `max(error, textureError)`. */
  bakedError: number;
  children: HlodNode[];
  /** Original meshes (leaf nodes only). */
  originals: Mesh[];
}

/** What the last {@link Hlod.update} selected. */
export interface HlodSelection {
  /** Visible proxies (either variant) per node depth. */
  proxiesPerDepth: number[];
  /** Of those, how many are baked (one-draw-call) variants. */
  bakedProxies: number;
  /** Number of visible original meshes. */
  originals: number;
  /** Nodes skipped because they are outside the frustum. */
  culledNodes: number;
  /** Meshes currently cross-fading (in or out). */
  fading: number;
}

const _frustum = new Frustum();
const _projScreen = new Matrix4();
const _sphere = new Sphere();
const _cameraPosition = new Vector3();

/**
 * Hierarchical LoD: shows, per region of the scene, either the original meshes or a merged
 * and simplified proxy, so that far-away regions cost one draw call per material.
 *
 * Created by `buildHlod()`. Call {@link Hlod.update} once per frame before rendering.
 *
 * Switches are cross-faded over {@link fadeDuration} seconds with a screen-space dither:
 * the outgoing and incoming meshes keep complementary pixels, so the scene stays opaque
 * and depth-correct (no sorting). Fading meshes temporarily use dithering clones of their
 * materials; the original materials are not modified.
 */
export class Hlod extends Object3D {
  readonly isHlod = true;
  readonly root: HlodNode;
  /** All nodes, root first. */
  readonly nodes: HlodNode[];
  /** Shared material array of all proxies (proxy groups index into it). */
  readonly materials: Material[];
  /** Container of the original meshes. */
  readonly originalsGroup = new Group();
  /** Container of the proxy meshes. */
  readonly proxiesGroup = new Group();

  /** Maximum allowed on-screen error of a proxy, in pixels. */
  pixelError = 2;
  /** Skip nodes outside the camera frustum. */
  frustumCulling = true;
  /** When `false`, {@link update} shows all original meshes (for comparison). */
  enabled = true;
  /** Duration of a cross-fade between levels, in seconds. 0 switches instantly. */
  fadeDuration = 0.25;
  readonly selection: HlodSelection = {
    proxiesPerDepth: [],
    bakedProxies: 0,
    originals: 0,
    culledNodes: 0,
    fading: 0,
  };
  /** Every mesh managed by this HLOD (originals and proxy variants). */
  private readonly meshes: Mesh[] = [];
  /** Opacity of every mesh that is (partly) visible; absent = hidden. */
  private readonly opacity = new Map<Mesh, number>();
  private readonly fade = new FadeMaterials();
  private lastTime: number | null = null;

  constructor(root: HlodNode, materials: Material[]) {
    super();
    this.root = root;
    this.materials = materials;
    this.nodes = [];
    const visit = (node: HlodNode): void => {
      this.nodes.push(node);
      for (const proxy of [node.proxy, node.bakedProxy]) {
        if (!proxy) continue;
        this.proxiesGroup.add(proxy);
        this.meshes.push(proxy);
      }
      for (const mesh of node.originals) {
        this.originalsGroup.add(mesh);
        this.meshes.push(mesh);
      }
      node.children.forEach(visit);
    };
    visit(root);
    // Nothing is shown until the first update().
    for (const mesh of this.meshes) mesh.visible = false;
    this.originalsGroup.name = 'originals';
    this.proxiesGroup.name = 'proxies';
    this.add(this.originalsGroup, this.proxiesGroup);
  }

  /**
   * Selects what to show for `camera`. A node's proxy is used when its error projects to
   * at most {@link pixelError} pixels at the node's nearest point; otherwise the node is
   * refined (children, or original meshes at leaves). Changes are cross-faded.
   *
   * @param time Current time in seconds (e.g. from `renderer.setAnimationLoop`); defaults to
   *   `performance.now() / 1000`. The first call switches instantly.
   */
  update(
    camera: Camera & { fov?: number },
    viewportHeight: number,
    time: number = performance.now() / 1000,
  ): void {
    const selected = new Set<Mesh>();
    const selection = this.selection;
    selection.proxiesPerDepth = [];
    selection.bakedProxies = 0;
    selection.originals = 0;
    selection.culledNodes = 0;
    if (this.enabled) this.select(camera, viewportHeight, selected);
    else for (const node of this.nodes) for (const mesh of node.originals) selected.add(mesh);
    if (!this.enabled) selection.originals = selected.size;

    const dt = this.lastTime === null ? Infinity : Math.max(0, time - this.lastTime);
    this.lastTime = time;
    this.applyFades(selected, dt);
  }

  /** Restores all materials, disposes fade clones and proxy geometries, then fires `dispose`. */
  override dispose(): void {
    this.fade.dispose();
    for (const node of this.nodes) {
      node.proxy?.geometry.dispose();
      node.bakedProxy?.geometry.dispose(); // shares attributes with the proxy
    }
    super.dispose();
  }

  private select(
    camera: Camera & { fov?: number },
    viewportHeight: number,
    selected: Set<Mesh>,
  ): void {
    const selection = this.selection;

    this.updateWorldMatrix(true, false);
    camera.updateWorldMatrix(true, false);
    _projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_projScreen);
    _cameraPosition.setFromMatrixPosition(camera.matrixWorld);
    // Distance at which an error of 1 world unit projects to `pixelError` pixels.
    const k = distanceFactor({
      fov: camera.fov ?? 50,
      viewportHeight,
      pixelError: this.pixelError,
    });
    const worldScale = this.matrixWorld.getMaxScaleOnAxis();

    const visit = (node: HlodNode): void => {
      _sphere.copy(node.sphere).applyMatrix4(this.matrixWorld);
      if (this.frustumCulling && !_frustum.intersectsSphere(_sphere)) {
        selection.culledNodes++;
        return;
      }
      const distance = Math.max(_sphere.distanceToPoint(_cameraPosition), 0);
      // Prefer the one-draw-call baked proxy; it may need more distance (lost texture detail).
      const proxy =
        node.bakedProxy && node.bakedError * worldScale * k <= distance
          ? node.bakedProxy
          : node.proxy && node.error * worldScale * k <= distance
            ? node.proxy
            : null;
      if (proxy) {
        selected.add(proxy);
        if (proxy === node.bakedProxy) selection.bakedProxies++;
        selection.proxiesPerDepth[node.depth] = (selection.proxiesPerDepth[node.depth] ?? 0) + 1;
        return;
      }
      if (node.children.length === 0) {
        for (const mesh of node.originals) selected.add(mesh);
        selection.originals += node.originals.length;
        return;
      }
      node.children.forEach(visit);
    };
    visit(this.root);
  }

  /**
   * Moves every mesh's opacity towards 1 (selected) or 0 (not selected) by `dt` /
   * {@link fadeDuration}, shows partly faded meshes with dithering materials, and hides
   * meshes that reached 0.
   */
  private applyFades(selected: ReadonlySet<Mesh>, dt: number): void {
    const step = this.fadeDuration > 0 ? dt / this.fadeDuration : Infinity;
    const candidates = new Set<Mesh>([...this.opacity.keys(), ...selected]);
    let fading = 0;
    for (const mesh of candidates) {
      const target = selected.has(mesh) ? 1 : 0;
      const current = this.opacity.get(mesh) ?? 0;
      // Selected meshes move towards 1, others towards 0 (a mesh at its target stays there).
      const next = target === 1 ? Math.min(1, current + step) : Math.max(0, current - step);

      if (next <= 0) {
        this.opacity.delete(mesh);
        this.fade.restore(mesh);
        mesh.visible = false;
        continue;
      }
      this.opacity.set(mesh, next);
      mesh.visible = true;
      if (next >= 1) {
        this.fade.restore(mesh);
      } else {
        this.fade.apply(mesh, next, target === 1 ? 'in' : 'out');
        fading++;
      }
    }
    this.selection.fading = fading;
  }
}

/** Type guard for {@link Hlod}. */
export function isHlod(object: Object3D): object is Hlod {
  return (object as Partial<Hlod>).isHlod === true;
}
