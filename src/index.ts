export { countGeometryTriangles, countTriangles } from './utils/countTriangles.js';
export {
  compactIndices,
  initSimplifier,
  simplifyArrays,
  type CoreSimplifyOptions,
  type RawLevel,
  type SimplifyInput,
  type SimplifyRange,
} from './simplify/simplifyCore.js';
export {
  compactVertices,
  prepareArrays,
  rawAttributesOf,
  type CompactedMesh,
  type PreparedArrays,
  type PreparedRange,
  type PrepareOptions,
  type RawAttribute,
  type RawGeometry,
  type TypedArray,
  type WeldedAttribute,
} from './simplify/prepareCore.js';
export {
  createLevelGeometry,
  createWeldedSource,
  isSimplifiable,
  levelFromRaw,
  prepareGeometry,
  simplifyGeometry,
  simplifyPrepared,
  toRawGeometry,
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
  buildLodAsync,
  type BuildLodAsyncOptions,
  type BuildLodOptions,
  type BuildLodResult,
  type BuildLodStats,
  type SkipReason,
} from './lod/buildLod.js';
export type { PreparedLevels } from './worker/protocol.js';
export {
  SimplifyWorkerPool,
  createSimplifyWorker,
  type SimplifyWorkerPoolOptions,
  type WorkerLike,
} from './worker/SimplifyWorkerPool.js';
export { Hlod, isHlod, type HlodNode, type HlodSelection } from './hlod/Hlod.js';
export {
  buildHlod,
  type BuildHlodOptions,
  type HlodBuildResult,
  type HlodBuildStats,
} from './hlod/buildHlod.js';
export {
  MaterialTable,
  materialRank,
  mergeMeshes,
  type MergeItem,
  type MergeOptions,
  type VertexColorBake,
} from './hlod/mergeMeshes.js';
export {
  analyzeTexture,
  averageTextureColor,
  bakedColorOf,
  canBakeMaterial,
  textureDetailError,
  textureDetailSize,
  uvWorldScale,
  type TextureAnalysis,
} from './hlod/bakeMaterial.js';
export {
  FADE_STEPS,
  FADE_UNIFORM,
  FadeMaterialCache,
  FadeMaterials,
  copyShadowState,
  fadeLevel,
  fadeMaterialCache,
  injectFade,
  shadowVariantOf,
  type FadeMode,
  type ShadowKind,
} from './render/crossFade.js';
export { FadeController, fadeClock } from './render/FadeController.js';
export {
  isFadeSource,
  precompileFade,
  type FadeShaderCompiler,
  type FadeSource,
  type PrecompileFadeResult,
} from './render/precompileFade.js';
