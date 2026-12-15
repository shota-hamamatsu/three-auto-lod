import { Frustum, Group, Matrix4, Object3D, Sphere, Vector3 } from 'three';
import type { Box3, Camera, Material, Mesh } from 'three';
import { DEFAULT_FOV, distanceFactor, orthographicDistance } from '../lod/screenSpaceError.js';
import { FadeController, fadeClock } from '../render/FadeController.js';
import { sourceMeshOf } from './hlodInputs.js';

/** Which variant of a node's proxy an {@link HlodProxy} is (they share their buffers). */
export type HlodProxyKind = 'baked' | 'atlas' | 'textured';

/** One way of drawing the proxy of an {@link HlodNode}. */
export interface HlodProxy {
  /**
   * - `textured`: textured materials keep their textures (one draw call each); untextured
   *   bakeable materials share one vertex-colored draw call.
   * - `atlas`: also the textured materials of the texture atlas are drawn from the atlas in
   *   that draw call.
   * - `baked`: textured materials are baked as their average color too, so all bakeable
   *   materials share one draw call.
   */
  kind: HlodProxyKind;
  /**
   * The proxy mesh (in the {@link Hlod}'s local space). With `quantizeProxies` its positions are
   * 16-bit grid coordinates and its `matrix` maps them back: apply it to read positions.
   */
  mesh: Mesh;
  /**
   * Error of this variant in local units: the node's geometric `error`, or more when texture
   * detail is lost (averaged colors, the atlas' downscaled tiles).
   */
  error: number;
}

/** One node of the HLOD hierarchy. Bounds and errors are in the {@link Hlod}'s local space. */
export interface HlodNode {
  depth: number;
  box: Box3;
  sphere: Sphere;
  /**
   * Geometric error of the proxy relative to the original meshes, in local units
   * (accumulated over the levels below, so it never decreases towards the root).
   */
  error: number;
  /**
   * Merged and simplified stand-ins for everything below this node, preferred (fewest draw
   * calls) first. The last one is always the `textured` proxy, which owns the buffers; the
   * `baked` and `atlas` variants exist only when they differ from it.
   * Empty when the simplification removed everything (all objects below the node were
   * smaller than its error budget), and then for its ancestors too: the children are drawn.
   */
  proxies: HlodProxy[];
  children: HlodNode[];
  /** Original meshes (leaf nodes only). */
  originals: Mesh[];
}

/** The `textured` proxy of `node` (the one owning the buffers), or `null`. */
export function texturedProxy(node: HlodNode): Mesh | null {
  return node.proxies.at(-1)?.mesh ?? null;
}

/** Proxies selected at one node depth by {@link Hlod.update}. */
export interface HlodSelectionDepth {
  /** Visible proxies (any variant). */
  proxies: number;
  /** Of those, how many are baked (one-draw-call) variants. */
  baked: number;
  /** Of those, how many are atlas variants. */
  atlas: number;
}

/** What the last {@link Hlod.update} selected. */
export interface HlodSelection {
  /**
   * Selected proxies per node depth (`depths[0]` = the root), up to the deepest depth with a
   * selected proxy (empty when only originals are shown).
   */
  depths: HlodSelectionDepth[];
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
const noRaycast = (): void => undefined;

/**
 * A group whose children do not move relative to it (original clones and proxies, which have
 * `matrixAutoUpdate` off): their world matrices are recomputed only when the group's own
 * world matrix changes. three.js otherwise recomputes every descendant of an object with
 * `matrixAutoUpdate` on (the `Hlod` by default) in every frame: 49 ms per frame for the
 * 234,042 meshes of the generated 200x200 city. A child whose `matrixAutoUpdate` or
 * `matrixWorldNeedsUpdate` is set is still updated.
 */
class StaticGroup extends Group {
  private readonly lastWorld = new Matrix4();
  private childrenValid = false;

  override add(...objects: Object3D[]): this {
    this.childrenValid = false;
    return super.add(...objects);
  }

