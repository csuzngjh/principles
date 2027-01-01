/**
 * Lab-only contracts for PD baseline / simulation tooling (narrowed out of the
 * product ./runtime barrel by PRI-1379).
 *
 * These symbols exist for the pd-cli lab commands and their runner services
 * (synthetic baseline, pain-flood simulation, proven-channel baseline). They
 * are NOT product runtime API: product code must keep importing product
 * contracts from ./runtime. Every symbol here carries an admission record in
 * export-admissions.json with its production consumers.
 */

export {
  computeOverallStatus,
  boundedEvidence,
  truncateReason,
  makeDeterministicDiagnosticianOutput,
  recommendNextIssue,
} from './synthetic-baseline.js';

export type {
  SyntheticBaselineSummary,
  SyntheticBaselineStage,
  SyntheticBaselineStageName,
  SyntheticBaselineFailStage,
} from './synthetic-baseline.js';

export {
  runPromptFixture,
  runRuleHostFixture,
  runDeferArchiveFixture,
  computeProvenChannelStatus,
  generateContinuityMatrix,
  recommendProvenChannelNextIssue,
  isMvpChannel,
  parseChannels,
} from './proven-channel-baseline.js';

export type {
  MvpChannel,
  ChannelFixtureResult,
  ProvenChannelBaselineSummary,
} from './proven-channel-baseline.js';

export {
  computeFloodStatus,
  computeFloodTotals,
  formatContextBudgetSummary,
  recommendFloodNextIssue,
  boundedFloodEvidence,
  maxEvidencePreviewLength,
  FLOOD_SCENARIO_EXPECTATIONS,
  computeMaxAllowedTasks,
} from './pain-flood-simulation.js';

export type {
  PainFloodSimulationSummary,
  PainFloodStage,
  PainFloodScenarioName,
} from './pain-flood-simulation.js';
