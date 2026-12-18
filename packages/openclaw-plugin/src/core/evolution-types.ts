/**
 * Evolution domain type surface for the plugin.
 *
 * Canonical definitions live in @principles/core/runtime (evolution/).
 * This file keeps the plugin-facing backward-compatible aliases.
 *
 * NOTE: Principle → EvolutionPrinciple, PrincipleStatus → EvolutionPrincipleStatus
 *       to avoid collision with runtime/types/principle-schema.ts Principle.
 *       Backward-compatible aliases are provided below.
 *
 * PRI-770: the Evolution Points/Tier re-exports (tiers, scorecards, storage /
 * config contracts) and the V2 queue item types were removed — their
 * subsystems were retired (PRI-737) and no consumer remained.
 */

export {
  isCompleteDetectorMetadata,
} from '@principles/core/runtime';

export type {
  EvolutionPrincipleStatus,
  PrincipleEvaluatorLevel,
  Evaluability,
  PrincipleDetectorSpec,
  EvolutionPrinciple,
  EvolutionPrincipleSuggestedRule,
  EvolutionPrincipleValueMetricsSnapshot,
  EvolutionLoopEventType,
  EvolutionPainDetectedData,
  CandidateCreatedData,
  PrinciplePromotedData,
  PrincipleDeprecatedData,
  PrincipleRolledBackData,
  CircuitBreakerOpenedData,
  LegacyImportData,
  EvolutionLoopEvent,
} from '@principles/core/runtime';
