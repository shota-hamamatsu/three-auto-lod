import {
  ACESFilmicToneMapping,
  AnimationMixer,
  Box3,
  Color,
  DirectionalLight,
  Group,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  Scene,
  ShadowMaterial,
  Vector3,
  WebGLRenderer,
} from 'three';
import type { AnimationClip, Material, Object3D } from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import GUI from 'three/addons/libs/lil-gui.module.min.js';
import Stats from 'three/addons/libs/stats.module.js';
import { clone as cloneHierarchy } from 'three/addons/utils/SkeletonUtils.js';
import {
  buildLod,
  buildLodAsync,
  exportLod,
  importLod,
  initSimplifier,
  SimplifyWorkerPool,
  isAutoLod,
  isBatchedLod,
  isInstancedLod,
  precompileFade,
  updateLodThresholds,
  type AutoLod,
  type BatchedLod,
  type BuildLodResult,
  type BuildLodStats,
  type FadeShaderCompiler,
  type InstancedLod,
} from '../../src/index.js';
import * as lib from '../../src/index.js';
import { clearData, loadData, saveData } from '../shared/dataCache.js';
import { createGltfLoader } from '../shared/gltfLoader.js';
import { createInstancedGrid, type GridMode } from './instancedGrid.js';
import { createSampleGlb } from './sampleModel.js';

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const params = {
  lodEnabled: true,
  pixelError: 2,
  fadeDuration: 0.25,
  cullInstances: false,
  precompileFade: true,
  shadows: false,
  ratios: '0.5, 0.25, 0.1, 0.03',
  normalWeight: 0.5,
  hysteresis: 0.1,
  grid: 3,
  instancing: 'copies' as GridMode,
  colorLevels: false,
  wireframe: false,
  autoRotate: false,
  animate: true,
  useWorker: true,
  cacheData: true,
  openFile: () => fileInput.click(),
};

const LEVEL_COLORS = ['#3cb44b', '#ffe119', '#f58231', '#e6194b', '#911eb4', '#4363d8'];

const hud = document.getElementById('hud') as HTMLDivElement;
const fileInput = document.getElementById('file') as HTMLInputElement;

// `?renderer=webgpu` renders with WebGPURenderer (cross-fades through `enableWebGPU`).
const useWebGPU = new URLSearchParams(location.search).get('renderer') === 'webgpu';
const webgpu = useWebGPU ? await import('three/webgpu') : null;
const renderer: WebGLRenderer | WebGPURenderer = webgpu
  ? new webgpu.WebGPURenderer({ antialias: true })
  : new WebGLRenderer({ antialias: true });
if (webgpu) {
  await (renderer as WebGPURenderer).init();
  const { enableWebGPU } = await import('../../src/webgpu.js');
  enableWebGPU();
}
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = ACESFilmicToneMapping;
document.body.appendChild(renderer.domElement);

const scene = new Scene();
scene.background = new Color('#20232a');
scene.environment = (
  webgpu
    ? new webgpu.PMREMGenerator(renderer as WebGPURenderer)
    : new PMREMGenerator(renderer as WebGLRenderer)
).fromScene(new RoomEnvironment(), 0.04).texture;

const camera = new PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.01, 1000);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

const stats = new Stats();
document.body.appendChild(stats.dom);

const loader = createGltfLoader(renderer);

const originalGrid = new Group();
const lodGrid = new Group();
scene.add(originalGrid, lodGrid);

// Shadows (off by default): a sun and a ground that only shows shadows, both hidden when off
// so that the default look (environment lighting only) is unchanged.
const sun = new DirectionalLight('#ffffff', 1.5);
sun.shadow.mapSize.set(4096, 4096);
sun.shadow.bias = -0.0005;
const ground = new Mesh(
  new PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
  new ShadowMaterial({ opacity: 0.35 }),
);
ground.receiveShadow = true;
sun.visible = ground.visible = false;
scene.add(sun, sun.target, ground);

