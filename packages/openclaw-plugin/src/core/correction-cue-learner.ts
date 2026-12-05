// Compatibility facade: Prompt, detection, and optimization share one store/cache.
export {
  CorrectionCueLearner,
  loadCorrectionKeywordStore,
  saveCorrectionKeywordStore,
  _resetCorrectionCueCache,
  _resetCorrectionCueLearnerInstance,
} from '@principles/host-runtime';
