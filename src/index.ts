// Public API. Everything else under src/ is internal and may change without notice.

// Mesh LoD
export { AutoLod, isAutoLod } from './lod/AutoLod.js';
export {
  distanceFactor,
  updateLodThresholds,
  type ScreenSpaceErrorParams,
} from './lod/screenSpaceError.js';
export {
  buildLod,
  buildLodAsync,
  type BuildLodAsyncOptions,
  type BuildLodOptions,
  type BuildLodResult,
  type BuildLodStats,
} from './lod/buildLod.js';
export type { SkipReason } from './utils/skipReason.js';
export {
  exportLod,
  importLod,
  type ExportLodOptions,
  type ImportLodOptions,
} from './lod/lodData.js';
export { InstancedLod, isInstancedLod, type InstancedLodLevel } from './lod/InstancedLod.js';
export { BatchedLod, isBatchedLod, type BatchedLodGeometry } from './lod/BatchedLod.js';

// HLOD
export {
  Hlod,
  isHlod,
  type HlodNode,
  type HlodProxy,
  type HlodProxyKind,
  type HlodSelection,
  type HlodSelectionDepth,
} from './hlod/Hlod.js';
export {
  buildHlod,
  type BuildHlodOptions,
  type BuildHlodResult,
  type BuildHlodStats,
  type HlodDepthStats,
} from './hlod/buildHlod.js';
export {
  exportHlod,
  importHlod,
  type ExportHlodOptions,
  type ImportHlodOptions,
} from './hlod/hlodData.js';

// Simplification
export { initSimplifier } from './simplify/simplifyCore.js';
export {
  isSimplifiable,
  simplifyGeometry,
  type SimplifiedLevel,
  type SimplifyOptions,
} from './simplify/simplifyGeometry.js';
export {
  SimplifyWorkerPool,
  createSimplifyWorker,
  type SimplifyWorkerPoolOptions,
  type WorkerLike,
} from './worker/SimplifyWorkerPool.js';

// Cross-fading
export { fadeMaterialCache, type FadeMaterialCache } from './render/crossFade.js';
export { FadeController, fadeClock } from './render/FadeController.js';
export {
  isFadeSource,
  precompileFade,
  type FadeShaderCompiler,
  type FadeSource,
  type PrecompileFadeResult,
} from './render/precompileFade.js';

// Utilities
export { countGeometryTriangles, countTriangles } from './utils/countTriangles.js';
