/**
 * Public subpath entry for `@principles/core/runtime/internalization/rule-policy-facts`.
 *
 * The minimum surface host-runtime's Fact_Assembler consumes
 * (SPEC-PD-RULE-POLICY-001 Requirement 7.3-7.6): the command classifier used to
 * recompute command classes of history rows, and the types of the fact values it
 * returns. `FACT_CATALOG`, the catalog helpers and the expression evaluator stay
 * core-internal.
 */
export { classifyCommand } from '../command-class.js';
export type { CommandClass } from '../command-class.js';
export type { FactId, FactValue } from './fact-catalog.js';
export type { HistoryRow } from './rule-expression.js';
export {
  SPIRAL_RISK_DEFAULTS,
  computeSessionSpiralRisk,
  type SpiralRiskActivitySample,
  type SpiralRiskConfig,
  type SpiralRiskDiagnostics,
  type SpiralRiskInput,
  type SpiralRiskResult,
  type SpiralRiskUnknown,
} from './spiral-risk.js';
