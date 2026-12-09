/**
 * PRI-480 — Phase 1 Core ABI (rule-context-v2.ts)
 *
 * Pure logic: types + canonicalize + validators + behavior-facts computation.
 * Zero I/O — this module MUST NOT import node:fs / node:path / better-sqlite3 /
 * any network module. The runtime architecture-regression test enforces the
 * file boundary.
 *
 * Err-prevention:
 *   - ERR-001 (validate-as-unknown): every public validator takes `unknown` and
 *     validates structurally. No `as` bypass on parsed input.
 *   - ERR-076 (prototype-pollution / host-realm independence): structural checks
 *     use Object.keys + a PROTO_KEYS set. We never touch the host realm's
 *     prototype chain (no `instanceof`, no `in`).
 *   - rc-2: no `as` casts on parsed input.
 *   - rc-5: Object.hasOwn / Object.keys over the `in` operator.
 *
 * Spec: docs/archive/superpowers/specs/2026-06-27-rulecode-context-vision-design.md §4.
 */

import { baselineToolAlias as TOOL_ALIAS } from './tool-semantic-baseline.js';
import { isDesignGateFact, type DesignGateFact } from './design-gate-facts.js';
// cognitive-acts imports only rule-policy-paths (pure), so this value import cannot cycle back here.
import { COGNITIVE_ACTS, type CognitiveActId } from './rule-policy/cognitive-acts.js';
import type { SituationClass } from './rule-policy/mode-declaration.js';

// ── public types ───────────────────────────────────────────────────────────

export type CanonicalKind = 'read' | 'search' | 'write' | 'execute' | 'agent' | 'communicate' | 'other';

export type EvidenceState = 'yes' | 'no' | 'unknown';

/**
 * `unknown` is a legitimate persisted value: Codex's text-only PostToolUse for
 * Bash carries no exit code, so the production writer stores outcome='unknown'.
 * It is history, not corruption; consumers must not read it as success or failure.
 */
export type RuleToolOutcome = 'success' | 'failure' | 'blocked' | 'unknown';

export type RuleHistoryStatus = 'available' | 'unavailable';

/**
 * Relationship between one historical call and the invocation currently being
 * decided. This is deliberately relational evidence, not the host's raw call
 * id: RuleCode may learn whether independence is proven, never the identifier
 * itself. Absent means the context predates this evidence and is treated as
 * unproven.
 */
export type RuleCallIdentityRelation = 'distinct_from_current' | 'unproven';

/**
 * Provenance of normalizedPath. Only structured_path is positive evidence for
 * path equality; every other value is a non-comparable attribution posture.
 */
export type RuleTargetEvidence =
  | 'structured_path'
  | 'heuristic_path'
  | 'synthetic_tool_label'
  | 'opaque_command'
  | 'no_target'
  | 'unproven';

export interface RuleToolCallRecord {
  sequenceId: number;
  toolName: string;
  canonicalKind: CanonicalKind;
  normalizedPath: string | null;
  paramsSummary: Record<string, unknown>;
  outcome: RuleToolOutcome;
  callIdentityRelation?: RuleCallIdentityRelation;
  targetEvidence?: RuleTargetEvidence;
}

export interface RuleHistoryWindow {
  status: RuleHistoryStatus;
  unavailableReason?: string;
  truncated: boolean;
  calls: readonly RuleToolCallRecord[];
}

/**
 * Lower bound of distinct non-exempt project paths written in the whole
 * session, independent of the bounded history window. "unavailable" means the
 * host tried and could not compute it; an absent field means the host did not
 * provide it at all. Consumers must keep the two apart.
 */
export type SessionWriteTargets =
  | { status: 'available'; lowerBound: number; includesCurrent: boolean }
  | { status: 'unavailable'; reason: string };

/**
 * Host-derived Mode_Store / Decision_Ledger view of one session
 * (SPEC-PD-RULE-POLICY-001 Requirement 8; design.md §8). Never copied from tool
 * parameters. `unavailable` is a distinct posture from `absent`: absent means
 * nothing is registered, unavailable means the host could not find out.
 */
