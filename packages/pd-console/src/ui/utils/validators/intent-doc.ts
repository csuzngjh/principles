/**
 * Intent page document: warnings, sections, summary, raw content, init/save results and versions.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

import { isBoolean, isObject, isString, readNullableString, validateArray } from './primitives.js';

// ── Intent Page (PRI-466) ────────────────────────────────────────────────────

const VALID_INTENT_REASONS = ['flag_disabled', 'not_found', 'read_error', 'parse_error', 'oversized'] as const;
const VALID_INTENT_WARNING_CODES = ['missing_section', 'empty_section', 'too_vague', 'oversized', 'parse_failed'] as const;
const VALID_INTENT_SECTION_KEYS = ['why', 'desiredOutcome', 'nonNegotiables', 'stopEscalation', 'currentStrategicFocus'] as const;
const VALID_INTENT_CONTENT_READINESS = ['template_only', 'incomplete', 'configured'] as const;
const VALID_INTENT_SECTION_STATES = ['authored', 'placeholder', 'missing'] as const;
const VALID_TELEMETRY_STATUS = ['available', 'no_logs', 'degraded'] as const;
const VALID_AUDIT_STATUS = ['available', 'no_db', 'degraded'] as const;
const VALID_INTENT_HOSTS = ['openclaw', 'codex', 'workbuddy'] as const;
type IntentHostKind = (typeof VALID_INTENT_HOSTS)[number];

export interface IntentTelemetryData {
  windowDays: 7;
  telemetryStatus: (typeof VALID_TELEMETRY_STATUS)[number];
  auditStatus: (typeof VALID_AUDIT_STATUS)[number];
  injectionsTotal: number;
  injectionsByHost: { openclaw: number; codex: number; workbuddy: number };
  auditAligned: number;
  auditDrifted: number;
  auditNotApplicable: number;
  auditUncertain: number;
}

export interface IntentInjectionPreviewData {
  text: string;
  estimatedTokens: number;
  effectiveLang: 'zh-CN' | 'en';
  effectiveFile: string;
  runtimeEffectiveFile?: string;
  observedHosts: IntentHostKind[];
}

export interface IntentDocWarningData {
  code: string;
  section?: string;
  message: string;
}

export interface IntentSectionsData {
  why?: string;
  desiredOutcome?: string;
  nonNegotiables?: string;
  stopEscalation?: string;
  currentStrategicFocus?: string;
}

/** PRI-1234 / SPEC §12.2 — server-projected per-section classification. */
export type IntentSectionStateData = 'authored' | 'placeholder' | 'missing';

export interface SlowLayerCooldownData {
  active: boolean;
  lastEditedAt?: string;
  daysAgo?: number;
  changedSections: string[];
  diffSummary?: string;
  externalDiskDrift: boolean;
}

export interface RulehostEscalationCandidateData {
  sectionKey: 'nonNegotiables' | 'stopEscalation';
  driftedCount: number;
  intentDocHash: string;
  excerpt: string;
  driftedVerdictIds: string[];
}

export interface IntentDraftData {
  sections: IntentSectionsData;
  source: 'llm' | 'template_fallback';
  usedActivePrincipleCount: number;
  usedPainSummaryCount: number;
  warnings: string[];
}

export interface IntentProposalItemData {
  proposalId: string;
  layer: 'slow_charter' | 'fast_tactical';
  sectionKey: keyof IntentSectionsData;
  triggerKind: 'explicit_command' | 'repeated_sessions';
  fingerprint: string;
  proposedText: string;
  distinctSessionCount: number;
  conflictsWithExisting: boolean;
  existingExcerpt: string | null;
  status: 'pending' | 'applied' | 'dismissed_one_off' | 'expired';
  createdAt: string;
  resolvedAt: string | null;
  appliedVersionId: string | null;
}

export interface IntentProposalsData {
  proposals: IntentProposalItemData[];
  slowLayerCooldown: SlowLayerCooldownData;
}

export interface IntentProposalActionData {
  ok: boolean;
  proposalId: string;
  status?: string;
  mergeMode?: 'append' | 'replace';
  versionId?: string;
  contentHash?: string;
}

export interface IntentEscalateRulehostData {
  ok: boolean;
  enqueued: boolean;
  taskId?: string;
  reason?: string;
}

