// Public API. Everything else under src/ is internal and may change without notice.

// Mesh LoD
export {
  AutoLod,
  distanceFactor,
  isAutoLod,
  updateLodThresholds,
  type ScreenSpaceErrorParams,
} from './lod/AutoLod.js';
export {
  buildLod,
  buildLodAsync,
  type BuildLodAsyncOptions,
  type BuildLodOptions,
  type BuildLodResult,
  type BuildLodStats,
  type SkipReason,
} from './lod/buildLod.js';
export {
  exportLod,
  importLod,
  type ExportLodOptions,
  type ImportLodOptions,
} from './lod/lodData.js';
export { InstancedLod, isInstancedLod, type InstancedLodLevel } from './lod/InstancedLod.js';
export { BatchedLod, isBatchedLod, type BatchedLodGeometry } from './lod/BatchedLod.js';

// HLOD
export { Hlod, isHlod, type HlodNode, type HlodSelection } from './hlod/Hlod.js';
export {
  buildHlod,
  type BuildHlodOptions,
  type HlodBuildResult,
  type HlodBuildStats,
} from './hlod/buildHlod.js';
export {
  exportHlod,
  importHlod,
  type HlodDataOptions,
  type ImportHlodOptions,
} from './hlod/hlodData.js';

// Simplification
export { initSimplifier, type CoreSimplifyOptions } from './simplify/simplifyCore.js';
export type { PrepareOptions } from './simplify/prepareCore.js';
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
export {
  FadeMaterialCache,
  fadeMaterialCache,
  type FadeMode,
  type FadeSpec,
  type NodeFadeApplier,
} from './render/crossFade.js';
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