export interface ModeStateFact {
  version: 1;
  status: 'declared' | 'absent' | 'unavailable';
  acts: Partial<Record<CognitiveActId, {
    recordedAt: string;
    revision: number;
    customAnswerIds: readonly string[];
    crossCheck?: { kind: 'reference' | 'command'; score: number | null };
  }>>;
  scopePaths: readonly string[] | null;
  scopeRevision: number | null;
  latestSituationClass: SituationClass | null;
  /** ruleId → recordedAt[] ascending */
  waiversByRule: Readonly<Record<string, readonly string[]>>;
  /** ruleId → live reminder times ascending (Decision_Ledger) */
  remindersByRule: Readonly<Record<string, readonly string[]>>;
  declareHint: string | null;
  waiveHint: string | null;
  suggestedFile: string | null;
  unavailableReason?: string;
}

export interface RuleBehaviorFacts {
  priorReadOfTarget: EvidenceState;
  readCount: number | null;
  writeCount: number | null;
  uniqueWritePathCount: number | null;
  sameActionBlockCount: number | null;
  /** Host-derived Owner declaration; never copied from tool parameters. */
  designGate?: DesignGateFact;
  /** Absent = host did not provide it. Not constrained by the history-unavailable invariant. */
  sessionWriteTargets?: SessionWriteTargets;
  /** Absent = host did not provide it. Not constrained by the history-unavailable invariant. */
  modeState?: ModeStateFact;
}

export interface RuleBehaviorFactsTarget {
  path: string | null;
  evidence?: RuleTargetEvidence;
}

export interface RuleContextV2 {
  version: 2;
  history: RuleHistoryWindow;
  facts: RuleBehaviorFacts;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

// ── internal constants ─────────────────────────────────────────────────────

const CANONICAL_KINDS: ReadonlySet<string> = new Set<CanonicalKind>([
  'read',
  'search',
  'write',
  'execute',
  'agent',
  'communicate',
  'other',
]);

const EVIDENCE_STATES: ReadonlySet<string> = new Set<EvidenceState>(['yes', 'no', 'unknown']);

const TOOL_OUTCOMES: ReadonlySet<string> = new Set<RuleToolOutcome>(['success', 'failure', 'blocked', 'unknown']);

const CALL_IDENTITY_RELATIONS: ReadonlySet<string> = new Set<RuleCallIdentityRelation>(['distinct_from_current', 'unproven']);

const TARGET_EVIDENCE_KINDS: ReadonlySet<string> = new Set<RuleTargetEvidence>([
  'structured_path',
  'heuristic_path',
  'synthetic_tool_label',
  'opaque_command',
  'no_target',
  'unproven',
]);

const HISTORY_STATUSES: ReadonlySet<string> = new Set<RuleHistoryStatus>(['available', 'unavailable']);

const PROTO_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const OK_RESULT: ValidationResult = { valid: true, errors: [] };

function fail(errors: string[]): ValidationResult {
  return errors.length === 0 ? OK_RESULT : { valid: false, errors };
}

function isPlainObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasNoProtoKeys(value: Record<string, unknown>): boolean {
  for (const key of Object.keys(value)) {
    if (PROTO_KEYS.has(key)) return false;
  }
  return true;
}

function isFiniteNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value);
}

const SESSION_WRITE_TARGETS_REASON_MAX = 300;

function validateSessionWriteTargets(value: unknown): string[] {
  if (!isPlainObjectLike(value)) return ['sessionWriteTargets must be a plain object'];
  if (!hasNoProtoKeys(value)) return ['sessionWriteTargets must not carry prototype-pollution keys'];
  const errors: string[] = [];
  const allowed: ReadonlySet<string> = new Set(['status']);
  let extraAllowed: readonly string[] = [];
  const {status} = value;
  if (status === 'available') {
    extraAllowed = ['lowerBound', 'includesCurrent'];
    const {lowerBound} = value;
    if (typeof lowerBound !== 'number' || !Number.isInteger(lowerBound) || lowerBound < 0) {
      errors.push('sessionWriteTargets.lowerBound must be a non-negative finite integer');
    }
    if (typeof value.includesCurrent !== 'boolean') {
      errors.push('sessionWriteTargets.includesCurrent must be a boolean');
    }
  } else if (status === 'unavailable') {
    extraAllowed = ['reason'];
    const {reason} = value;
    if (typeof reason !== 'string' || reason.length === 0 || reason.length > SESSION_WRITE_TARGETS_REASON_MAX) {
      errors.push(`sessionWriteTargets.reason must be a non-empty string of at most ${SESSION_WRITE_TARGETS_REASON_MAX} characters`);
    }
  } else {
    errors.push('sessionWriteTargets.status must be available | unavailable');
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key) && !extraAllowed.includes(key)) errors.push('sessionWriteTargets.' + key + ' is not allowed for this status');
  }
  return errors;
}