export interface IntentSummaryData {
  ok: boolean;
  found: boolean;
  flagEnabled: boolean;
  contentReadiness: (typeof VALID_INTENT_CONTENT_READINESS)[number];
  usableSectionCount: number;
  totalSectionCount: number;
  sectionStates?: Record<string, IntentSectionStateData>;
  reason?: string;
  nextAction?: string;
  path?: string;
  contentHash?: string;
  lastEditedAt?: string;
  sections?: IntentSectionsData;
  warnings: IntentDocWarningData[];
  workspaceName?: string;
  telemetry?: IntentTelemetryData;
  injectionPreview?: IntentInjectionPreviewData;
  slowLayerCooldown?: SlowLayerCooldownData;
  rulehostEscalationCandidates?: RulehostEscalationCandidateData[];
}

export function validateIntentWarning(v: unknown): IntentDocWarningData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'code') || !isString(v.code)) return null;
  if (!(VALID_INTENT_WARNING_CODES as readonly string[]).includes(v.code)) return null;
  if (!Object.hasOwn(v, 'message') || !isString(v.message)) return null;
  const result: IntentDocWarningData = { code: v.code, message: v.message };
  // Runtime Contract Rule #3: fail loud on wrong-type optional fields,
  // consistent with validateIntentSummary's optional-field handling.
  if (Object.hasOwn(v, 'section')) {
    if (!isString(v.section)) return null;
    result.section = v.section;
  }
  return result;
}

export function validateIntentSections(v: unknown): IntentSectionsData | null {
  if (!isObject(v)) return null;
  const result: IntentSectionsData = {};
  for (const key of VALID_INTENT_SECTION_KEYS) {
    if (Object.hasOwn(v, key)) {
      const val = v[key];
      if (val !== null && !isString(val)) return null;
      if (isString(val)) {
        result[key] = val;
      }
    }
  }
  return result;
}

export function validateSlowLayerCooldown(v: unknown): SlowLayerCooldownData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'active') || !isBoolean(v.active)) return null;
  if (!Object.hasOwn(v, 'changedSections') || !Array.isArray(v.changedSections)) return null;
  const changedSections: string[] = [];
  for (const s of v.changedSections) {
    if (!isString(s)) return null;
    changedSections.push(s);
  }
  if (!Object.hasOwn(v, 'externalDiskDrift') || !isBoolean(v.externalDiskDrift)) return null;
  const out: SlowLayerCooldownData = {
    active: v.active,
    changedSections,
    externalDiskDrift: v.externalDiskDrift,
  };
  if (Object.hasOwn(v, 'lastEditedAt') && v.lastEditedAt !== undefined) {
    if (!isString(v.lastEditedAt)) return null;
    out.lastEditedAt = v.lastEditedAt;
  }
  if (Object.hasOwn(v, 'daysAgo') && v.daysAgo !== undefined) {
    if (typeof v.daysAgo !== 'number' || !Number.isFinite(v.daysAgo)) return null;
    out.daysAgo = v.daysAgo;
  }
  if (Object.hasOwn(v, 'diffSummary') && v.diffSummary !== undefined) {
    if (!isString(v.diffSummary)) return null;
    out.diffSummary = v.diffSummary;
  }
  return out;
}

export function validateRulehostEscalationCandidate(v: unknown): RulehostEscalationCandidateData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'sectionKey') || (v.sectionKey !== 'nonNegotiables' && v.sectionKey !== 'stopEscalation')) return null;
  if (!Object.hasOwn(v, 'driftedCount') || typeof v.driftedCount !== 'number' || !Number.isFinite(v.driftedCount) || v.driftedCount < 0) return null;
  if (!Object.hasOwn(v, 'intentDocHash') || !isString(v.intentDocHash)) return null;
  if (!Object.hasOwn(v, 'excerpt') || !isString(v.excerpt)) return null;
  if (!Object.hasOwn(v, 'driftedVerdictIds') || !Array.isArray(v.driftedVerdictIds)) return null;
  const driftedVerdictIds: string[] = [];
  for (const id of v.driftedVerdictIds) {
    if (!isString(id)) return null;
    driftedVerdictIds.push(id);
  }
  return {
    sectionKey: v.sectionKey,
    driftedCount: v.driftedCount,
    intentDocHash: v.intentDocHash,
    excerpt: v.excerpt,
    driftedVerdictIds,
  };
}