  override updateMatrixWorld(force?: boolean): void {
    if (this.matrixAutoUpdate) this.updateMatrix();
    if (this.matrixWorldNeedsUpdate || force) {
      if (this.matrixWorldAutoUpdate) {
        if (this.parent) this.matrixWorld.multiplyMatrices(this.parent.matrixWorld, this.matrix);
        else this.matrixWorld.copy(this.matrix);
      }
      this.matrixWorldNeedsUpdate = false;
    }
    const moved = !this.childrenValid || !this.matrixWorld.equals(this.lastWorld);
    if (moved) {
      this.lastWorld.copy(this.matrixWorld);
      this.childrenValid = true;
    }
    for (const child of this.children) {
      if (moved || child.matrixAutoUpdate || child.matrixWorldNeedsUpdate) {
        child.updateMatrixWorld(moved);
      }
    }
  }
}

/**
 * Hierarchical LoD: shows, per region of the scene, either the original meshes or a merged
 * and simplified proxy, so that far-away regions cost one draw call per material.
 *
 * Created by `buildHlod()`. Call {@link Hlod.update} once per frame before rendering.
 *
 * Switches are cross-faded over {@link fadeDuration} seconds with a screen-space dither:
 * the outgoing and incoming meshes keep complementary pixels, so the scene stays opaque
 * and depth-correct (no sorting). Fading meshes temporarily use shared dithering clones of their
 * materials; the original materials are not modified.
 *
 * Raycasting tests the original meshes (clones of the input meshes) whatever is shown, so each
 * hit is reported once with `object` set to an original mesh. Proxies are never hit.
 * {@link sourceOf} gives the input mesh of an original mesh.
 */
export class Hlod extends Object3D {
  readonly isHlod = true;
  readonly root: HlodNode;
  /** All nodes, root first. */
  readonly nodes: HlodNode[];
  /** Shared material array of all proxies (proxy groups index into it). */
  readonly materials: Material[];
  /**
   * Container of the original meshes. Their world matrices are only recomputed when the
   * `Hlod` moves (or when a mesh has `matrixWorldNeedsUpdate` set).
   */
  readonly originalsGroup: Group = new StaticGroup();
  /** Container of the proxy meshes (world matrices updated like {@link originalsGroup}). */
  readonly proxiesGroup: Group = new StaticGroup();

  /** Maximum allowed on-screen error of a proxy, in pixels. */
  pixelError = 2;
  /**
   * Skip nodes outside the frustum of the camera passed to {@link update}: they show nothing,
   * so the selection is cheaper and fewer meshes are drawn. Off by default: shadow passes draw
   * what the view selected, so with it on, objects outside the view stop casting shadows into
   * it. A node entering or leaving the view switches at once (no cross-fade).
   */
  frustumCulling = false;
  /** When `false`, {@link update} shows all original meshes (for comparison). */
  enabled = true;
  /** Duration of a cross-fade between levels, in seconds. 0 switches instantly. */
  get fadeDuration(): number {
    return this.fader.duration;
  }
  set fadeDuration(value: number) {
    this.fader.duration = value;
  }
  readonly selection: HlodSelection = {
    depths: [],
    originals: 0,
    culledNodes: 0,
    fading: 0,
  };
  private readonly ownMaterials: readonly Material[];
  /** Every mesh managed by this HLOD (originals and proxy variants). */
  private readonly meshes: Mesh[] = [];
  private readonly fader = new FadeController();
  /** The node each managed mesh belongs to, and the parent of each node (for culling). */
  private readonly ownerOf = new Map<Mesh, HlodNode>();
  private readonly parentOf = new Map<HlodNode, HlodNode>();
  /** Nodes culled by the last selection and by the one before it. */
  private culled = new Set<HlodNode>();
  private previouslyCulled = new Set<HlodNode>();
  /** View of the last update (see `sameView`: 3 matrices and 5 values); NaN never compares equal. */
  private readonly lastView = new Float64Array(3 * 16 + 5).fill(NaN);
  private lastCamera: Camera | null = null;