const MODE_STATE_TEXT_MAX = 2000;
const MODE_STATE_REASON_MAX = 300;
const MODE_STATE_STATUSES: ReadonlySet<string> = new Set(['declared', 'absent', 'unavailable']);
const MODE_STATE_KEYS: ReadonlySet<string> = new Set([
  'version', 'status', 'acts', 'scopePaths', 'scopeRevision', 'latestSituationClass',
  'waiversByRule', 'remindersByRule', 'declareHint', 'waiveHint', 'suggestedFile', 'unavailableReason',
]);
// Exhaustive by construction: adding a SituationClass member without listing it here fails to compile.
const SITUATION_CLASS_TABLE: Readonly<Record<SituationClass, true>> = {
  routine: true, substantial: true, high_stakes: true, blocked: true, closing: true,
};
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_TIMESTAMP.test(value) && Number.isFinite(Date.parse(value));
}

function validateModeStateActEntry(id: string, value: unknown): string[] {
  const at = `modeState.acts.${id}`;
  if (!isPlainObjectLike(value)) return [`${at} must be a plain object`];
  if (!hasNoProtoKeys(value)) return [`${at} must not carry prototype-pollution keys`];
  const errors: string[] = [];
  if (!isIsoTimestamp(value.recordedAt)) errors.push(`${at}.recordedAt must be an ISO timestamp`);
  const {revision} = value;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) {
    errors.push(`${at}.revision must be an integer >= 1`);
  }
  const {customAnswerIds} = value;
  if (!Array.isArray(customAnswerIds) || customAnswerIds.some((x) => typeof x !== 'string' || x.length === 0)) {
    errors.push(`${at}.customAnswerIds must be an array of non-empty strings`);
  }
  if (Object.hasOwn(value, 'crossCheck')) {
    const cc = value.crossCheck;
    if (!isPlainObjectLike(cc) || !hasNoProtoKeys(cc)) {
      errors.push(`${at}.crossCheck must be a plain object`);
    } else {
      if (cc.kind !== 'reference' && cc.kind !== 'command') errors.push(`${at}.crossCheck.kind must be reference | command`);
      const {score} = cc;
      if (score !== null && (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1)) {
        errors.push(`${at}.crossCheck.score must be null or a number within 0..1`);
      }
      for (const key of Object.keys(cc)) {
        if (key !== 'kind' && key !== 'score') errors.push(`${at}.crossCheck.${key} is not allowed`);
      }
    }
  }
  for (const key of Object.keys(value)) {
    if (!['recordedAt', 'revision', 'customAnswerIds', 'crossCheck'].includes(key)) errors.push(`${at}.${key} is not allowed`);
  }
  return errors;
}

function validateModeStateTimeMap(field: 'waiversByRule' | 'remindersByRule', value: unknown): string[] {
  const at = `modeState.${field}`;
  if (!isPlainObjectLike(value)) return [`${at} must be a plain object`];
  if (!hasNoProtoKeys(value)) return [`${at} must not carry prototype-pollution keys`];
  const errors: string[] = [];
  for (const [ruleId, times] of Object.entries(value)) {
    if (ruleId.length === 0) errors.push(`${at} must not contain an empty rule id`);
    if (!Array.isArray(times) || !times.every(isIsoTimestamp)) {
      errors.push(`${at}.${ruleId} must be an array of ISO timestamps`);
      continue;
    }
    let previous = Number.NEGATIVE_INFINITY;
    for (const time of times) {
      const millis = Date.parse(time);
      if (millis < previous) {
        errors.push(`${at}.${ruleId} must be in ascending order`);
        break;
      }
      previous = millis;
    }
  }
  return errors;
}

function validateModeStateText(field: string, value: unknown): string[] {
  if (value === null) return [];
  if (typeof value !== 'string' || value.length === 0 || value.length > MODE_STATE_TEXT_MAX) {
    return [`modeState.${field} must be null or a non-empty string of at most ${MODE_STATE_TEXT_MAX} characters`];
  }
  return [];
}