export function validateIntentSummary(v: unknown): IntentSummaryData | null {
  if (!isObject(v)) return null;
  // Required fields
  if (!Object.hasOwn(v, 'ok') || !isBoolean(v.ok)) return null;
  if (!Object.hasOwn(v, 'found') || !isBoolean(v.found)) return null;
  if (!Object.hasOwn(v, 'flagEnabled') || !isBoolean(v.flagEnabled)) return null;
  if (!Object.hasOwn(v, 'warnings') || !Array.isArray(v.warnings)) return null;
  const warnings = validateArray(v.warnings, validateIntentWarning);
  if (warnings === null) return null;

  // PRI-1234 / SPEC §12.2 — content readiness contract:
  //   contentReadiness ∈ enum; usableSectionCount ∈ 0..5 (integer);
  //   totalSectionCount === 5; readiness ↔ count consistency is enforced;
  //   a not-ok summary carries ZERO usable sections (nothing readable).
  if (!Object.hasOwn(v, 'contentReadiness') || !isString(v.contentReadiness)) return null;
  if (!(VALID_INTENT_CONTENT_READINESS as readonly string[]).includes(v.contentReadiness)) return null;
  const contentReadiness = v.contentReadiness as IntentSummaryData['contentReadiness'];
  if (!Object.hasOwn(v, 'usableSectionCount') || typeof v.usableSectionCount !== 'number') return null;
  if (!Number.isInteger(v.usableSectionCount) || v.usableSectionCount < 0 || v.usableSectionCount > 5) return null;
  const {usableSectionCount} = v;
  if (!Object.hasOwn(v, 'totalSectionCount') || v.totalSectionCount !== 5) return null;
  if (contentReadiness === 'configured' && usableSectionCount !== 5) return null;
  if (contentReadiness === 'incomplete' && (usableSectionCount < 1 || usableSectionCount > 4)) return null;
  if (contentReadiness === 'template_only' && usableSectionCount !== 0) return null;
  if (v.ok !== true && usableSectionCount !== 0) return null;

  const result: IntentSummaryData = {
    ok: v.ok,
    found: v.found,
    flagEnabled: v.flagEnabled,
    contentReadiness,
    usableSectionCount,
    totalSectionCount: 5,
    warnings,
  };

  // sectionStates — present on every ok=true summary; all 5 keys, each from
  // the legal enum, and the authored count must equal usableSectionCount.
  if (Object.hasOwn(v, 'sectionStates')) {
    if (v.sectionStates === null || typeof v.sectionStates !== 'object' || Array.isArray(v.sectionStates)) return null;
    const states = v.sectionStates as Record<string, unknown>;
    const sectionStates: Record<string, IntentSectionStateData> = {};
    for (const key of VALID_INTENT_SECTION_KEYS) {
      if (!Object.hasOwn(states, key)) return null;
      const state = states[key];
      if (typeof state !== 'string' || !(VALID_INTENT_SECTION_STATES as readonly string[]).includes(state)) return null;
      sectionStates[key] = state as IntentSectionStateData;
    }
    if (v.ok === true && Object.values(sectionStates).filter((s) => s === 'authored').length !== usableSectionCount) return null;
    result.sectionStates = sectionStates;
  }

  // Optional fields — validate type if present, fail loud on wrong type
  if (Object.hasOwn(v, 'reason')) {
    if (!isString(v.reason)) return null;
    if (!(VALID_INTENT_REASONS as readonly string[]).includes(v.reason)) return null;
    result.reason = v.reason;
  }
  if (Object.hasOwn(v, 'nextAction')) {
    if (!isString(v.nextAction)) return null;
    result.nextAction = v.nextAction;
  }
  if (Object.hasOwn(v, 'path')) {
    if (!isString(v.path)) return null;
    result.path = v.path;
  }
  if (Object.hasOwn(v, 'contentHash')) {
    if (!isString(v.contentHash)) return null;
    result.contentHash = v.contentHash;
  }
  if (Object.hasOwn(v, 'lastEditedAt')) {
    if (!isString(v.lastEditedAt)) return null;
    result.lastEditedAt = v.lastEditedAt;
  }
  if (Object.hasOwn(v, 'sections')) {
    const sections = validateIntentSections(v.sections);
    if (sections === null) return null;
    result.sections = sections;
  }
  if (Object.hasOwn(v, 'workspaceName')) {
    if (!isString(v.workspaceName)) return null;
    result.workspaceName = v.workspaceName;
  }
  if (Object.hasOwn(v, 'telemetry')) {
    if (!isObject(v.telemetry)) return null;
    const t = v.telemetry;
    const isNonNegativeFinite = (n: unknown): n is number =>
      typeof n === 'number' && Number.isFinite(n) && n >= 0;
    if (t.windowDays !== 7) return null;
    if (!isString(t.telemetryStatus) || !(VALID_TELEMETRY_STATUS as readonly string[]).includes(t.telemetryStatus)) return null;
    if (!isString(t.auditStatus) || !(VALID_AUDIT_STATUS as readonly string[]).includes(t.auditStatus)) return null;
    if (!Object.hasOwn(t, 'injectionsTotal') || !isNonNegativeFinite(t.injectionsTotal)) return null;
    if (!Object.hasOwn(t, 'injectionsByHost') || !isObject(t.injectionsByHost)) return null;
    const h = t.injectionsByHost;
    if (!Object.hasOwn(h, 'openclaw') || !isNonNegativeFinite(h.openclaw)) return null;
    if (!Object.hasOwn(h, 'codex') || !isNonNegativeFinite(h.codex)) return null;
    if (!Object.hasOwn(h, 'workbuddy') || !isNonNegativeFinite(h.workbuddy)) return null;
    if (!Object.hasOwn(t, 'auditAligned') || !isNonNegativeFinite(t.auditAligned)) return null;
    if (!Object.hasOwn(t, 'auditDrifted') || !isNonNegativeFinite(t.auditDrifted)) return null;
    if (!Object.hasOwn(t, 'auditNotApplicable') || !isNonNegativeFinite(t.auditNotApplicable)) return null;
    if (!Object.hasOwn(t, 'auditUncertain') || !isNonNegativeFinite(t.auditUncertain)) return null;
    result.telemetry = {
      windowDays: 7,
      telemetryStatus: t.telemetryStatus as IntentTelemetryData['telemetryStatus'],
      auditStatus: t.auditStatus as IntentTelemetryData['auditStatus'],
      injectionsTotal: t.injectionsTotal,
      injectionsByHost: { openclaw: h.openclaw, codex: h.codex, workbuddy: h.workbuddy },
      auditAligned: t.auditAligned,
      auditDrifted: t.auditDrifted,
      auditNotApplicable: t.auditNotApplicable,
      auditUncertain: t.auditUncertain,
    };
  }
  if (Object.hasOwn(v, 'injectionPreview')) {
    if (!isObject(v.injectionPreview)) return null;
    const p = v.injectionPreview;
    if (!isString(p.text)) return null;
    if (typeof p.estimatedTokens !== 'number' || !Number.isFinite(p.estimatedTokens) || p.estimatedTokens < 0) return null;
    if (p.effectiveLang !== 'zh-CN' && p.effectiveLang !== 'en') return null;
    if (!isString(p.effectiveFile)) return null;
    if (Object.hasOwn(p, 'runtimeEffectiveFile') && !isString(p.runtimeEffectiveFile)) return null;
    if (!Array.isArray(p.observedHosts)) return null;
    const observedHosts: IntentHostKind[] = [];
    for (const host of p.observedHosts) {
      if (!isString(host) || !(VALID_INTENT_HOSTS as readonly string[]).includes(host)) return null;
      observedHosts.push(host as IntentHostKind);
    }
    result.injectionPreview = {
      text: p.text,
      estimatedTokens: p.estimatedTokens,
      effectiveLang: p.effectiveLang,
      effectiveFile: p.effectiveFile,
      ...(Object.hasOwn(p, 'runtimeEffectiveFile') ? { runtimeEffectiveFile: p.runtimeEffectiveFile as string } : {}),
      observedHosts,
    };
  }
  if (Object.hasOwn(v, 'slowLayerCooldown')) {
    const cooldown = validateSlowLayerCooldown(v.slowLayerCooldown);
    if (cooldown === null) return null;
    result.slowLayerCooldown = cooldown;
  }
  if (Object.hasOwn(v, 'rulehostEscalationCandidates')) {
    if (!Array.isArray(v.rulehostEscalationCandidates)) return null;
    const candidates = validateArray(v.rulehostEscalationCandidates, validateRulehostEscalationCandidate);
    if (candidates === null) return null;
    result.rulehostEscalationCandidates = candidates;
  }
  return result;
}

