/**
 * Principles list, core principles, output language and principle trajectory.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

import { isNumber, isObject, isString, readNullableString, validateArray } from './primitives.js';

// ── Principles validators ─────────────────────────────────────────────────────

export interface PrincipleListItemData {
  id: string;
  text: string;
  triggerPattern: string;
  action: string;
  status: string;
  priority: string;
  scope: string;
  domain: string | null;
  evaluability: string;
  valueScore: number;
  adherenceRate: number;
  painPreventedCount: number;
  ruleCount: number;
  conflictsWithCount: number;
  createdAt: string;
  updatedAt: string;
  /** PRI-956 (F15): runtime authority revoked (activations deactivated). */
  runtimeDeactivated?: boolean;
  /** PRI-332: Detected language of the principle text */
  detectedLanguage: string;
  /** PRI-332 P1-5: Structured readability warning code */
  readabilityWarningCode?: 'technical_pattern' | 'diagnostic_residue' | 'title_too_long';
}

const VALID_WARNING_CODES = ['technical_pattern', 'diagnostic_residue', 'title_too_long'] as const;
type ReadabilityWarningCode = typeof VALID_WARNING_CODES[number];

function isReadabilityWarningCode(value: unknown): value is ReadabilityWarningCode {
  return isString(value) && (VALID_WARNING_CODES as readonly string[]).includes(value);
}

/** One principle of the library — also the per-row validator of the all-hosts library read. */
export function validatePrincipleListItem(v: unknown): PrincipleListItemData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'text') || !isString(v.text)) return null;
  if (!Object.hasOwn(v, 'triggerPattern') || !isString(v.triggerPattern)) return null;
  if (!Object.hasOwn(v, 'action') || !isString(v.action)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  if (!Object.hasOwn(v, 'priority') || !isString(v.priority)) return null;
  if (!Object.hasOwn(v, 'scope') || !isString(v.scope)) return null;
  const domain = readNullableString(v, 'domain');
  if (!domain.valid) return null;
  if (!Object.hasOwn(v, 'evaluability') || !isString(v.evaluability)) return null;
  if (!Object.hasOwn(v, 'valueScore') || !isNumber(v.valueScore)) return null;
  if (!Object.hasOwn(v, 'adherenceRate') || !isNumber(v.adherenceRate)) return null;
  if (!Object.hasOwn(v, 'painPreventedCount') || !isNumber(v.painPreventedCount)) return null;
  if (!Object.hasOwn(v, 'ruleCount') || !isNumber(v.ruleCount)) return null;
  if (!Object.hasOwn(v, 'conflictsWithCount') || !isNumber(v.conflictsWithCount)) return null;
  if (!Object.hasOwn(v, 'createdAt') || !isString(v.createdAt)) return null;
  if (!Object.hasOwn(v, 'updatedAt') || !isString(v.updatedAt)) return null;
  const result: PrincipleListItemData = {
    id: v.id, text: v.text, triggerPattern: v.triggerPattern, action: v.action,
    status: v.status, priority: v.priority, scope: v.scope,
    domain: domain.value,
    evaluability: v.evaluability, valueScore: v.valueScore, adherenceRate: v.adherenceRate,
    painPreventedCount: v.painPreventedCount, ruleCount: v.ruleCount,
    conflictsWithCount: v.conflictsWithCount, createdAt: v.createdAt, updatedAt: v.updatedAt,
    // PRI-332: detectedLanguage — absent defaults to 'unknown'; present but malformed → fail loud (ERR-009)
    detectedLanguage: 'unknown',
  };
  if (Object.hasOwn(v, 'detectedLanguage')) {
    if (!isString(v.detectedLanguage)) return null;
    result.detectedLanguage = v.detectedLanguage;
  }
  // PRI-332 P1-5: readabilityWarningCode is optional — fail loud when present but invalid (ERR-009)
  if (Object.hasOwn(v, 'readabilityWarningCode')) {
    if (!isReadabilityWarningCode(v.readabilityWarningCode)) return null;
    result.readabilityWarningCode = v.readabilityWarningCode;
  }
  // PRI-956 (F15): optional runtime-revocation disclosure — present only when
  // the activations table reports a deactivated prompt activation.
  if (Object.hasOwn(v, 'runtimeDeactivated')) {
    if (v.runtimeDeactivated !== true) return null;
    result.runtimeDeactivated = true;
  }
  return result;
}