function validateModeState(value: unknown): string[] {
  if (!isPlainObjectLike(value)) return ['modeState must be a plain object'];
  if (!hasNoProtoKeys(value)) return ['modeState must not carry prototype-pollution keys'];
  const errors: string[] = [];
  for (const key of Object.keys(value)) {
    if (!MODE_STATE_KEYS.has(key)) errors.push(`modeState.${key} is not allowed`);
  }
  if (value.version !== 1) errors.push('modeState.version must be 1');
  const {status} = value;
  const statusOk = typeof status === 'string' && MODE_STATE_STATUSES.has(status);
  if (!statusOk) errors.push('modeState.status must be declared | absent | unavailable');

  const {acts} = value;
  let actCount = -1;
  if (!isPlainObjectLike(acts)) {
    errors.push('modeState.acts must be a plain object');
  } else if (!hasNoProtoKeys(acts)) {
    errors.push('modeState.acts must not carry prototype-pollution keys');
  } else {
    actCount = Object.keys(acts).length;
    for (const [id, entry] of Object.entries(acts)) {
      if (!Object.hasOwn(COGNITIVE_ACTS, id)) errors.push(`modeState.acts.${id} is not a registered cognitive act`);
      else errors.push(...validateModeStateActEntry(id, entry));
    }
  }

  const {scopePaths, scopeRevision} = value;
  if (scopePaths !== null && (!Array.isArray(scopePaths) || scopePaths.some((p) => typeof p !== 'string' || p.length === 0))) {
    errors.push('modeState.scopePaths must be null or an array of non-empty strings');
  }
  if (scopeRevision !== null && (typeof scopeRevision !== 'number' || !Number.isInteger(scopeRevision) || scopeRevision < 1)) {
    errors.push('modeState.scopeRevision must be null or an integer >= 1');
  }
  if ((scopePaths === null) !== (scopeRevision === null)) {
    errors.push('modeState.scopePaths and modeState.scopeRevision must both be null or both be set');
  }
  const {latestSituationClass} = value;
  if (latestSituationClass !== null
    && (typeof latestSituationClass !== 'string' || !Object.hasOwn(SITUATION_CLASS_TABLE, latestSituationClass))) {
    errors.push('modeState.latestSituationClass must be null or a known situation class');
  }
  errors.push(...validateModeStateTimeMap('waiversByRule', value.waiversByRule));
  errors.push(...validateModeStateTimeMap('remindersByRule', value.remindersByRule));
  errors.push(...validateModeStateText('declareHint', value.declareHint));
  errors.push(...validateModeStateText('waiveHint', value.waiveHint));
  errors.push(...validateModeStateText('suggestedFile', value.suggestedFile));

  const reason = value.unavailableReason;
  if (status === 'unavailable') {
    if (typeof reason !== 'string' || reason.length === 0 || reason.length > MODE_STATE_REASON_MAX) {
      errors.push(`modeState.unavailableReason must be a non-empty string of at most ${MODE_STATE_REASON_MAX} characters when unavailable`);
    }
    if (value.declareHint !== null) errors.push('modeState.declareHint must be null when unavailable');
    if (value.waiveHint !== null) errors.push('modeState.waiveHint must be null when unavailable');
  } else if (reason !== undefined) {
    errors.push('modeState.unavailableReason is only allowed when status is unavailable');
  }
  if ((status === 'unavailable' || status === 'absent') && actCount > 0) {
    errors.push(`modeState.acts must be empty when ${status}`);
  }
  if (status === 'absent' && scopePaths !== null) errors.push('modeState.scopePaths must be null when absent');
  return errors;
}