// ── Intent Init / Save validators (PRI-477 onboarding) ────────────────────────

export interface IntentRawContentData {
  content: string;
  path: string;
}

export function validateIntentRawContent(v: unknown): IntentRawContentData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'content') || !isString(v.content)) return null;
  if (!Object.hasOwn(v, 'path') || !isString(v.path)) return null;
  return { content: v.content, path: v.path };
}

export interface IntentInitResultData {
  ok: boolean;
  created: boolean;
  path?: string;
  reason?: string;
  nextAction?: string;
}

export interface IntentSaveResultData {
  ok: boolean;
  saved: boolean;
  path?: string;
  contentHash?: string;
  lastEditedAt?: string;
  warnings?: IntentDocWarningData[];
  /** PRI-1234 / SPEC §12.1: same readiness projection as the summary. */
  contentReadiness?: IntentSummaryData['contentReadiness'];
  usableSectionCount?: number;
  totalSectionCount?: number;
  sectionStates?: IntentSummaryData['sectionStates'];
  reason?: string;
  nextAction?: string;
}

export function validateIntentInitResult(v: unknown): IntentInitResultData | null {
  if (!isObject(v)) return null;
  // Required fields
  if (!Object.hasOwn(v, 'ok') || !isBoolean(v.ok)) return null;
  if (!Object.hasOwn(v, 'created') || !isBoolean(v.created)) return null;

  const result: IntentInitResultData = {
    ok: v.ok,
    created: v.created,
  };

  // Optional fields
  const path = readNullableString(v, 'path');
  if (!path.valid) return null;
  if (path.value !== null) result.path = path.value;

  const reason = readNullableString(v, 'reason');
  if (!reason.valid) return null;
  if (reason.value !== null) result.reason = reason.value;

  const nextAction = readNullableString(v, 'nextAction');
  if (!nextAction.valid) return null;
  if (nextAction.value !== null) result.nextAction = nextAction.value;

  return result;
}

