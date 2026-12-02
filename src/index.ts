export { countGeometryTriangles, countTriangles } from './utils/countTriangles.js';
export {
  initSimplifier,
  isSimplifiable,
  prepareGeometry,
  simplifyGeometry,
  simplifyPrepared,
  type PreparedGeometry,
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
  type BuildLodOptions,
  type BuildLodResult,
  type BuildLodStats,
  type SkipReason,
} from './lod/buildLod.js';