function isNullOrNonNegativeFinite(value: unknown): boolean {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

// ── canonicalizeToolKind (baseline alias table, spec §4.4) ──────────────────
//
// PRI-634-F: the table moved to tool-semantic-baseline.ts (host-neutral
// generic vocabulary only) so canonicalizeToolKind and the host-layered
// ToolSemanticRegistry read ONE table. canonicalizeToolKind itself stays
// baseline-only — host-aware callers use buildToolSemanticRegistry().

export function canonicalizeToolKind(toolName: unknown): CanonicalKind {
  if (typeof toolName !== 'string') return 'other';
  // ERR-076: Object.hasOwn guards against inherited Object.prototype keys
  // (__proto__, constructor, toString, hasOwnProperty, ...) that direct
  // indexing would otherwise leak as non-CanonicalKind values (e.g. the
  // Object.prototype object, the Object constructor function). Without this
  // guard `TOOL_ALIAS['__proto__']` returns Object.prototype, not undefined.
  if (!Object.hasOwn(TOOL_ALIAS, toolName)) return 'other';
  const hit = TOOL_ALIAS[toolName];
  return hit !== undefined ? hit : 'other';
}

// ── validators ─────────────────────────────────────────────────────────────

export function validateRuleToolCallRecord(value: unknown): ValidationResult {
  if (!isPlainObjectLike(value)) {
    return { valid: false, errors: ['record must be a plain object'] };
  }
  if (!hasNoProtoKeys(value)) {
    return { valid: false, errors: ['record must not carry prototype-pollution keys'] };
  }
  const errors: string[] = [];

  if (!isFiniteNumber(value.sequenceId)) {
    errors.push('sequenceId must be a finite number');
  }
  const {toolName} = value;
  if (typeof toolName !== 'string' || toolName.length === 0) {
    errors.push('toolName must be a non-empty string');
  }
  const {canonicalKind} = value;
  if (typeof canonicalKind !== 'string' || !CANONICAL_KINDS.has(canonicalKind)) {
    errors.push('canonicalKind must be a valid CanonicalKind');
  }
  const {normalizedPath} = value;
  if (normalizedPath !== null && typeof normalizedPath !== 'string') {
    errors.push('normalizedPath must be a string or null');
  }
  if (!isPlainObjectLike(value.paramsSummary)) {
    errors.push('paramsSummary must be a plain object');
  }
  const {outcome} = value;
  if (typeof outcome !== 'string' || !TOOL_OUTCOMES.has(outcome)) {
    errors.push('outcome must be success | failure | blocked | unknown');
  }
  const allowedKeys = new Set(['sequenceId', 'toolName', 'canonicalKind', 'normalizedPath', 'paramsSummary', 'outcome', 'callIdentityRelation', 'targetEvidence']);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) errors.push('unknown RuleToolCallRecord key: ' + key);
  }
  for (const forbiddenIdentityKey of ['toolUseId', 'tool_use_id', 'toolCallId', 'tool_call_id', 'callId', 'call_id', 'turnId', 'turn_id', 'runId', 'run_id']) {
    if (Object.hasOwn(value, forbiddenIdentityKey)) {
      errors.push(`${forbiddenIdentityKey} must not be exposed on RuleToolCallRecord`);
    }
  }
  const {callIdentityRelation} = value;
  if (callIdentityRelation !== undefined
    && (typeof callIdentityRelation !== 'string' || !CALL_IDENTITY_RELATIONS.has(callIdentityRelation))) {
    errors.push('callIdentityRelation must be distinct_from_current | unproven when present');
  }
  const {targetEvidence} = value;
  if (targetEvidence !== undefined
    && (typeof targetEvidence !== 'string' || !TARGET_EVIDENCE_KINDS.has(targetEvidence))) {
    errors.push('targetEvidence must be a valid RuleTargetEvidence when present');
  }

  return fail(errors);
}

export function validateRuleHistoryWindow(value: unknown): ValidationResult {
  if (!isPlainObjectLike(value)) {
    return { valid: false, errors: ['history window must be a plain object'] };
  }
  if (!hasNoProtoKeys(value)) {
    return { valid: false, errors: ['history window must not carry prototype-pollution keys'] };
  }
  const errors: string[] = [];

  const {status} = value;
  if (typeof status !== 'string' || !HISTORY_STATUSES.has(status)) {
    errors.push('status must be available | unavailable');
  }
  const {unavailableReason} = value;
  if (unavailableReason !== undefined && typeof unavailableReason !== 'string') {
    errors.push('unavailableReason must be a string or undefined');
  }
  if (typeof value.truncated !== 'boolean') {
    errors.push('truncated must be a boolean');
  }
  const {calls} = value;
  if (!Array.isArray(calls)) {
    errors.push('calls must be an array');
  } else {
    for (let i = 0; i < calls.length; i++) {
      const recordResult = validateRuleToolCallRecord(calls[i]);
      if (!recordResult.valid) {
        errors.push(`calls[${i}] invalid: ${recordResult.errors.join('; ')}`);
      }
    }
  }

  return fail(errors);
}