export function validateIntentSaveResult(v: unknown): IntentSaveResultData | null {
  if (!isObject(v)) return null;
  // Required fields
  if (!Object.hasOwn(v, 'ok') || !isBoolean(v.ok)) return null;
  if (!Object.hasOwn(v, 'saved') || !isBoolean(v.saved)) return null;

  const result: IntentSaveResultData = {
    ok: v.ok,
    saved: v.saved,
  };

  // Optional fields
  const path = readNullableString(v, 'path');
  if (!path.valid) return null;
  if (path.value !== null) result.path = path.value;

  const contentHash = readNullableString(v, 'contentHash');
  if (!contentHash.valid) return null;
  if (contentHash.value !== null) result.contentHash = contentHash.value;

  const lastEditedAt = readNullableString(v, 'lastEditedAt');
  if (!lastEditedAt.valid) return null;
  if (lastEditedAt.value !== null) result.lastEditedAt = lastEditedAt.value;

  const reason = readNullableString(v, 'reason');
  if (!reason.valid) return null;
  if (reason.value !== null) result.reason = reason.value;

  const nextAction = readNullableString(v, 'nextAction');
  if (!nextAction.valid) return null;
  if (nextAction.value !== null) result.nextAction = nextAction.value;

  if (Object.hasOwn(v, 'warnings')) {
    if (!Array.isArray(v.warnings)) return null;
    const warnings = validateArray(v.warnings, validateIntentWarning);
    if (warnings === null) return null;
    result.warnings = warnings;
  }

  // PRI-1234 / SPEC §12.1: optional readiness projection on the save response.
  // Same contract as the summary: enum membership, integer 0-5, total is 5.
  if (Object.hasOwn(v, 'contentReadiness')) {
    if (!isString(v.contentReadiness) || !(VALID_INTENT_CONTENT_READINESS as readonly string[]).includes(v.contentReadiness)) return null;
    result.contentReadiness = v.contentReadiness as IntentSummaryData['contentReadiness'];
  }
  if (Object.hasOwn(v, 'usableSectionCount')) {
    if (typeof v.usableSectionCount !== 'number' || !Number.isInteger(v.usableSectionCount) || v.usableSectionCount < 0 || v.usableSectionCount > 5) return null;
    result.usableSectionCount = v.usableSectionCount;
  }
  if (Object.hasOwn(v, 'totalSectionCount')) {
    if (v.totalSectionCount !== 5) return null;
    result.totalSectionCount = 5;
  }
  if (Object.hasOwn(v, 'sectionStates')) {
    if (v.sectionStates === null || typeof v.sectionStates !== 'object' || Array.isArray(v.sectionStates)) return null;
    const states = v.sectionStates as Record<string, unknown>;
    const sectionStates: NonNullable<IntentSummaryData['sectionStates']> = {};
    for (const key of VALID_INTENT_SECTION_KEYS) {
      if (!Object.hasOwn(states, key)) return null;
      const state = states[key];
      if (typeof state !== 'string' || !(VALID_INTENT_SECTION_STATES as readonly string[]).includes(state)) return null;
      sectionStates[key] = state as NonNullable<IntentSummaryData['sectionStates']>[typeof key];
    }
    result.sectionStates = sectionStates;
  }

  return result;
}

