import {
  ACESFilmicToneMapping,
  Box3,
  Color,
  DirectionalLight,
  Fog,
  HemisphereLight,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three';
import type { Material, Object3D } from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import GUI from 'three/addons/libs/lil-gui.module.min.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import Stats from 'three/addons/libs/stats.module.js';
import * as lib from '../../src/index.js';
import {
  buildHlod,
  exportHlod,
  importHlod,
  precompileFade,
  SimplifyWorkerPool,
  type FadeShaderCompiler,
  type Hlod,
  type HlodBuildStats,
} from '../../src/index.js';
import { clearData, loadData, saveData } from '../shared/dataCache.js';
import { createCity } from './cityScene.js';

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const params = {
  hlodEnabled: true,
  pixelError: 2,
  fadeDuration: 0.25,
  precompileFade: true,
  shadows: false,
  colorByDepth: false,
  wireframe: false,
  autoRotate: false,
  citySize: 40,
  maxMeshesPerLeaf: 16,
  proxyErrorRatio: 0.01,
  proxyVertexColors: true,
  bakeTextures: true,
  textureAtlas: true,
  textureDetail: true,
  textureTolerance: 0.02,
  texturedCity: true,
  cacheData: true,
  openFile: () => fileInput.click(),
};

const DEPTH_COLORS = [
  '#e6194b',
  '#f58231',
  '#ffe119',
  '#bfef45',
  '#3cb44b',
  '#42d4f4',
  '#4363d8',
  '#911eb4',
  '#f032e6',
  '#a9a9a9',
  '#9a6324',
  '#800000',
];

const hud = document.getElementById('hud') as HTMLDivElement;
const hudBody = document.getElementById('hud-body') as HTMLDivElement;
const hudToggle = document.getElementById('hud-toggle') as HTMLButtonElement;
// The statistics are tall: start collapsed when the view is small (e.g. embedded in the docs).
let hudCollapsed = innerHeight < 700 || innerWidth < 900;
const fileInput = document.getElementById('file') as HTMLInputElement;

// `?renderer=webgpu` renders with WebGPURenderer (cross-fades and atlases through `enableWebGPU`).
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
scene.background = new Color('#9fb8cc');
scene.fog = new Fog('#9fb8cc', 400, 1500);
scene.add(new HemisphereLight('#ffffff', '#5a6b4a', 1.6));
const sun = new DirectionalLight('#ffffff', 2);
sun.position.set(1, 2, 0.5);
scene.add(sun);

const ground = new Mesh(
  new PlaneGeometry(4000, 4000).rotateX(-Math.PI / 2),
  new MeshStandardMaterial({ color: '#7d8c6a', roughness: 1 }),
);
ground.position.y = -0.01;
ground.receiveShadow = true;
scene.add(ground);
sun.shadow.mapSize.set(4096, 4096);

const camera = new PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.5, 4000);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

const stats = new Stats();
document.body.appendChild(stats.dom);

const loader = new GLTFLoader()
  .setDRACOLoader(
    new DRACOLoader().setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/'),
  )
  .setMeshoptDecoder(MeshoptDecoder);

const pool = new SimplifyWorkerPool();
let source: Object3D | null = null;
let sourceName = '';
/** Identifies the source in the HLOD data cache. */
let sourceKey = '';
let buildMode = '';
/** Aborts the build in progress when a newer one starts. */
let buildAbort: AbortController | null = null;
let hlod: Hlod | null = null;
let buildStats: HlodBuildStats | null = null;
let buildGeneration = 0;
let status = '';

// Main-thread blocking during the last build (Long Tasks API, independent of rAF throttling).
const blocking = { measuring: false, longestTaskMs: 0, totalMs: 0 };
const longTaskObserver = PerformanceObserver.supportedEntryTypes.includes('longtask')
  ? new PerformanceObserver((list) => recordLongTasks(list.getEntries()))
  : null;
longTaskObserver?.observe({ type: 'longtask' });

// ---------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------