export interface PrinciplesListData {
  principles: PrincipleListItemData[];
  summary: { candidate: number; probation: number; active: number; deprecated: number; archived: number; total: number };
  categories?: Record<string, number>;
  /** If the approval cross-check was unavailable, this explains why (ERR-002) */
  approvalCrossCheckUnavailable?: string;
  /** PRI-956 (F15, D3): if the activations-table query was unavailable, this explains why — runtime status cannot be confirmed */
  revocationCheckUnavailable?: string;
}

// ── PD Core Principles (PRI-641) ─────────────────────────────────────────────
// Network-shape validator for GET /api/principles/core. Semantic content lives
// in the canonical server registry only — the browser never re-declares what
// T-01..T-10 must say, it only validates the shape it received.

export type CorePrincipleLayerData = 'foundational' | 'operating';

export interface CorePrincipleData {
  id: string;
  layer: CorePrincipleLayerData;
  name: string;
  nameZh: string;
  statement: string;
  statementZh: string;
}

export interface CorePrinciplesData {
  principles: CorePrincipleData[];
}

function validateCorePrinciple(v: unknown): CorePrincipleData | null {
  if (!isObject(v)) return null;
  if (!isString(v.id) || v.id.length === 0) return null;
  if (v.layer !== 'foundational' && v.layer !== 'operating') return null;
  if (!isString(v.name) || v.name.length === 0) return null;
  if (!isString(v.nameZh) || v.nameZh.length === 0) return null;
  if (!isString(v.statement) || v.statement.length === 0) return null;
  if (!isString(v.statementZh) || v.statementZh.length === 0) return null;
  return {
    id: v.id,
    layer: v.layer,
    name: v.name,
    nameZh: v.nameZh,
    statement: v.statement,
    statementZh: v.statementZh,
  };
}

export function validateCorePrinciples(v: unknown): CorePrinciplesData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'principles') || !Array.isArray(v.principles)) return null;
  const principles = validateArray(v.principles, validateCorePrinciple);
  if (principles === null) return null;
  return { principles };
}


export function validatePrinciplesList(v: unknown): PrinciplesListData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'principles') || !Array.isArray(v.principles)) return null;
  if (!Object.hasOwn(v, 'summary') || !isObject(v.summary)) return null;
  const s = v.summary;
  const { candidate, probation, active, deprecated, archived, total } = s;
  if (!isNumber(candidate) || !isNumber(probation) || !isNumber(active) || !isNumber(deprecated) || !isNumber(archived) || !isNumber(total)) return null;
  const principles = validateArray(v.principles, validatePrincipleListItem);
  if (principles === null) return null;
  // categories is optional (PRI-330) — EP-01: runtime validate, no `as` bypass
  // When present but invalid, fail loud (ERR-009: required-ish fields fail loud)
  let categories: Record<string, number> | undefined;
  if (Object.hasOwn(v, 'categories')) {
    if (!isObject(v.categories)) return null; // categories exists but is not an object → reject
    const raw = v.categories;
    const validated: Record<string, number> = {};
    for (const [key, val] of Object.entries(raw)) {
      if (!isNumber(val)) return null; // categories value is not a number → reject
      validated[key] = val;
    }
    if (Object.keys(validated).length > 0) {
      categories = validated;
    }
  }
  // approvalCrossCheckUnavailable — optional string, fail loud if wrong type
  // (ERR-009: required-ish fields fail loud; ERR-002: no silent degradation)
  if (Object.hasOwn(v, 'approvalCrossCheckUnavailable') && !isString(v.approvalCrossCheckUnavailable)) {
    return null;
  }
  const approvalCrossCheckUnavailable = isString(v.approvalCrossCheckUnavailable)
    ? v.approvalCrossCheckUnavailable
    : undefined;

  // PRI-956 (F15, D3): revocationCheckUnavailable — optional string
  if (Object.hasOwn(v, 'revocationCheckUnavailable') && !isString(v.revocationCheckUnavailable)) {
    return null;
  }
  const revocationCheckUnavailable = isString(v.revocationCheckUnavailable)
    ? v.revocationCheckUnavailable
    : undefined;

  return {
    principles,
    summary: { candidate, probation, active, deprecated, archived, total },
    ...(categories !== undefined ? { categories } : {}),
    ...(approvalCrossCheckUnavailable !== undefined ? { approvalCrossCheckUnavailable } : {}),
    ...(revocationCheckUnavailable !== undefined ? { revocationCheckUnavailable } : {}),
  };
}

