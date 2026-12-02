/**
 * Prompt-injection budget status and its wire-contract guards.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

// PRI-908: the injection-budget forecast shape has one authority in shared/, too.
import type {
  PromptBudgetCapacitySourceWire,
  PromptBudgetCapacityStatusWire,
  PromptBudgetFallbackReasonWire,
  PromptInjectionBudgetStatus,
  PromptInjectionPerHostForecast,
  PromptProductionRotationName,
} from '../../../shared/prompt-injection-contract.js';
import { isObject, isString } from './primitives.js';

export type { PromptInjectionBudgetStatus };

const PROMPT_BUDGET_FALLBACK_REASONS: ReadonlySet<string> = new Set([
  'host_capacity_absent',
  'host_capacity_source_untrusted',
  'host_capacity_invalid_value',
  'catalog_unavailable',
  'model_identity_absent',
  'catalog_no_exact_match',
  'catalog_no_match_for_model_id',
  'catalog_ambiguous_model_id',
  'catalog_provider_absent',
  'catalog_metadata_invalid',
  // PRI-1017: console-side bounded code — a runtime observation exists but
  // is too old to be presented as the current budget.
  'runtime_budget_observation_stale',
]);

export function isPromptBudgetFallbackReason(value: unknown): value is PromptBudgetFallbackReasonWire {
  return isString(value) && PROMPT_BUDGET_FALLBACK_REASONS.has(value);
}

export function isPromptBudgetCapacitySource(value: unknown): value is PromptBudgetCapacitySourceWire {
  return value === 'operator_declared' || value === 'host_effective_window' || value === 'pi_catalog_exact' || value === 'pi_catalog_model_id' || value === 'legacy_fallback';
}

export function isPromptBudgetCapacityStatus(value: unknown): value is PromptBudgetCapacityStatusWire {
  return value === 'confirmed' || value === 'unknown';
}

// PRI-1137 final review (P1-1): three-state rotation truth — absent behaves
// as 'unknown', never as FIFO.
export function isPromptProductionRotation(value: unknown): value is PromptProductionRotationName {
  return value === 'rotates' || value === 'does_not_rotate' || value === 'unknown';
}

export function validatePromptInjectionBudgetStatus(v: unknown): PromptInjectionBudgetStatus | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'budget') || !Object.hasOwn(v, 'usedChars') || !Object.hasOwn(v, 'truncated')) return null;
  const { budget, usedChars, truncated } = v;
  if (
    typeof budget !== 'number' || !Number.isInteger(budget) || budget <= 0 ||
    typeof usedChars !== 'number' || !Number.isInteger(usedChars) || usedChars < 0 ||
    typeof truncated !== 'boolean'
  ) {
    return null;
  }
  const result: PromptInjectionBudgetStatus = { budget, usedChars, truncated };
  // PR-1894: these are optional so a pre-PR-1894 server payload still
  // validates (backward compatibility). A present-but-invalid value is
  // DROPPED, never propagated (rc-1/rc-2): the UI then falls back to
  // policy-agnostic copy rather than rendering an unverified policy claim.
  // Final review P1-1: the boolean became a three-state string; absent
  // behaves as 'unknown' (never FIFO).
  if (Object.hasOwn(v, 'productionRotation') && isPromptProductionRotation(v.productionRotation)) {
    result.productionRotation = v.productionRotation;
  }
  if (Object.hasOwn(v, 'eligibleCount') && typeof v.eligibleCount === 'number' && Number.isInteger(v.eligibleCount) && v.eligibleCount >= 0) {
    result.eligibleCount = v.eligibleCount;
  }
  // PD_PROMPT_CAPACITY_V1 (R-A1/R-A2/R-A3): additive optional fields, same
  // drop-on-invalid rule. capacityStatus drives the 未确认 badge; without it
  // the payload behaves as 'confirmed' (pre-SPEC server compat).
  if (Object.hasOwn(v, 'capacityStatus') && (v.capacityStatus === 'confirmed' || v.capacityStatus === 'unconfirmed')) {
    result.capacityStatus = v.capacityStatus;
  }
  if (Object.hasOwn(v, 'hostKind') && (v.hostKind === 'openclaw' || v.hostKind === 'codex' || v.hostKind === 'workbuddy')) {
    result.hostKind = v.hostKind;
  }
  if (Object.hasOwn(v, 'route') && (v.route === 'legacy_trim' || v.route === 'shared_render')) {
    result.route = v.route;
  }
  if (Object.hasOwn(v, 'unit') && v.unit === 'utf16_code_units') {
    result.unit = v.unit;
  }
  if (Object.hasOwn(v, 'budgetScope') && (v.budgetScope === 'selected_lines' || v.budgetScope === 'full_directive_context')) {
    result.budgetScope = v.budgetScope;
  }
  if (Object.hasOwn(v, 'fullRenderChars') && typeof v.fullRenderChars === 'number' && Number.isInteger(v.fullRenderChars) && v.fullRenderChars >= 0) {
    result.fullRenderChars = v.fullRenderChars;
  }
  if (Object.hasOwn(v, 'oversizedActivationIds') && Array.isArray(v.oversizedActivationIds) && v.oversizedActivationIds.every(isString)) {
    result.oversizedActivationIds = v.oversizedActivationIds;
  }
  if (Object.hasOwn(v, 'oversizedDiagnosticTruncated') && typeof v.oversizedDiagnosticTruncated === 'boolean') {
    result.oversizedDiagnosticTruncated = v.oversizedDiagnosticTruncated;
  }
  if (Object.hasOwn(v, 'unconfirmedReason') && isString(v.unconfirmedReason)) {
    result.unconfirmedReason = v.unconfirmedReason;
  }
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) {
    result.nextAction = v.nextAction;
  }
  // SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §7: budget provenance, additive +
  // drop-on-invalid. Absent behaves as the legacy fixed-budget view
  // (pre-SPEC server compat).
  if (Object.hasOwn(v, 'budgetCapacitySource') && isPromptBudgetCapacitySource(v.budgetCapacitySource)) {
    result.budgetCapacitySource = v.budgetCapacitySource;
  }
  if (Object.hasOwn(v, 'budgetFallbackReason') && isPromptBudgetFallbackReason(v.budgetFallbackReason)) {
    result.budgetFallbackReason = v.budgetFallbackReason;
  }
  if (Object.hasOwn(v, 'budgetCapacityStatus') && isPromptBudgetCapacityStatus(v.budgetCapacityStatus)) {
    result.budgetCapacityStatus = v.budgetCapacityStatus;
  }
  if (Object.hasOwn(v, 'budgetContextWindowTokens') && typeof v.budgetContextWindowTokens === 'number' && Number.isInteger(v.budgetContextWindowTokens) && v.budgetContextWindowTokens > 0) {
    result.budgetContextWindowTokens = v.budgetContextWindowTokens;
  }
  // PRI-1017: observation timestamp — a PAST runtime fact, never a live
  // claim. Present-but-invalid drops (rc-1/rc-2), never propagated.
  if (Object.hasOwn(v, 'budgetObservedAt') && isString(v.budgetObservedAt) && v.budgetObservedAt.length > 0 && Number.isFinite(Date.parse(v.budgetObservedAt))) {
    result.budgetObservedAt = v.budgetObservedAt;
  }
  if (Object.hasOwn(v, 'perHost') && Array.isArray(v.perHost)) {
    // rc-4: validate every element, not just "is array".
    const perHost: PromptInjectionPerHostForecast[] = [];
    for (const entry of v.perHost) {
      if (!isObject(entry)) return null;
      const { hostKind, route, usedChars: hostUsed, truncated: hostTruncated } = entry;
      if ((hostKind !== 'openclaw' && hostKind !== 'codex' && hostKind !== 'workbuddy')
        || (route !== 'legacy_trim' && route !== 'shared_render')
        || typeof hostUsed !== 'number' || !Number.isInteger(hostUsed) || hostUsed < 0
        || typeof hostTruncated !== 'boolean') {
        return null;
      }
      const forecast: PromptInjectionPerHostForecast = { hostKind, route, usedChars: hostUsed, truncated: hostTruncated };
      // PRI-1017: per-host budget basis (additive, drop-on-invalid). Absent
      // behaves as the pre-PRI-1017 payload where the headline budget was
      // shared — the UI must not present one host's window as another's.
      if (Object.hasOwn(entry, 'budget') && typeof entry.budget === 'number' && Number.isInteger(entry.budget) && entry.budget > 0) {
        forecast.budget = entry.budget;
      }
      if (Object.hasOwn(entry, 'budgetCapacitySource') && isPromptBudgetCapacitySource(entry.budgetCapacitySource)) {
        forecast.budgetCapacitySource = entry.budgetCapacitySource;
      }
      if (Object.hasOwn(entry, 'budgetCapacityStatus') && isPromptBudgetCapacityStatus(entry.budgetCapacityStatus)) {
        forecast.budgetCapacityStatus = entry.budgetCapacityStatus;
      }
      if (Object.hasOwn(entry, 'budgetObservedAt') && isString(entry.budgetObservedAt) && entry.budgetObservedAt.length > 0 && Number.isFinite(Date.parse(entry.budgetObservedAt))) {
        forecast.budgetObservedAt = entry.budgetObservedAt;
      }
      if (Object.hasOwn(entry, 'budgetFallbackReason') && isPromptBudgetFallbackReason(entry.budgetFallbackReason)) {
        forecast.budgetFallbackReason = entry.budgetFallbackReason;
      }
      // Final review P1-3: this host's own rotation state (static host
      // capability). Drop-on-invalid — absent behaves as 'unknown'.
      if (Object.hasOwn(entry, 'rotation') && (entry.rotation === 'rotates' || entry.rotation === 'does_not_rotate')) {
        forecast.rotation = entry.rotation;
      }
      perHost.push(forecast);
    }
    result.perHost = perHost;
  }
  return result;
}