export function validateIntentDraft(v: unknown): IntentDraftData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'sections')) return null;
  const sections = validateIntentSections(v.sections);
  if (sections === null) return null;
  if (!Object.hasOwn(v, 'source') || (v.source !== 'llm' && v.source !== 'template_fallback')) return null;
  if (!Object.hasOwn(v, 'usedActivePrincipleCount') || typeof v.usedActivePrincipleCount !== 'number' || !Number.isFinite(v.usedActivePrincipleCount) || v.usedActivePrincipleCount < 0) return null;
  if (!Object.hasOwn(v, 'usedPainSummaryCount') || typeof v.usedPainSummaryCount !== 'number' || !Number.isFinite(v.usedPainSummaryCount) || v.usedPainSummaryCount < 0) return null;
  if (!Object.hasOwn(v, 'warnings') || !Array.isArray(v.warnings)) return null;
  if (!v.warnings.every(isString)) return null;
  return {
    sections,
    source: v.source,
    usedActivePrincipleCount: v.usedActivePrincipleCount,
    usedPainSummaryCount: v.usedPainSummaryCount,
    warnings: [...v.warnings],
  };
}

function validateIntentProposalItem(v: unknown): IntentProposalItemData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'proposalId') || !isString(v.proposalId)) return null;
  if (!Object.hasOwn(v, 'layer') || (v.layer !== 'slow_charter' && v.layer !== 'fast_tactical')) return null;
  if (!Object.hasOwn(v, 'sectionKey') || !isString(v.sectionKey) || !(VALID_INTENT_SECTION_KEYS as readonly string[]).includes(v.sectionKey)) return null;
  if (!Object.hasOwn(v, 'triggerKind') || (v.triggerKind !== 'explicit_command' && v.triggerKind !== 'repeated_sessions')) return null;
  if (!Object.hasOwn(v, 'fingerprint') || !isString(v.fingerprint)) return null;
  if (!Object.hasOwn(v, 'proposedText') || !isString(v.proposedText)) return null;
  if (!Object.hasOwn(v, 'distinctSessionCount') || typeof v.distinctSessionCount !== 'number' || !Number.isFinite(v.distinctSessionCount) || v.distinctSessionCount < 0) return null;
  if (!Object.hasOwn(v, 'conflictsWithExisting') || !isBoolean(v.conflictsWithExisting)) return null;
  if (!Object.hasOwn(v, 'existingExcerpt') || (v.existingExcerpt !== null && !isString(v.existingExcerpt))) return null;
  if (!Object.hasOwn(v, 'status') || (v.status !== 'pending' && v.status !== 'applied' && v.status !== 'dismissed_one_off' && v.status !== 'expired')) return null;
  if (!Object.hasOwn(v, 'createdAt') || !isString(v.createdAt)) return null;
  if (!Object.hasOwn(v, 'resolvedAt') || (v.resolvedAt !== null && !isString(v.resolvedAt))) return null;
  if (!Object.hasOwn(v, 'appliedVersionId') || (v.appliedVersionId !== null && !isString(v.appliedVersionId))) return null;
  return {
    proposalId: v.proposalId,
    layer: v.layer,
    sectionKey: v.sectionKey as keyof IntentSectionsData,
    triggerKind: v.triggerKind,
    fingerprint: v.fingerprint,
    proposedText: v.proposedText,
    distinctSessionCount: v.distinctSessionCount,
    conflictsWithExisting: v.conflictsWithExisting,
    existingExcerpt: v.existingExcerpt,
    status: v.status,
    createdAt: v.createdAt,
    resolvedAt: v.resolvedAt,
    appliedVersionId: v.appliedVersionId,
  };
}