// ── Principles Output Language (PRI-332 P1-1) ──────────────────────────────

export interface OutputLanguageData {
  outputLanguage: string;
  source: string;
}

const VALID_OUTPUT_LANGUAGE_VALUES = ['zh-CN', 'en'] as const;

export function validateOutputLanguage(v: unknown): OutputLanguageData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'outputLanguage') || !isString(v.outputLanguage)) return null;
  if (!(VALID_OUTPUT_LANGUAGE_VALUES as readonly string[]).includes(v.outputLanguage)) return null;
  if (!Object.hasOwn(v, 'source') || !isString(v.source)) return null;
  return { outputLanguage: v.outputLanguage, source: v.source };
}

// ── Principle Trajectory validators ─────────────────────────────────────────

const VALID_STAGE_KEYS = ['evidence', 'diagnosis', 'proposal', 'review', 'deploy', 'behavior'] as const;
type StageKey = typeof VALID_STAGE_KEYS[number];

const VALID_STAGE_STATUSES = ['available', 'unavailable', 'not_applicable'] as const;
type StageStatus = typeof VALID_STAGE_STATUSES[number];

export interface TrajectoryStageData {
  key: StageKey;
  status: StageStatus;
  summary: string;
  detail?: string;
  timestamp?: string;
  unavailableReason?: string;
  nextAction?: string;
  meta?: Record<string, unknown>;
}

export interface TrajectoryData {
  principleId: string;
  stages: TrajectoryStageData[];
  degraded?: { reason: string; nextAction: string };
}

function isStageKey(v: unknown): v is StageKey {
  return isString(v) && (VALID_STAGE_KEYS as readonly string[]).includes(v);
}

function isStageStatus(v: unknown): v is StageStatus {
  return isString(v) && (VALID_STAGE_STATUSES as readonly string[]).includes(v);
}

function validateTrajectoryStage(v: unknown): TrajectoryStageData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'key') || !isStageKey(v.key)) return null;
  if (!Object.hasOwn(v, 'status') || !isStageStatus(v.status)) return null;
  if (!Object.hasOwn(v, 'summary') || !isString(v.summary)) return null;

  const result: TrajectoryStageData = {
    key: v.key,
    status: v.status,
    summary: v.summary,
  };

  if (Object.hasOwn(v, 'detail')) {
    if (!isString(v.detail)) return null;
    result.detail = v.detail;
  }
  if (Object.hasOwn(v, 'timestamp')) {
    if (!isString(v.timestamp)) return null;
    result.timestamp = v.timestamp;
  }
  if (Object.hasOwn(v, 'unavailableReason')) {
    if (!isString(v.unavailableReason)) return null;
    result.unavailableReason = v.unavailableReason;
  }
  if (Object.hasOwn(v, 'nextAction')) {
    if (!isString(v.nextAction)) return null;
    result.nextAction = v.nextAction;
  }
  // meta is Record<string, unknown> — accept any object (ERR-008: bounded preview)
  if (Object.hasOwn(v, 'meta')) {
    if (!isObject(v.meta)) return null;
    result.meta = v.meta;
  }

  return result;
}

export function validateTrajectoryData(v: unknown): TrajectoryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'principleId') || !isString(v.principleId)) return null;
  if (!Object.hasOwn(v, 'stages') || !Array.isArray(v.stages)) return null;
  const stages = validateArray(v.stages, validateTrajectoryStage);
  if (stages === null) return null;

  const result: TrajectoryData = {
    principleId: v.principleId,
    stages,
  };

  if (Object.hasOwn(v, 'degraded')) {
    if (!isObject(v.degraded)) return null;
    const d = v.degraded;
    if (!Object.hasOwn(d, 'reason') || !isString(d.reason)) return null;
    if (!Object.hasOwn(d, 'nextAction') || !isString(d.nextAction)) return null;
    result.degraded = { reason: d.reason, nextAction: d.nextAction };
  }

  return result;
}