async function rebuild(): Promise<void> {
  if (!source) return;
  const generation = ++buildGeneration;
  buildAbort?.abort();
  const abort = new AbortController();
  buildAbort = abort;
  status = 'Building HLOD ...';
  const options = {
    maxMeshesPerLeaf: params.maxMeshesPerLeaf,
    proxyErrorRatio: params.proxyErrorRatio,
    proxyVertexColors: params.proxyVertexColors,
    bakeTextures: params.bakeTextures,
    textureAtlas: params.textureAtlas,
    textureDetailTolerance: params.textureDetail ? params.textureTolerance : Infinity,
  };
  const cacheKey = `hlod|${sourceKey}|${JSON.stringify(options)}`;
  const cached = params.cacheData ? await loadData(cacheKey).catch(() => undefined) : undefined;
  if (generation !== buildGeneration) return;
  buildMode = cached
    ? `from saved data (${(cached.byteLength / 1e6).toFixed(1)} MB)`
    : `on worker x${pool.size}`;
  await nextTask();
  blocking.measuring = true;
  blocking.longestTaskMs = 0;
  blocking.totalMs = 0;

  let result: Awaited<ReturnType<typeof buildHlod>>;
  let imported = false;
  try {
    const saved = cached
      ? await importHlod(source, cached, { pool, signal: abort.signal }).catch((error: unknown) => {
          if (abort.signal.aborted) throw error;
          // E.g. data saved by an older version of the library: build again.
          console.warn('Could not read the saved HLOD data; building again', error);
          buildMode = `on worker x${pool.size}`;
          return undefined;
        })
      : undefined;
    imported = saved !== undefined;
    result =
      saved ??
      (await buildHlod(source, {
        ...options,
        pool,
        signal: abort.signal,
        onProgress: (done, total) => {
          if (generation === buildGeneration) status = `Building HLOD ... ${done}/${total} proxies`;
        },
      }));
  } catch (error) {
    // Superseded by a newer build.
    if (abort.signal.aborted) return;
    throw error;
  } finally {
    await nextTask();
    if (longTaskObserver) recordLongTasks(longTaskObserver.takeRecords());
    blocking.measuring = false;
  }
  if (generation !== buildGeneration) {
    disposeHlod(result.hlod);
    return;
  }

  if (params.cacheData && !imported) {
    void exportHlod(result.hlod)
      .then((data) => saveData(cacheKey, data))
      .catch((error: unknown) => {
        console.warn('Could not save the HLOD data', error);
      });
  }

  if (hlod) {
    scene.remove(hlod);
    disposeHlod(hlod);
  }
  hlod = result.hlod;
  buildStats = result.stats;
  status = '';
  console.info('buildHlod stats', result.stats);
  scene.add(hlod);
  applyMaterials();
}

function disposeHlod(target: Hlod): void {
  // Disposes proxy geometries and fade materials; originals share geometry with `source`.
  target.dispose();
}

function loadCity(): void {
  source = createCity(params.citySize, { textured: params.texturedCity });
  sourceName = `generated city ${params.citySize}x${params.citySize}`;
  sourceKey = `city|${params.citySize}|${params.texturedCity}`;
  enableShadowCasting(source);
  fitSunShadow(params.citySize * 6);
  frameCamera(params.citySize * 6);
}

/** Loads a .glb, or a .gltf whose external files are resolved relative to `path`. */
async function loadGlb(buffer: ArrayBuffer, name: string, path = ''): Promise<void> {
  status = `Loading ${name} ...`;
  const gltf = await loader.parseAsync(buffer, path);
  source = gltf.scene;
  sourceName = name;
  sourceKey = `${name}|${buffer.byteLength}`;
  const size = new Box3().setFromObject(source).getSize(new Vector3());
  enableShadowCasting(source);
  fitSunShadow(Math.max(size.x, size.z, 1));
  frameCamera(Math.max(size.x, size.z, 1));
  await rebuild();
}

function frameCamera(extent: number): void {
  camera.position.set(-extent * 0.45, extent * 0.06, -extent * 0.45);
  controls.target.set(extent * 0.1, 0, extent * 0.1);
  camera.far = Math.max(4000, extent * 4);
  camera.updateProjectionMatrix();
  controls.update();
}

// ---------------------------------------------------------------------------
// View options
// ---------------------------------------------------------------------------

const depthMaterials = DEPTH_COLORS.map(
  (c) => new MeshStandardMaterial({ color: new Color(c), roughness: 0.8 }),
);
const originalDebugMaterial = new MeshStandardMaterial({ color: '#ffffff', roughness: 0.8 });
const originalMaterials = new WeakMap<Mesh, Material | Material[]>();

function applyMaterials(): void {
  if (!hlod) return;
  for (const node of hlod.nodes) {
    const debug = depthMaterials[node.depth % depthMaterials.length] as Material;
    for (const proxy of [node.proxy, node.bakedProxy]) {
      if (proxy)
        proxy.material = params.colorByDepth ? hlod.materials.map(() => debug) : hlod.materials;
    }
    for (const mesh of node.originals) {
      if (!originalMaterials.has(mesh)) originalMaterials.set(mesh, mesh.material);
      mesh.material = params.colorByDepth
        ? originalDebugMaterial
        : (originalMaterials.get(mesh) as Material | Material[]);
    }
  }
  const all = new Set<Material>([...hlod.materials, ...depthMaterials, originalDebugMaterial]);
  for (const m of all) (m as MeshStandardMaterial).wireframe = params.wireframe;
  void precompileFadeShaders();
}