export function validateIntentProposals(v: unknown): IntentProposalsData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'proposals') || !Array.isArray(v.proposals)) return null;
  const proposals = validateArray(v.proposals, validateIntentProposalItem);
  if (proposals === null) return null;
  if (!Object.hasOwn(v, 'slowLayerCooldown')) return null;
  const slowLayerCooldown = validateSlowLayerCooldown(v.slowLayerCooldown);
  if (slowLayerCooldown === null) return null;
  return { proposals, slowLayerCooldown };
}

export function validateIntentProposalAction(v: unknown): IntentProposalActionData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'ok') || !isBoolean(v.ok)) return null;
  if (!Object.hasOwn(v, 'proposalId') || !isString(v.proposalId)) return null;
  const out: IntentProposalActionData = { ok: v.ok, proposalId: v.proposalId };
  if (Object.hasOwn(v, 'status') && v.status !== undefined) {
    if (!isString(v.status)) return null;
    out.status = v.status;
  }
  if (Object.hasOwn(v, 'mergeMode') && v.mergeMode !== undefined) {
    if (v.mergeMode !== 'append' && v.mergeMode !== 'replace') return null;
    out.mergeMode = v.mergeMode;
  }
  if (Object.hasOwn(v, 'versionId') && v.versionId !== undefined) {
    if (!isString(v.versionId)) return null;
    out.versionId = v.versionId;
  }
  if (Object.hasOwn(v, 'contentHash') && v.contentHash !== undefined) {
    if (!isString(v.contentHash)) return null;
    out.contentHash = v.contentHash;
  }
  return out;
}

export function validateIntentEscalateRulehost(v: unknown): IntentEscalateRulehostData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'ok') || !isBoolean(v.ok)) return null;
  if (!Object.hasOwn(v, 'enqueued') || !isBoolean(v.enqueued)) return null;
  const out: IntentEscalateRulehostData = { ok: v.ok, enqueued: v.enqueued };
  if (Object.hasOwn(v, 'taskId') && v.taskId !== undefined) {
    if (!isString(v.taskId)) return null;
    out.taskId = v.taskId;
  }
  if (Object.hasOwn(v, 'reason') && v.reason !== undefined) {
    if (!isString(v.reason)) return null;
    out.reason = v.reason;
  }
  return out;
}

// ── Intent Version History (PRI-467) ─────────────────────────────────────────

export interface IntentVersionEntry {
  id: string;
  lang: string;
  contentHash: string;
  contentSnapshot: string;
  reason: string;
  createdAt: string;
}

export interface IntentVersionData {
  versions: IntentVersionEntry[];
}

function validateIntentVersionEntry(v: unknown): IntentVersionEntry | null {
  if (!isObject(v)) return null;
  // Required string fields — fail loud on missing or wrong type (rc-3, rc-4)
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'lang') || !isString(v.lang)) return null;
  if (!Object.hasOwn(v, 'contentHash') || !isString(v.contentHash)) return null;
  if (!Object.hasOwn(v, 'contentSnapshot') || !isString(v.contentSnapshot)) return null;
  if (!Object.hasOwn(v, 'reason') || !isString(v.reason)) return null;
  if (!Object.hasOwn(v, 'createdAt') || !isString(v.createdAt)) return null;
  return {
    id: v.id,
    lang: v.lang,
    contentHash: v.contentHash,
    contentSnapshot: v.contentSnapshot,
    reason: v.reason,
    createdAt: v.createdAt,
  };
}

export function validateIntentVersions(v: unknown): IntentVersionData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'versions') || !Array.isArray(v.versions)) return null;
  const versions = validateArray(v.versions, validateIntentVersionEntry);
  if (versions === null) return null;
  return { versions };
}
