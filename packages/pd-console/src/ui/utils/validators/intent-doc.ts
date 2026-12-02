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