// Cross-fade shaders are compiled up front (not at the first level switch).
const fadeCompile = { variants: 0, materials: 0, shadowMaterials: 0, ms: 0, pending: false };
let fadeCompileGeneration = 0;
async function precompileFadeShaders(): Promise<void> {
  if (!params.precompileFade || !hlod) return;
  const generation = ++fadeCompileGeneration;
  fadeCompile.pending = true;
  const start = performance.now();
  // Materials may have changed (debug colors, wireframe): drop clones made from old state.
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

// Shadows from the sun (fading meshes dither their shadows too).
function enableShadowCasting(root: Object3D): void {
  root.traverse((o) => {
    if (o instanceof Mesh) o.castShadow = o.receiveShadow = true;
  });
}

function fitSunShadow(extent: number): void {
  const camera = sun.shadow.camera;
  camera.left = camera.bottom = -extent * 0.75;
  camera.right = camera.top = extent * 0.75;
  camera.near = 1;
  camera.far = extent * 4;
  camera.updateProjectionMatrix();
  sun.position
    .set(1, 2, 0.5)
    .normalize()
    .multiplyScalar(extent * 1.5);
}

function applyShadows(): void {
  renderer.shadowMap.enabled = params.shadows;
  sun.castShadow = params.shadows;
  // Programs depend on whether shadows are enabled.
  scene.traverse((o) => {
    if (!(o instanceof Mesh)) return;
    const m = o.material as Material | Material[];
    (Array.isArray(m) ? m : [m]).forEach((x) => (x.needsUpdate = true));
  });
  void precompileFadeShaders();
}

// ---------------------------------------------------------------------------
// HUD
// ---------------------------------------------------------------------------

function applyHudCollapsed(): void {
  hud.classList.toggle('collapsed', hudCollapsed);
  hudToggle.textContent = hudCollapsed ? '▸ show stats' : '▾ hide stats';
}
applyHudCollapsed();
hudToggle.addEventListener('click', () => {
  hudCollapsed = !hudCollapsed;
  applyHudCollapsed();
  updateHud();
});

function updateHud(): void {
  const lines: string[] = [];
  lines.push(`scene: ${sourceName}`);
  if (status) lines.push(status);
  if (buildStats && hlod) {
    const s = buildStats;
    const fmt = (n: number): string => n.toLocaleString();
    lines.push(
      `meshes: ${fmt(s.meshes)} (skipped ${s.skippedMeshes})  nodes: ${s.nodes}  leaves: ${s.leaves}  depth: ${s.depth}`,
      `build: ${(s.buildTimeMs / 1000).toFixed(2)} s ${buildMode}  (merge prep on main: ${s.mergeTimeMs.toFixed(0)} ms, locked border vertices: ${fmt(s.lockedBorderVertices)})`,
      `main thread blocked: longest ${blocking.longestTaskMs.toFixed(0)} ms, total ${blocking.totalMs.toFixed(0)} ms`,
      fadeCompileText(),
      `original: ${fmt(s.originalTriangles)} tris, ${fmt(s.meshes)} draw calls  (baked materials: ${s.bakedMaterials}, textured: ${s.bakedTexturedMaterials}, texture-limited nodes: ${s.textureLimitedNodes})`,
      `texture atlas: ${s.atlasTextures ? `${s.atlasTextures} maps, ${s.atlasTileSize}² tiles` : 'none'}`,
      'proxies per depth (whole scene)   calls: baked / atlas / textured',
      ...s.trianglesPerDepth.map(
        (t, d) =>
          `  d${String(d).padEnd(2)} ${fmt(t).padStart(10)} tris  ${String(s.drawCallsPerDepth[d] ?? 0).padStart(5)} / ${String(s.atlasDrawCallsPerDepth[d] ?? 0).padStart(5)} / ${String(s.texturedDrawCallsPerDepth[d] ?? 0).padStart(5)}`,
      ),
      '',
    );
    const sel = hlod.selection;
    const info = renderer.info.render as { triangles: number; calls?: number; drawCalls?: number };
    lines.push(
      `rendered: ${fmt(info.triangles)} tris, ${info.calls ?? info.drawCalls ?? 0} calls  (${webgpu ? 'WebGPU' : 'WebGL'})`,
      `selected: ${sel.originals} originals, proxies ${
        sel.proxiesPerDepth
          .map((c, d) => (c ? `d${d}=${c}` : ''))
          .filter(Boolean)
          .join(' ') || '-'
      } (baked ${sel.bakedProxies}, atlas ${sel.atlasProxies}), culled nodes ${sel.culledNodes}, fading ${sel.fading}`,
    );
  }
  // Collapsed: only the status and what is drawn now.
  const shown = hudCollapsed
    ? lines.filter((line) => (status && line === status) || line.startsWith('rendered:'))
    : lines;
  hudBody.textContent = shown.join('\n');
}

// ---------------------------------------------------------------------------
// GUI & events
// ---------------------------------------------------------------------------

const requestRebuild = (): void => void rebuild().catch(reportError);
const gui = new GUI();
gui.add(params, 'openFile').name('Open .glb ...');
gui.add(params, 'hlodEnabled').name('HLOD enabled');
gui.add(params, 'pixelError', 0.25, 64, 0.25).name('pixel error');
gui.add(params, 'fadeDuration', 0, 2, 0.05).name('cross-fade (s)');
gui
  .add(params, 'precompileFade')
  .name('precompile fade shaders (next build)')
  .onChange(() => void precompileFadeShaders());
gui.add(params, 'colorByDepth').name('color by depth').onChange(applyMaterials);
gui.add(params, 'wireframe').onChange(applyMaterials);
gui.add(params, 'shadows').onChange(applyShadows);
gui.add(params, 'autoRotate').name('auto rotate');
gui
  .add({ renderer: webgpu ? 'WebGPU' : 'WebGL' }, 'renderer', ['WebGL', 'WebGPU'])
  .name('renderer (reload)')
  .onChange((value: string) => {
    const url = new URL(location.href);
    if (value === 'WebGPU') url.searchParams.set('renderer', 'webgpu');
    else url.searchParams.delete('renderer');
    location.href = url.href;
  });
const build = gui.addFolder('Build');
build.add({ rebuild: requestRebuild }, 'rebuild').name('Rebuild');
build.add(params, 'cacheData').name('save / reuse HLOD data');
build
  .add({ clear: () => void clearData().then(() => (status = 'Saved HLOD data cleared.')) }, 'clear')
  .name('Clear saved data');
build.add(params, 'proxyVertexColors').name('proxy vertex colors').onChange(requestRebuild);
build.add(params, 'bakeTextures').name('bake textures (avg color)').onChange(requestRebuild);
build.add(params, 'textureAtlas').name('texture atlas').onChange(requestRebuild);
build.add(params, 'textureDetail').name('texture detail in error').onChange(requestRebuild);
build
  .add(params, 'textureTolerance', 0.005, 0.5, 0.005)
  .name('texture contrast tol.')
  .onFinishChange(requestRebuild);
build
  .add(params, 'texturedCity')
  .name('textured facades')
  .onChange(() => {
    loadCity();
    requestRebuild();
  });
build
  .add(params, 'citySize', 5, 100, 1)
  .name('city N x N')
  .onFinishChange(() => {
    loadCity();
    requestRebuild();
  });
build
  .add(params, 'maxMeshesPerLeaf', 1, 128, 1)
  .name('meshes per leaf')
  .onFinishChange(requestRebuild);
build
  .add(params, 'proxyErrorRatio', 0.001, 0.1, 0.001)
  .name('proxy error / radius')
  .onFinishChange(requestRebuild);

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
});