export function validateRuleBehaviorFacts(value: unknown): ValidationResult {
  if (!isPlainObjectLike(value)) {
    return { valid: false, errors: ['facts must be a plain object'] };
  }
  if (!hasNoProtoKeys(value)) {
    return { valid: false, errors: ['facts must not carry prototype-pollution keys'] };
  }
  const errors: string[] = [];

  const {priorReadOfTarget} = value;
  if (typeof priorReadOfTarget !== 'string' || !EVIDENCE_STATES.has(priorReadOfTarget)) {
    errors.push('priorReadOfTarget must be yes | no | unknown');
  }
  if (!isNullOrNonNegativeFinite(value.readCount)) {
    errors.push('readCount must be a non-negative finite number or null');
  }
  if (!isNullOrNonNegativeFinite(value.writeCount)) {
    errors.push('writeCount must be a non-negative finite number or null');
  }
  if (!isNullOrNonNegativeFinite(value.uniqueWritePathCount)) {
    errors.push('uniqueWritePathCount must be a non-negative finite number or null');
  }
  if (!isNullOrNonNegativeFinite(value.sameActionBlockCount)) {
    errors.push('sameActionBlockCount must be a non-negative finite number or null');
  }
  if (Object.hasOwn(value, 'designGate') && !isDesignGateFact(value.designGate)) {
    errors.push('designGate must be a valid versioned host fact');
  }
  if (Object.hasOwn(value, 'sessionWriteTargets')) {
    errors.push(...validateSessionWriteTargets(value.sessionWriteTargets));
  }
  if (Object.hasOwn(value, 'modeState')) {
    errors.push(...validateModeState(value.modeState));
  }

  return fail(errors);
}

export function validateRuleContextV2(value: unknown): ValidationResult {
  if (!isPlainObjectLike(value)) {
    return { valid: false, errors: ['context must be a plain object'] };
  }
  if (!hasNoProtoKeys(value)) {
    return { valid: false, errors: ['context must not carry prototype-pollution keys'] };
  }
  const errors: string[] = [];

  if (value.version !== 2) {
    errors.push('version must be 2');
  }

  const historyResult = validateRuleHistoryWindow(value.history);
  if (!historyResult.valid) {
    errors.push(`history invalid: ${historyResult.errors.join('; ')}`);
  }
  const factsResult = validateRuleBehaviorFacts(value.facts);
  if (!factsResult.valid) {
    errors.push(`facts invalid: ${factsResult.errors.join('; ')}`);
  }

  // Unavailable invariant (acceptance C): when history.status === 'unavailable',
  // facts MUST be the canonical unavailable posture — priorReadOfTarget='unknown'
  // and every count null. Any drift is rejected so downstream gates can't be
  // fooled by a host that fabricates numbers while claiming history is missing.
  const {history} = value;
  const {facts} = value;
  if (
    historyResult.valid &&
    factsResult.valid &&
    isPlainObjectLike(history) &&
    isPlainObjectLike(facts) &&
    history.status === 'unavailable'
  ) {
    if (facts.priorReadOfTarget !== 'unknown') {
      errors.push('unavailable invariant: priorReadOfTarget must be "unknown" when history is unavailable');
    }
    if (facts.readCount !== null) {
      errors.push('unavailable invariant: readCount must be null when history is unavailable');
    }
    if (facts.writeCount !== null) {
      errors.push('unavailable invariant: writeCount must be null when history is unavailable');
    }
    if (facts.uniqueWritePathCount !== null) {
      errors.push('unavailable invariant: uniqueWritePathCount must be null when history is unavailable');
    }
    if (facts.sameActionBlockCount !== null) {
      errors.push('unavailable invariant: sameActionBlockCount must be null when history is unavailable');
    }
  }

  return fail(errors);
}

// ── computeBehaviorFacts (pure) ────────────────────────────────────────────

