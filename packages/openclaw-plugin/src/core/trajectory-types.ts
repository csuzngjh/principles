/**
 * Trajectory domain type surface for the plugin.
 *
 * SINGLE HOME since PRI-774: all trajectory types live in
 * `@principles/core/trajectory-types` (principles-core/src/trajectory-types.ts).
 * This file is a compatibility re-export shim for existing plugin importers —
 * do NOT add new type definitions here.
 */

export type {
  AssistantTurnRecord,
  EvolutionEventInput,
  EvolutionEventRecord,
  EvolutionTaskFilters,
  EvolutionTaskInput,
  EvolutionTaskInputV2,
  EvolutionTaskRecord,
  RuleHostContextResult,
  RuleHostContextRow,
  RuleHostEvidenceRow,
  SignalConfirmationInput,
  SignalConfirmationRow,
  SignalConfirmationStatus,
  TrajectoryAssistantTurnInput,
  TrajectoryDatabaseOptions,
  TrajectoryGateBlockInput,
  TrajectoryPainEventInput,
  TrajectorySessionInput,
  TrajectoryTaskOutcomeInput,
  TrajectoryToolCallInput,
  TrajectoryUserTurnInput,
  TaskKind,
  TaskPriority,
} from '@principles/core/trajectory-types';