let modelName = '';
/** Identifies the loaded model in the LoD data cache. */
let modelKey = '';
/** Aborts the build in progress when a newer one starts. */
let buildAbort: AbortController | null = null;
let source: Object3D | null = null;
let clips: AnimationClip[] = [];
/** One mixer per copy in each grid (only those of the visible grid are updated). */
const mixers = { original: [] as AnimationMixer[], lod: [] as AnimationMixer[] };
/** What was built: `source`, or an instanced grid of it. */
let buildInput: Object3D | null = null;
let lodRoot: Object3D | null = null;
let buildStats: BuildLodStats | null = null;
let gridLods: AutoLod[] = [];
let instancedLods: InstancedLod[] = [];
let batchedLods: BatchedLod[] = [];
let buildMode = '';
// Main-thread blocking during the last build, measured with the Long Tasks API
// (independent of requestAnimationFrame, which is throttled in hidden tabs).
const blocking = { measuring: false, longestTaskMs: 0, totalMs: 0, supported: false };
const longTaskObserver = PerformanceObserver.supportedEntryTypes.includes('longtask')
  ? new PerformanceObserver((list) => recordLongTasks(list.getEntries()))
  : null;
if (longTaskObserver) {
  longTaskObserver.observe({ type: 'longtask' });
  blocking.supported = true;
}
let buildGeneration = 0;
const pool = new SimplifyWorkerPool();
const originalMaterials = new WeakMap<Mesh, Material | Material[]>();
const debugMaterials = LEVEL_COLORS.map(
  (c) => new MeshStandardMaterial({ color: new Color(c), roughness: 0.6 }),
);
const batchedDebugMaterial = new MeshStandardMaterial({ roughness: 0.6 });
const levelColors = LEVEL_COLORS.map((c) => new Color(c));
const white = new Color('#ffffff');