async function openFile(file: File): Promise<void> {
  try {
    await loadGlb(await file.arrayBuffer(), file.name);
  } catch (error) {
    reportError(error);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

Object.assign(window, {
  hlodDebug: {
    scene,
    camera,
    controls,
    renderer,
    params,
    lib,
    pool,
    rebuild,
    loadCity,
    getHlod: () => hlod,
    getSource: () => source,
    getStats: () => buildStats,
    getBlocking: () => ({ ...blocking }),
  },
});

let lastHud = 0;
void renderer.setAnimationLoop((time) => {
  controls.autoRotate = params.autoRotate;
  controls.update();
  if (hlod) {
    hlod.enabled = params.hlodEnabled;
    hlod.pixelError = params.pixelError;
    hlod.fadeDuration = params.fadeDuration;
    hlod.update(camera, window.innerHeight, time / 1000);
  }
  renderer.render(scene, camera);
  stats.update();
  if (time - lastHud > 250) {
    updateHud();
    lastHud = time;
  }
});

const startUrl = new URLSearchParams(location.search).get('url');
if (startUrl) {
  loadUrl(startUrl).catch(reportError);
} else {
  loadCity();
  requestRebuild();
}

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
  status = `Error: ${String(error)}`;
  console.error(error);
}

/** Loads a .glb or .gltf (with external files next to it) from a URL (`?url=`). */
async function loadUrl(url: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}: ${url}`);
  const path = new URL('./', new URL(url, location.href)).href;
  await loadGlb(await response.arrayBuffer(), url.split('/').pop() ?? url, path);
}