  /**
   * @param ownMaterials Materials in `materials` that were created for this HLOD and are
   *   disposed with it.
   */
  constructor(root: HlodNode, materials: Material[], ownMaterials: readonly Material[] = []) {
    super();
    this.root = root;
    this.materials = materials;
    this.ownMaterials = ownMaterials;
    this.nodes = [];
    const visit = (node: HlodNode): void => {
      this.nodes.push(node);
      for (const { mesh } of node.proxies) {
        // Raycasting tests the original meshes only (see the class comment).
        mesh.raycast = noRaycast;
        this.proxiesGroup.add(mesh);
        this.meshes.push(mesh);
        this.ownerOf.set(mesh, node);
      }
      for (const mesh of node.originals) {
        this.originalsGroup.add(mesh);
        this.meshes.push(mesh);
        this.ownerOf.set(mesh, node);
      }
      for (const child of node.children) this.parentOf.set(child, node);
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
   *   `fadeClock.now()` (`performance.now() / 1000`). The first call switches instantly.
   */
  update(
    camera: Camera & { fov?: number; zoom?: number },
    viewportHeight: number,
    time: number = fadeClock.now(),
  ): void {
    // Nothing moved and nothing is fading: the selection cannot change.
    if (this.fader.fading === 0 && this.sameView(camera, viewportHeight)) {
      this.fader.idle(time);
      return;
    }
    const selected = new Set<Mesh>();
    const selection = this.selection;
    selection.depths = [];
    selection.originals = 0;
    selection.culledNodes = 0;
    [this.previouslyCulled, this.culled] = [this.culled, this.previouslyCulled];
    this.culled.clear();
    if (this.enabled) {
      this.select(camera, viewportHeight, selected);
    } else {
      for (const node of this.nodes) for (const mesh of node.originals) selected.add(mesh);
      selection.originals = selected.size;
    }

    const culling = this.culled.size > 0 || this.previouslyCulled.size > 0;
    this.fader.update(selected, time, [], culling ? this.outsideView : undefined);
    selection.fading = this.fader.fading;
  }

  /**
   * The input mesh that `original` (one of the original meshes, e.g. the `object` of a raycast
   * hit) was cloned from by `buildHlod` / `importHlod`, or null for any other mesh (a proxy).
   */
  sourceOf(original: Mesh): Mesh | null {
    return sourceMeshOf(original);
  }

  /** The meshes that may cross-fade (proxies and originals), for `precompileFade`. */
  fadeObjects(): readonly Mesh[] {
    return this.meshes;
  }

  /**
   * Whether a mesh's node (or an ancestor) is outside the view now or was in the previous
   * selection: then it is not on screen while it is shown or hidden, so it switches at once.
   */
  private readonly outsideView = (object: Object3D): boolean => {
    for (let node = this.ownerOf.get(object as Mesh); node; node = this.parentOf.get(node)) {
      if (this.culled.has(node) || this.previouslyCulled.has(node)) return true;
    }
    return false;
  };

  /** Restores all materials, disposes proxy geometries, then fires `dispose`. */
  override dispose(): void {
    this.fader.dispose();
    this.lastView.fill(NaN);
    this.culled.clear();
    this.previouslyCulled.clear();
    // The variants share attributes with the textured proxy; each geometry is disposed.
    for (const node of this.nodes) for (const { mesh } of node.proxies) mesh.geometry.dispose();
    // Materials made for this HLOD (the baked and atlas materials, and the atlas texture);
    // materials of the input are left alone.
    for (const material of this.ownMaterials) material.dispose();
    // Not `super.dispose()`: `Object3D.dispose` does not exist in three r170.
    this.dispatchEvent({ type: 'dispose' } as never);
  }

  /**
   * Whether the view (camera, viewport, HLOD transform and settings) equals the one of the
   * previous call; remembers the current one.
   */
  private sameView(camera: Camera & { zoom?: number }, viewportHeight: number): boolean {
    this.updateWorldMatrix(true, false);
    camera.updateWorldMatrix(true, false);
    const view = this.lastView;
    let same = this.lastCamera === camera;
    let i = 0;
    const check = (value: number): void => {
      if (view[i] !== value) {
        same = false;
        view[i] = value;
      }
      i++;
    };
    for (const m of [camera.matrixWorld, camera.projectionMatrix, this.matrixWorld]) {
      for (const e of m.elements) check(e);
    }
    check(viewportHeight);
    // The projection matrix follows the zoom only after `updateProjectionMatrix()`.
    check(camera.zoom ?? 1);
    check(this.pixelError);
    check(this.enabled ? 1 : 0);
    check(this.frustumCulling ? 1 : 0);
    this.lastCamera = camera;
    return same;
  }

  private select(
    camera: Camera & { fov?: number; zoom?: number },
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
    const fov = camera.fov ?? DEFAULT_FOV;
    const k = distanceFactor({
      fov,
      viewportHeight,
      pixelError: this.pixelError,
    });
    const worldScale = this.matrixWorld.getMaxScaleOnAxis();
    const zoom = camera.zoom ?? 1;
    // Orthographic: the same for every node (the size on screen does not depend on the distance).
    const ortho = orthographicDistance(camera, fov);

    const visit = (node: HlodNode): void => {
      _sphere.copy(node.sphere).applyMatrix4(this.matrixWorld);
      if (this.frustumCulling && !_frustum.intersectsSphere(_sphere)) {
        selection.culledNodes++;
        this.culled.add(node);
        return;
      }
      // Divided by the zoom like THREE.LOD.
      const distance = ortho ?? Math.max(_sphere.distanceToPoint(_cameraPosition), 0) / zoom;
      // Prefer the variants with fewer draw calls; they may need more distance (lost
      // texture detail).
      const proxy = node.proxies.find((p) => p.error * worldScale * k <= distance);
      if (proxy) {
        selected.add(proxy.mesh);
        const depths = selection.depths;
        while (depths.length <= node.depth) depths.push({ proxies: 0, baked: 0, atlas: 0 });
        const counts = depths[node.depth] as HlodSelectionDepth;
        counts.proxies++;
        if (proxy.kind === 'baked') counts.baked++;
        if (proxy.kind === 'atlas') counts.atlas++;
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
}

/** Type guard for {@link Hlod}. */
export function isHlod(object: Object3D): object is Hlod {
  return (object as Partial<Hlod>).isHlod === true;
}