/** Colors each instance of the BatchedLods by its level (or white with `reset`). */
function colorBatchedLevels(reset = false): void {
  for (const lod of batchedLods) {
    for (let id = 0; id < lod.mesh.instanceCount; id++) {
      const level = lod.getLevelAt(id);
      lod.mesh.setColorAt(
        id,
        reset ? white : (levelColors[Math.min(level, levelColors.length - 1)] as Color),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Loading & building
// ---------------------------------------------------------------------------

/** Loads a .glb, or a .gltf whose external files are resolved relative to `path`. */
async function loadGlb(buffer: ArrayBuffer, name: string, path = ''): Promise<void> {
  setStatus(`Loading ${name} ...`);
  const gltf = await loader.parseAsync(buffer, path);
  modelName = name;
  modelKey = `${name}|${buffer.byteLength}`;
  source = gltf.scene;
  clips = gltf.animations;
  source.traverse((o) => {
    // Copied to the LoD levels by buildLod.
    if (o instanceof Mesh) o.castShadow = o.receiveShadow = true;
  });
  frameCamera(source);
  await rebuild();
}

async function rebuild(): Promise<void> {
  if (!source) return;
  const generation = ++buildGeneration;
  buildAbort?.abort();
  const abort = new AbortController();
  buildAbort = abort;
  setStatus('Building LoD ...');

  const ratios = params.ratios
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0 && n < 1);

  const options = {
    ratios,
    normalWeight: params.normalWeight,
    hysteresis: params.hysteresis,
  };
  const instancing = params.instancing;
  const input =
    instancing === 'copies'
      ? source
      : createInstancedGrid(source, params.grid, gridSpacing(source), instancing);
  const grid = instancing === 'copies' ? '' : `|${instancing}x${params.grid}`;
  const cacheKey = `lod|${modelKey}${grid}|${JSON.stringify(options)}`;
  const cached = params.cacheData ? await loadData(cacheKey).catch(() => undefined) : undefined;
  if (generation !== buildGeneration) return;
  buildMode = cached
    ? `from saved data (${(cached.byteLength / 1e6).toFixed(1)} MB)`
    : params.useWorker
      ? `on worker x${pool.size}`
      : 'on main thread';
  // Start measuring from a fresh task.
  await nextTask();
  blocking.measuring = true;
  blocking.longestTaskMs = 0;
  blocking.totalMs = 0;

  let result: BuildLodResult;
  let imported = false;
  try {
    const saved = cached
      ? await importLod(input, cached, { signal: abort.signal }).catch((error: unknown) => {
          if (abort.signal.aborted) throw error;
          // E.g. data saved by an older version of the library: build again.
          console.warn('Could not read the saved LoD data; building again', error);
          buildMode = params.useWorker ? `on worker x${pool.size}` : 'on main thread';
          return undefined;
        })
      : undefined;
    imported = saved !== undefined;
    result =
      saved ??
      (params.useWorker
        ? await buildLodAsync(input, {
            ...options,
            pool,
            signal: abort.signal,
            onProgress: (done, total) => {
              if (generation === buildGeneration) setStatus(`Building LoD ... ${done}/${total}`);
            },
          })
        : buildLod(input, options));
  } catch (error) {
    // Superseded by a newer build.
    if (abort.signal.aborted) return;
    throw error;
  } finally {
    // A synchronous build is reported once its task has ended.
    await nextTask();
    if (longTaskObserver) recordLongTasks(longTaskObserver.takeRecords());
    blocking.measuring = false;
  }
  if (generation !== buildGeneration) {
    // A newer build was started meanwhile; drop this result.
    disposeLodGeometries(result.root);
    return;
  }

  if (params.cacheData && !imported) {
    void exportLod(result)
      .then((data) => saveData(cacheKey, data))
      .catch((error: unknown) => {
        console.warn('Could not save the LoD data', error);
      });
  }

  disposeLodGeometries(lodRoot);
  lodRoot = result.root;
  buildInput = input;
  buildStats = result.stats;
  console.info('buildLod stats', result.stats);

  layoutGrids();
  applyVisibility();
  applyMaterials();
  updateThresholds();
}

function gridSpacing(object: Object3D): number {
  const size = new Box3().setFromObject(object).getSize(new Vector3());
  return Math.max(size.x, size.z) * 1.3;
}

function layoutGrids(): void {
  if (!source || !lodRoot || !buildInput) return;
  originalGrid.clear();
  lodGrid.clear();
  mixers.original = [];
  mixers.lod = [];

  const spacing = gridSpacing(source);
  const n = params.grid;
  if (buildInput !== source) {
    // Instanced: one object draws the whole grid.
    originalGrid.add(buildInput);
    lodGrid.add(lodRoot);
  }
  for (let i = 0; i < n && buildInput === source; i++) {
    for (let j = 0; j < n; j++) {
      const offset = new Vector3((i - (n - 1) / 2) * spacing, 0, (j - (n - 1) / 2) * spacing);
      const original = cloneHierarchy(source);
      original.position.add(offset);
      originalGrid.add(original);
      mixers.original.push(playFirstClip(original));
      const lod = cloneHierarchy(lodRoot);
      lod.position.add(offset);
      lodGrid.add(lod);
      mixers.lod.push(playFirstClip(lod));
    }
  }

  gridLods = [];
  instancedLods = [];
  batchedLods = [];
  lodGrid.traverse((o) => {
    if (isAutoLod(o)) gridLods.push(o);
    if (isInstancedLod(o)) instancedLods.push(o);
    if (isBatchedLod(o)) batchedLods.push(o);
  });
  applyLodSettings();

  camera.far = Math.max(1000, spacing * n * 20);
  camera.updateProjectionMatrix();
  fitShadows();
}

/** Plays the first animation of the model on a copy of it (also when its meshes are LoDs). */
function playFirstClip(root: Object3D): AnimationMixer {
  const mixer = new AnimationMixer(root);
  const clip = clips.find((c) => c.duration > 0);
  if (clip) mixer.clipAction(clip).play();
  return mixer;
}

/** Poses both grids at `time` (seconds), so that switching between them shows the same pose. */
function animate(time: number): void {
  if (!params.animate || clips.length === 0) return;
  for (const mixer of params.lodEnabled ? mixers.lod : mixers.original) mixer.setTime(time);
}

/** Fits the sun's shadow camera and the ground to the grid of copies. */
function fitShadows(): void {
  const box = new Box3().setFromObject(lodGrid);
  if (box.isEmpty()) return;
  const center = box.getCenter(new Vector3());
  const size = box.getSize(new Vector3());
  const radius = size.length() / 2;
  sun.target.position.copy(center);
  sun.position.copy(center).add(new Vector3(0.5, 1, 0.35).normalize().multiplyScalar(radius * 2));
  const shadowCamera = sun.shadow.camera;
  shadowCamera.left = shadowCamera.bottom = -radius;
  shadowCamera.right = shadowCamera.top = radius;
  shadowCamera.near = radius * 0.5;
  shadowCamera.far = radius * 4;
  shadowCamera.updateProjectionMatrix();
  ground.position.set(center.x, box.min.y, center.z);
  ground.scale.setScalar(Math.max(size.x, size.z) * 3);
}

function applyShadows(): void {
  renderer.shadowMap.enabled = params.shadows;
  sun.visible = sun.castShadow = params.shadows;
  ground.visible = params.shadows;
  // Programs depend on lights and shadows.
  const materials = new Set<Material>(debugMaterials);
  scene.traverse((o) => {
    if (!(o instanceof Mesh)) return;
    const m = o.material as Material | Material[];
    (Array.isArray(m) ? m : [m]).forEach((x) => materials.add(x));
  });
  for (const m of materials) m.needsUpdate = true;
  void precompileFadeShaders();
}

function disposeLodGeometries(root: Object3D | null): void {
  // Only levels > 0 own their geometry; level 0 is the original mesh shared with `source`.
  const disposed = new Set<unknown>();
  root?.traverse((o) => {
    if (isInstancedLod(o) || isBatchedLod(o)) o.dispose();
    if (!isAutoLod(o)) return;
    o.levels.slice(1).forEach((l) => {
      const geometry = (l.object as Mesh).geometry;
      if (!disposed.has(geometry)) {
        geometry.dispose();
        disposed.add(geometry);
      }
    });
  });
}

function frameCamera(object: Object3D): void {
  const box = new Box3().setFromObject(object);
  const size = box.getSize(new Vector3()).length();
  const center = box.getCenter(new Vector3());
  const n = params.grid;
  camera.near = size / 1000;
  camera.position
    .copy(center)
    .add(new Vector3(0.6, 0.5, 1).multiplyScalar(size * Math.max(1, n * 0.6)));
  controls.target.copy(center);
  camera.updateProjectionMatrix();
  controls.update();
}

// ---------------------------------------------------------------------------
// View options
// ---------------------------------------------------------------------------

function applyVisibility(): void {
  originalGrid.visible = !params.lodEnabled;
  lodGrid.visible = params.lodEnabled;
}

function applyLodSettings(): void {
  for (const lod of [...gridLods, ...instancedLods]) lod.fadeDuration = params.fadeDuration;
  for (const lod of instancedLods) lod.frustumCulling = params.cullInstances;
}

function updateThresholds(): void {
  updateLodThresholds(lodGrid, camera, window.innerHeight, params.pixelError);
}

function applyMaterials(): void {
  for (const lod of gridLods) {
    lod.levels.forEach((level, i) => {
      const mesh = level.object as Mesh;
      if (!originalMaterials.has(mesh)) originalMaterials.set(mesh, mesh.material);
      mesh.material = params.colorLevels
        ? (debugMaterials[Math.min(i, debugMaterials.length - 1)] as Material)
        : (originalMaterials.get(mesh) as Material | Material[]);
    });
  }
  for (const lod of instancedLods) {
    lod.levels.forEach((level, i) => {
      if (!originalMaterials.has(level.object)) originalMaterials.set(level.object, level.material);
      level.material = params.colorLevels
        ? (debugMaterials[Math.min(i, debugMaterials.length - 1)] as Material)
        : (originalMaterials.get(level.object) as Material | Material[]);
    });
  }
  // BatchedMesh has one material: levels are colored per instance (see colorBatchedLevels).
  for (const lod of batchedLods) {
    const mesh = lod.mesh as unknown as Mesh;
    if (!originalMaterials.has(mesh)) originalMaterials.set(mesh, mesh.material);
    mesh.material = params.colorLevels
      ? batchedDebugMaterial
      : (originalMaterials.get(mesh) as Material);
    if (!params.colorLevels) colorBatchedLevels(true);
  }
  const setWireframe = (m: Material): void => {
    if ('wireframe' in m) (m as MeshStandardMaterial).wireframe = params.wireframe;
  };
  debugMaterials.forEach(setWireframe);
  scene.traverse((o) => {
    if (o instanceof Mesh && o !== ground) {
      const m = o.material as Material | Material[];
      (Array.isArray(m) ? m : [m]).forEach(setWireframe);
    }
  });
  void precompileFadeShaders();
}

// Cross-fade shaders are compiled up front (not at the first level switch).
const fadeCompile = { variants: 0, materials: 0, shadowMaterials: 0, ms: 0, pending: false };
let fadeCompileGeneration = 0;
async function precompileFadeShaders(): Promise<void> {
  if (!params.precompileFade || !lodRoot) return;
  const generation = ++fadeCompileGeneration;
  fadeCompile.pending = true;
  const start = performance.now();
  // Materials may have been replaced (debug colors): release the clones of the old ones.
  lib.fadeMaterialCache.dispose();
  const { variants, materials, shadowMaterials } = await precompileFade(
    renderer as FadeShaderCompiler,
    scene,
    camera,
  );
  if (generation !== fadeCompileGeneration) return;
  fadeCompile.variants = variants;
  fadeCompile.materials = materials;
  fadeCompile.shadowMaterials = shadowMaterials;
  fadeCompile.ms = performance.now() - start;
  fadeCompile.pending = false;
  console.info(
    `precompiled ${materials} fade materials (${variants} variants) + ${shadowMaterials} shadow materials in ${fadeCompile.ms.toFixed(0)} ms`,
  );
}
function fadeCompileText(): string {
  if (!params.precompileFade) return 'fade materials: compiled on first fade (precompile off)';
  if (fadeCompile.pending) return 'fade materials: precompiling ...';
  const shadow = fadeCompile.shadowMaterials ? ` + ${fadeCompile.shadowMaterials} shadow` : '';
  return `fade materials: ${fadeCompile.materials} (${fadeCompile.variants} variants)${shadow} precompiled in ${fadeCompile.ms.toFixed(0)} ms`;
}

// ---------------------------------------------------------------------------
// HUD
// ---------------------------------------------------------------------------

let statusText = '';
function setStatus(text: string): void {
  statusText = text;
  hud.textContent = text;
}

function updateHud(): void {
  if (!buildStats) {
    hud.textContent = statusText;
    return;
  }
  const s = buildStats;
  const fmt = (n: number): string => n.toLocaleString();
  const copies = params.grid * params.grid;
  const skipped = Object.entries(s.skipped)
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${k}:${v}`)
    .join(' ');

  const distribution = new Array<number>(s.levels.length).fill(0);
  const count = (level: number): void => {
    distribution[level] = (distribution[level] ?? 0) + 1;
  };
  for (const lod of gridLods) count(lod.getCurrentLevel());
  for (const lod of instancedLods) {
    for (let i = 0; i < lod.instanceCount; i++) count(lod.getLevelAt(i));
  }
  for (const lod of batchedLods) {
    for (let id = 0; id < lod.mesh.instanceCount; id++) count(lod.getLevelAt(id));
  }
  const fading =
    gridLods.filter((l) => l.isFading).length +
    instancedLods.reduce((sum, l) => sum + l.fadingCount, 0);
  const culled = instancedLods.reduce((sum, l) => sum + l.culledCount, 0);

  const info = renderer.info.render as { triangles: number; calls?: number; drawCalls?: number };
  hud.textContent = [
    `model: ${modelName}  (x${copies} ${params.instancing === 'copies' ? 'copies' : `instances, ${params.instancing}`})  ${webgpu ? 'WebGPU' : 'WebGL'}`,
    `meshes: ${s.meshes}  lod: ${s.lodMeshes}  skipped: ${skipped || '-'}`,
    `build: ${s.buildTimeMs.toFixed(0)} ms ${buildMode}  (${s.simplifiedGeometries} geometries)`,
    blocking.supported
      ? `main thread blocked: longest ${blocking.longestTaskMs.toFixed(0)} ms, total ${blocking.totalMs.toFixed(0)} ms`
      : 'main thread blocked: (Long Tasks API unavailable)',
    fadeCompileText(),
    '',
    params.instancing === 'copies'
      ? 'triangles per copy at level:'
      : 'triangles (all instances) at level:',
    ...s.levels.map(
      ({ triangles: t }, i) =>
        `  L${i}: ${fmt(t).padStart(11)}  (${((t / s.originalTriangles) * 100).toFixed(1)}%)`,
    ),
    '',
    `rendered: ${fmt(info.triangles)} tris, ${info.calls ?? info.drawCalls ?? 0} calls`,
    `LoD in use: ${distribution.map((c, i) => `L${i}=${c}`).join(' ')}  (fading: ${fading})`,
    ...(instancedLods.length > 0 ? [`instances culled: ${culled}`] : []),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// GUI & events
// ---------------------------------------------------------------------------

const gui = new GUI();
gui.add(params, 'openFile').name('Open .glb ...');
gui.add(params, 'lodEnabled').name('LoD enabled').onChange(applyVisibility);
gui.add(params, 'pixelError', 0.25, 32, 0.25).name('pixel error').onChange(updateThresholds);
gui.add(params, 'fadeDuration', 0, 2, 0.05).name('cross-fade (s)').onChange(applyLodSettings);
gui.add(params, 'cullInstances').name('cull instances (InstancedMesh)').onChange(applyLodSettings);
gui
  .add(params, 'precompileFade')
  .name('precompile fade shaders (next build)')
  .onChange(() => void precompileFadeShaders());
gui.add(params, 'colorLevels').name('color by level').onChange(applyMaterials);
gui.add(params, 'wireframe').onChange(applyMaterials);
gui.add(params, 'shadows').onChange(applyShadows);
gui.add(params, 'autoRotate').name('auto rotate');
gui.add(params, 'animate').name('play animation');
gui.add(params, 'useWorker').name('build in worker');
const requestRebuild = (): void => void rebuild().catch(reportError);
const build = gui.addFolder('Build');
build.add({ rebuild: requestRebuild }, 'rebuild').name('Rebuild');
build.add(params, 'ratios').name('ratios').onFinishChange(requestRebuild);
build.add(params, 'normalWeight', 0, 4, 0.1).name('normal weight').onFinishChange(requestRebuild);
build.add(params, 'hysteresis', 0, 0.5, 0.01).onFinishChange(requestRebuild);
build.add(params, 'grid', 1, 30, 1).name('grid N x N').onFinishChange(requestRebuild);
build
  .add(params, 'instancing', ['copies', 'InstancedMesh', 'BatchedMesh'])
  .name('grid as')
  .onChange(requestRebuild);
gui
  .add({ renderer: webgpu ? 'WebGPU' : 'WebGL' }, 'renderer', ['WebGL', 'WebGPU'])
  .name('renderer (reload)')
  .onChange((value: string) => {
    const url = new URL(location.href);
    if (value === 'WebGPU') url.searchParams.set('renderer', 'webgpu');
    else url.searchParams.delete('renderer');
    location.href = url.href;
  });
build.add(params, 'cacheData').name('save / reuse LoD data');
build
  .add({ clear: () => void clearData().then(() => setStatus('Saved LoD data cleared.')) }, 'clear')
  .name('Clear saved data');

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) void openFile(file);
  fileInput.value = '';
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files[0];
  if (file) void openFile(file);
});
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  updateThresholds();
});

async function openFile(file: File): Promise<void> {
  try {
    await loadGlb(await file.arrayBuffer(), file.name);
  } catch (error) {
    setStatus(`Failed to load ${file.name}: ${String(error)}`);
    console.error(error);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

// Exposed for debugging from the browser console.
Object.assign(window, {
  lodDebug: {
    scene,
    camera,
    renderer,
    params,
    getLods: () => gridLods,
    getInstancedLods: () => instancedLods,
    getBatchedLods: () => batchedLods,
    getStats: () => buildStats,
    getBlocking: () => ({ ...blocking }),
    lib,
    pool,
    rebuild,
    animate,
  },
});

let lastHud = 0;
void renderer.setAnimationLoop((time) => {
  controls.autoRotate = params.autoRotate;
  controls.update();
  animate(time / 1000);
  if (params.colorLevels) colorBatchedLevels();
  renderer.render(scene, camera);
  stats.update();
  if (time - lastHud > 250) {
    updateHud();
    lastHud = time;
  }
});

async function main(): Promise<void> {
  setStatus('Initializing simplifier ...');
  await initSimplifier();
  const url = new URLSearchParams(location.search).get('url');
  if (url) {
    await loadUrl(url);
  } else {
    setStatus('Generating sample model ...');
    await loadGlb(await createSampleGlb(), 'sample (generated)');
  }
}

main().catch((error: unknown) => {
  setStatus(`Error: ${String(error)}`);
  console.error(error);
});

/** Resolves in a new macrotask (MessageChannel is not throttled in hidden tabs). */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => resolve();
    channel.port2.postMessage(null);
  });
}

function recordLongTasks(entries: PerformanceEntryList): void {
  if (!blocking.measuring) return;
  for (const entry of entries) {
    blocking.longestTaskMs = Math.max(blocking.longestTaskMs, entry.duration);
    blocking.totalMs += entry.duration;
  }
}

function reportError(error: unknown): void {
  setStatus(`Error: ${String(error)}`);
  console.error(error);
}

/** Loads a .glb or .gltf (with external files next to it) from a URL (`?url=`). */
async function loadUrl(url: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}: ${url}`);
  const path = new URL('./', new URL(url, location.href)).href;
  await loadGlb(await response.arrayBuffer(), url.split('/').pop() ?? url, path);
}
