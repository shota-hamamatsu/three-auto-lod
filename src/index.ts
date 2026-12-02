export { countGeometryTriangles, countTriangles } from './utils/countTriangles.js';
export {
  initSimplifier,
  simplifyArrays,
  type CoreSimplifyOptions,
  type RawLevel,
  type SimplifyInput,
  type SimplifyRange,
} from './simplify/simplifyCore.js';
export {
  isSimplifiable,
  levelFromRaw,
  prepareGeometry,
  simplifyGeometry,
  simplifyPrepared,
  type PreparedGeometry,
  type PreparedRange,
  type SimplifiedLevel,
  type SimplifyOptions,
} from './simplify/simplifyGeometry.js';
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
  SimplifyWorkerPool,
  createSimplifyWorker,
  type SimplifyWorkerPoolOptions,
  type WorkerLike,
} from './worker/SimplifyWorkerPool.js';