export function computeBehaviorFacts(window: RuleHistoryWindow, targetPath: string | null, sameActionBlockCount: number | null): RuleBehaviorFacts;
export function computeBehaviorFacts(window: RuleHistoryWindow, target: RuleBehaviorFactsTarget, sameActionBlockCount: number | null): RuleBehaviorFacts;
export function computeBehaviorFacts(
  window: RuleHistoryWindow,
  target: string | null | RuleBehaviorFactsTarget,
  sameActionBlockCount: number | null,
): RuleBehaviorFacts {
  const targetPath = target !== null && typeof target === 'object' ? target.path : target;
  const currentTargetEvidence = target !== null && typeof target === 'object' ? target.evidence : undefined;
  if (window.status === 'unavailable') {
    return {
      priorReadOfTarget: 'unknown',
      readCount: null,
      writeCount: null,
      uniqueWritePathCount: null,
      sameActionBlockCount: null,
    };
  }

  let readCount = 0;
  let writeCount = 0;
  const writePaths = new Set<string>();
  let priorReadOfTarget: EvidenceState = targetPath === null || currentTargetEvidence !== 'structured_path' ? 'unknown' : 'no';
  let unprovenReadEvidence = false;
  let unprovenWriteEvidence = false;

  const {calls} = window;
  for (const call of calls) {
    const kind = call.canonicalKind;
    if (kind === 'read' || kind === 'search') {
      readCount++;
      const positiveMatch = currentTargetEvidence === 'structured_path'
        && call.targetEvidence === 'structured_path'
        && call.normalizedPath === targetPath;
      if (positiveMatch) {
        priorReadOfTarget = 'yes';
      } else if (currentTargetEvidence === 'structured_path' && call.targetEvidence !== 'structured_path') {
        unprovenReadEvidence = true;
      }
    } else if (kind === 'write') {
      writeCount++;
      if (call.targetEvidence === 'structured_path' && typeof call.normalizedPath === 'string' && call.normalizedPath.length > 0) {
        writePaths.add(call.normalizedPath);
      } else if (call.targetEvidence !== 'no_target') {
        unprovenWriteEvidence = true;
      }
    }
  }
  if (currentTargetEvidence === 'structured_path' && priorReadOfTarget === 'no' && unprovenReadEvidence) {
    priorReadOfTarget = 'unknown';
  }

  return {
    priorReadOfTarget,
    readCount,
    writeCount,
    uniqueWritePathCount: unprovenWriteEvidence ? null : writePaths.size,
    sameActionBlockCount,
  };
}

/**
 * Production history-completeness posture: execute/other rows and truncation
 * mean the visible window cannot prove exact negative/count facts, even though
 * computeBehaviorFacts can mechanically count the visible rows. Keep this
 * degradation in core so live assembly, replay packing, and recovery probes
 * cannot drift into different epistemic meanings for the same history.
 */
export function computeConservativeBehaviorFacts(window: RuleHistoryWindow, targetPath: string | null, sameActionBlockCount: number | null): RuleBehaviorFacts;
export function computeConservativeBehaviorFacts(window: RuleHistoryWindow, target: RuleBehaviorFactsTarget, sameActionBlockCount: number | null): RuleBehaviorFacts;
export function computeConservativeBehaviorFacts(
  window: RuleHistoryWindow,
  target: string | null | RuleBehaviorFactsTarget,
  sameActionBlockCount: number | null,
): RuleBehaviorFacts {
  const incomplete = window.truncated || window.calls.some((call) => call.canonicalKind === 'execute' || call.canonicalKind === 'other');
  if (incomplete) {
    return {
      priorReadOfTarget: 'unknown',
      readCount: null,
      writeCount: null,
      uniqueWritePathCount: null,
      sameActionBlockCount: null,
    };
  }
  if (target !== null && typeof target === 'object') {
    return computeBehaviorFacts(window, target, sameActionBlockCount);
  }
  return computeBehaviorFacts(window, target, sameActionBlockCount);
}

// ── UNAVAILABLE_RULE_CONTEXT sentinel (deep-frozen) ────────────────────────
//
// The canonical "host gave us no history" context. Downstream code compares
// against this (or checks history.status) instead of null-checking, so the
// unavailable posture is always well-typed. Deep-frozen so a buggy host cannot
// mutate the shared sentinel and poison every subsequent rule evaluation.

const _UNAVAILABLE_FACTS: RuleBehaviorFacts = {
  priorReadOfTarget: 'unknown',
  readCount: null,
  writeCount: null,
  uniqueWritePathCount: null,
  sameActionBlockCount: null,
};
Object.freeze(_UNAVAILABLE_FACTS);

const _UNAVAILABLE_HISTORY: RuleHistoryWindow = {
  status: 'unavailable',
  unavailableReason: 'host did not provide a history window',
  truncated: false,
  calls: [],
};
Object.freeze(_UNAVAILABLE_HISTORY.calls);
Object.freeze(_UNAVAILABLE_HISTORY);

const _UNAVAILABLE_VALUE: RuleContextV2 = {
  version: 2,
  history: _UNAVAILABLE_HISTORY,
  facts: _UNAVAILABLE_FACTS,
};
Object.freeze(_UNAVAILABLE_VALUE);

export const UNAVAILABLE_RULE_CONTEXT: Readonly<RuleContextV2> = _UNAVAILABLE_VALUE;
