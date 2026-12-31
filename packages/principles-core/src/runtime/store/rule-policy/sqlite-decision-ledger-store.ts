/**
 * Decision_Ledger: what each rule-policy decided, the per-session applicability
 * counters behind the trigger rate, and the Owner's labels with the test cases
 * they produce (Requirement 13; design.md §14). Lives in the governance
 * workspace state.db next to Mode_Store and reuses the existing SqliteConnection.
 *
 * Append-only: `policy_decisions`, `policy_labels` and `policy_label_cases` refuse
 * ordinary UPDATE and `INSERT OR REPLACE`. The one narrow exception is the
 * one-way `advisory_delivered` receipt bit, which the host sets after the
 * reminder is verifiably handed to the model. Labels and cases refuse DELETE. Decisions may
 * only be deleted once older than a 7-day floor, so the retention purge
 * (`purgeDecisionsOlderThan`) is the only way a decision ever disappears, and it
 * never deletes the decisions of a still-active shadow activation.
 * `policy_session_counters` can only increase; compact pruning evidence keeps
 * only ranges and counts of deleted judgments.
 *
 * Write path: validate -> refuse unredactable secrets -> sanitize every string ->
 * fit the size budget -> insert -> read the row back through the read validation.
 * Read path: every row is re-validated; a damaged row throws `record_corrupt`,
 * it is never skipped (rc-3).
 *
 * CALLERS MUST DEGRADE WRITE FAILURES TO A WARNING. A ledger write that fails
 * (`store_busy`, `sanitization_invalid`, ...) must never change a gate verdict
 * (Requirement 13.6); the gate logs a warn and carries on.
 *
 * Tool arguments are never stored (Requirement 13.3): the snapshot holds only the
 * values of catalog facts the expression referenced, redacted, and size-capped.
 */
import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { isFactId } from '../../internalization/rule-policy/fact-catalog.js';
import type { ExprTrace } from '../../internalization/rule-policy/rule-expression.js';
import type { ValidationError } from '../../internalization/rule-policy/cognitive-acts.js';
import type { SqliteConnection } from '../sqlite-connection.js';
import {
  checkHostSessionId,
  isHostKind,
  isIsoTimestamp,
  type ModeHostKind,
} from '../mode-declaration/sqlite-mode-declaration-store.js';
import {
  findUnredactableSecret,
  isPlainRecord,
  sanitizeJsonValue,
  type JsonValue,
} from '../store-json-sanitizer.js';

export type PolicyDecisionMode = 'live' | 'shadow' | 'challenger';
export type PolicyDecisionConclusion = 'unknown' | 'satisfied' | 'waived' | 'observe' | 'remind' | 'block';
/**
 * Result of the trigger expression. `false` is stored only for observe/remind/block, which a scope
 * check can produce while the trigger itself was false. Explicit non-triggers carry a trace marker.
 */
export type PolicyDecisionExprResult = 'true' | 'false' | 'unknown';
export type PolicyLabelTargetKind = 'decision' | 'session' | 'declaration';
export type PolicyLabelValue = 'correct_block' | 'false_positive' | 'missed' | 'substantive' | 'perfunctory' | 'unclear';
export type PolicyLabelActorKind = 'owner' | 'offline_review';
export type PolicyCaseExpect = 'trigger' | 'no_trigger';

export type DecisionLedgerErrorCode =
  | 'invalid_input'
  | 'session_id_invalid'
  | 'sanitization_invalid'
  | 'store_busy'
  | 'retention_floor'
  | 'duplicate_case'
  | 'record_corrupt';

/** Typed failure. `code` is the machine reason; `nextAction` tells the caller what to do about it. */
export class DecisionLedgerStoreError extends Error {
  private fieldIssues: readonly ValidationError[] = [];

  constructor(
    readonly code: DecisionLedgerErrorCode,
    message: string,
    readonly nextAction: string,
  ) {
    super(message);
    this.name = 'DecisionLedgerStoreError';
  }

  /** Field-level problems behind a validation failure; empty for other failures. */
  get issues(): readonly ValidationError[] {
    return this.fieldIssues;
  }

  withIssues(issues: readonly ValidationError[]): this {
    this.fieldIssues = issues;
    return this;
  }
}

/** Facts the expression referenced, keyed by catalog fact id. Values are plain JSON. */
export type DecisionFactsSnapshot = Readonly<Record<string, unknown>>;

export interface DecisionMissing {
  /** Act ids the obligation still lacks. */
  acts: readonly string[];
  /** Ids of custom checks that were not answered. */
  customChecks: readonly string[];
}

export interface RecordDecisionInput {
  ruleId: string;
  ruleLineageId: string;
  artifactId: string;
  activationId: string;
  mode: PolicyDecisionMode;
  hostKind: ModeHostKind;
  projectWorkspacePath: string;
  hostSessionId: string;
  /** Native physical tool-call id; replay of the same physical call is idempotent. */
  toolCallId: string;
  exprResult: PolicyDecisionExprResult;
  conclusion: PolicyDecisionConclusion;
  missing: DecisionMissing;
  trace: ExprTrace;
  facts: DecisionFactsSnapshot;
  advisoryDelivered: boolean;
}

/** An evaluation trace as stored: list parts may have been shortened, then `truncated` is true. */
export interface StoredPolicyTrace {
  conditions: readonly JsonValue[];
  unknownFacts: readonly JsonValue[];
  notes: readonly string[];
  truncated: boolean;
}

export interface PolicyDecisionRecord {
  decisionId: string;
  ruleId: string;
  ruleLineageId: string;
  artifactId: string;
  activationId: string;
  mode: PolicyDecisionMode;
  hostKind: ModeHostKind;
  projectWorkspacePath: string;
  hostSessionId: string;
  toolCallId: string;
  decidedAt: string;
  exprResult: PolicyDecisionExprResult;
  conclusion: PolicyDecisionConclusion;
  missing: { acts: readonly string[]; customChecks: readonly string[] };
  trace: StoredPolicyTrace;
  facts: Readonly<Record<string, JsonValue>>;
  advisoryDelivered: boolean;
}

export interface BumpApplicableInput {
  ruleId: string;
  mode: PolicyDecisionMode;
  hostSessionId: string;
}

export interface DecisionSessionWindow {
  /** Only decisions at or after this time count. */
  since: Date;
  /** Only decisions with one of these conclusions count; must not be empty. */
  conclusions: readonly PolicyDecisionConclusion[];
}

export interface AddLabelInput {
  ruleLineageId: string;
  targetKind: PolicyLabelTargetKind;
  targetId: string;
  label: PolicyLabelValue;
  /** 1 to 500 characters when present. */
  note?: string;
  actorKind: PolicyLabelActorKind;
  /** Required for `owner`, forbidden for `offline_review`. */
  ownerId?: string;
}

export interface PolicyLabelRecord {
  labelId: string;
  ruleLineageId: string;
  targetKind: PolicyLabelTargetKind;
  targetId: string;
  label: PolicyLabelValue;
  note: string | null;
  actorKind: PolicyLabelActorKind;
  ownerId: string | null;
  createdAt: string;
}

export interface AddLabelCaseInput {
  ruleLineageId: string;
  labelId: string;
  facts: DecisionFactsSnapshot;
  expect: PolicyCaseExpect;
  description: string;
}

export interface PolicyLabelCaseRecord {
  caseId: string;
  ruleLineageId: string;
  labelId: string;
  facts: Readonly<Record<string, JsonValue>>;
  expect: PolicyCaseExpect;
  description: string;
  createdAt: string;
}

export const DECISION_FACTS_MAX_BYTES = 4096;
export const DECISION_TRACE_MAX_BYTES = 8192;
export const LABEL_NOTE_MAX_CHARS = 500;
/** `policy_decisions` rows younger than this cannot be deleted (trigger floor; equals the trajectory retention minimum). */
export const DECISION_RETENTION_FLOOR_DAYS = 7;

const MODES: readonly PolicyDecisionMode[] = ['live', 'shadow', 'challenger'];
const CONCLUSIONS: readonly PolicyDecisionConclusion[] = ['unknown', 'satisfied', 'waived', 'observe', 'remind', 'block'];
const TARGET_KINDS: readonly PolicyLabelTargetKind[] = ['decision', 'session', 'declaration'];
const LABELS: readonly PolicyLabelValue[] = ['correct_block', 'false_positive', 'missed', 'substantive', 'perfunctory', 'unclear'];
const ACTOR_KINDS: readonly PolicyLabelActorKind[] = ['owner', 'offline_review'];
const CASE_EXPECTS: readonly PolicyCaseExpect[] = ['trigger', 'no_trigger'];
const LIST_MAX = 1000;
const MISSING_MAX_ITEMS = 50;
const MISSING_MAX_CHARS = 200;
const TRUNCATED_LIST_ITEMS = 10;
const TRACE_CAP_LADDER: readonly number[] = [10, 5, 2, 1, 0];
const TRACE_NOTES_MAX = 10;
const MAX_JSON_DEPTH = 40;

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isOneOf<T extends string>(options: readonly T[], value: unknown): value is T {
  return options.some((option) => option === value);
}

function isJsonValue(value: unknown, depth: number): value is JsonValue {
  if (depth > MAX_JSON_DEPTH) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.every((item) => isJsonValue(item, depth + 1));
  }
  if (isPlainRecord(value)) return Object.values(value).every((entry) => isJsonValue(entry, depth + 1));
  return false;
}

function invalid(message: string, nextAction: string, issues: readonly ValidationError[] = []): DecisionLedgerStoreError {
  return new DecisionLedgerStoreError('invalid_input', message, nextAction).withIssues(issues);
}

function formatIssues(issues: readonly ValidationError[]): string {
  const shown = issues.slice(0, 5).map((issue) => `${issue.path}: ${issue.message}`);
  const extra = issues.length - shown.length;
  return extra > 0 ? `${shown.join('; ')}; and ${extra} more` : shown.join('; ');
}

function corrupt(detail: string, where: string): DecisionLedgerStoreError {
  return new DecisionLedgerStoreError(
    'record_corrupt',
    `Stored policy ledger record is damaged (${where}): ${detail}`,
    'Treat the ledger as unavailable for this read and ask the Owner to inspect state.db; do not edit the row by hand.',
  );
}

function checkSession(projectWorkspacePath: unknown, hostSessionId: unknown): { projectWorkspacePath: string; hostSessionId: string } {
  if (!isNonEmptyString(projectWorkspacePath)) {
    throw invalid('projectWorkspacePath must be a non-empty string.', 'Pass the project directory of the session.');
  }
  const session = checkHostSessionId(hostSessionId);
  if (!session.ok) {
    throw new DecisionLedgerStoreError(
      'session_id_invalid',
      `Host session id refused: ${session.reason}.`,
      'Use the session id the host reports for this session; do not guess one.',
    );
  }
  return { projectWorkspacePath, hostSessionId: session.sessionId };
}

function checkClock(now: unknown): string {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw invalid('now must be a valid Date.', 'Pass the current time.');
  }
  return now.toISOString();
}

function checkLimit(limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > LIST_MAX) {
    throw invalid(`limit must be an integer from 1 to ${LIST_MAX}.`, 'Pass a limit in range.');
  }
  return limit;
}

function checkId(value: unknown, field: string): string {
  if (!isNonEmptyString(value)) throw invalid(`${field} must be a non-empty string.`, `Pass ${field}.`);
  return value;
}

// ─── Write-side shaping ──────────────────────────────────────────────────────

function readMissing(value: unknown, issues: ValidationError[]): { acts: string[]; customChecks: string[] } {
  const result: { acts: string[]; customChecks: string[] } = { acts: [], customChecks: [] };
  if (!isPlainRecord(value)) {
    issues.push({ path: 'missing', message: 'must be an object { acts, customChecks }' });
    return result;
  }
  for (const key of ['acts', 'customChecks'] as const) {
    const list = value[key];
    if (!Array.isArray(list)) {
      issues.push({ path: `missing.${key}`, message: 'must be an array of strings' });
      continue;
    }
    const items: unknown[] = list;
    if (items.length > MISSING_MAX_ITEMS) issues.push({ path: `missing.${key}`, message: `has more than ${MISSING_MAX_ITEMS} items` });
    items.forEach((item, index) => {
      if (!isNonEmptyString(item) || item.length > MISSING_MAX_CHARS) {
        issues.push({ path: `missing.${key}[${index}]`, message: `must be a string of 1 to ${MISSING_MAX_CHARS} characters` });
      } else {
        result[key].push(item);
      }
    });
  }
  return result;
}

function checkFactKeys(facts: unknown, path: string, issues: ValidationError[]): void {
  if (!isPlainRecord(facts)) {
    issues.push({ path, message: 'must be an object keyed by catalog fact id' });
    return;
  }
  for (const key of Object.keys(facts)) {
    if (!isFactId(key)) issues.push({ path: `${path}.${key}`, message: 'is not a catalog fact id' });
  }
}

function checkTraceShape(trace: unknown, issues: ValidationError[]): void {
  if (!isPlainRecord(trace)) {
    issues.push({ path: 'trace', message: 'must be an evaluation trace object' });
    return;
  }
  for (const key of ['conditions', 'unknownFacts', 'notes'] as const) {
    if (!Array.isArray(trace[key])) issues.push({ path: `trace.${key}`, message: 'must be an array' });
  }
}

function exprConclusionIssue(exprResult: unknown, conclusion: unknown): string | null {
  if (conclusion === 'unknown') return exprResult === 'unknown' ? null : 'conclusion unknown requires exprResult unknown';
  if (conclusion === 'observe' || conclusion === 'remind' || conclusion === 'block') {
    return exprResult === 'true' || exprResult === 'false' ? null : `conclusion ${conclusion} requires exprResult true or false`;
  }
  if (isOneOf(CONCLUSIONS, conclusion)) return exprResult === 'true' ? null : `conclusion ${conclusion} requires exprResult true`;
  return null;
}

function collectDecisionIssues(input: RecordDecisionInput): { issues: ValidationError[]; missing: { acts: string[]; customChecks: string[] } } {
  const issues: ValidationError[] = [];
  for (const field of ['ruleId', 'ruleLineageId', 'artifactId', 'activationId', 'toolCallId'] as const) {
    if (!isNonEmptyString(input[field])) issues.push({ path: field, message: 'must be a non-empty string' });
  }
  if (!isOneOf(MODES, input.mode)) issues.push({ path: 'mode', message: `must be one of ${MODES.join(', ')}` });
  if (!isHostKind(input.hostKind)) issues.push({ path: 'hostKind', message: 'must be openclaw, codex or workbuddy' });
  if (!isOneOf(CONCLUSIONS, input.conclusion)) issues.push({ path: 'conclusion', message: `must be one of ${CONCLUSIONS.join(', ')}` });
  if (input.exprResult !== 'true' && input.exprResult !== 'false' && input.exprResult !== 'unknown') {
    issues.push({ path: 'exprResult', message: 'must be true, false or unknown' });
  } else {
    const mismatch = exprConclusionIssue(input.exprResult, input.conclusion);
    if (mismatch !== null) issues.push({ path: 'conclusion', message: mismatch });
  }
  if (typeof input.advisoryDelivered !== 'boolean') issues.push({ path: 'advisoryDelivered', message: 'must be a boolean' });
  checkFactKeys(input.facts, 'facts', issues);
  checkTraceShape(input.trace, issues);
  return { issues, missing: readMissing(input.missing, issues) };
}

/** Throws `sanitization_invalid` naming the field (never the value) when it holds a secret the sanitizer cannot redact. */
function assertNoUnredactableSecret(value: unknown, field: string): void {
  const finding = findUnredactableSecret(value, field, 0);
  if (finding !== null) {
    throw new DecisionLedgerStoreError(
      'sanitization_invalid',
      `${finding.fieldPath} contains ${finding.label}, which cannot be redacted and would stay in the ledger.`,
      'Nothing was recorded. Remove the secret from the listed field before recording again.',
    );
  }
}

function sanitizeValue(value: unknown, field: string, projectRoot: string): JsonValue {
  const outcome = sanitizeJsonValue(value, projectRoot, { skipUndefinedProperties: true });
  if (outcome.ok) return outcome.value;
  const why = outcome.reason === 'too_deep' ? 'is nested too deeply to be sanitized' : `holds a ${outcome.valueType}, which cannot be stored`;
  throw new DecisionLedgerStoreError(
    'sanitization_invalid',
    `${field} ${why}.`,
    'Nothing was recorded. Pass JSON-compatible values only.',
  );
}

function sanitizeFacts(facts: unknown, field: string, projectRoot: string): Record<string, JsonValue> {
  const sanitized = sanitizeValue(facts, field, projectRoot);
  if (typeof sanitized !== 'object' || sanitized === null || Array.isArray(sanitized)) {
    throw invalid(`${field} must be an object.`, 'Pass facts keyed by catalog fact id.');
  }
  return Object.fromEntries(Object.entries(sanitized));
}

function jsonBytes(value: unknown): number {
  return byteLength(JSON.stringify(value));
}

/** Shortens one list fact to its first items and says so; leaves everything else alone. */
function shortenListFact(value: JsonValue): JsonValue {
  if (!Array.isArray(value) || value.length <= TRUNCATED_LIST_ITEMS) return value;
  return { items: value.slice(0, TRUNCATED_LIST_ITEMS), total: value.length, truncated: true };
}

function isTruncationMarker(value: JsonValue): boolean {
  return isPlainRecord(value) && value.truncated === true && Object.keys(value).length === 1;
}

/**
 * Fits a facts snapshot into the byte budget. First pass: shorten list facts (largest first) to
 * their first 10 items. Second pass: replace the largest remaining fact with `{ truncated: true }`.
 */
function fitFacts(facts: Record<string, JsonValue>): Record<string, JsonValue> {
  const fitted: Record<string, JsonValue> = { ...facts };
  const byLargest = (): [string, JsonValue][] => Object.entries(fitted).sort(([, a], [, b]) => jsonBytes(b) - jsonBytes(a));
  for (const [key, value] of byLargest()) {
    if (jsonBytes(fitted) <= DECISION_FACTS_MAX_BYTES) return fitted;
    fitted[key] = shortenListFact(value);
  }
  while (jsonBytes(fitted) > DECISION_FACTS_MAX_BYTES) {
    const target = byLargest().find(([, value]) => !isTruncationMarker(value));
    if (target === undefined) {
      throw invalid(
        `facts snapshot is larger than ${DECISION_FACTS_MAX_BYTES} bytes even with every fact truncated.`,
        'Record only the facts the expression referenced.',
      );
    }
    fitted[target[0]] = { truncated: true };
  }
  return fitted;
}

function asJsonList(value: unknown): readonly JsonValue[] {
  return Array.isArray(value) ? value.filter((item): item is JsonValue => isJsonValue(item, 0)) : [];
}

/** Fits a trace into the byte budget by shortening `conditions` and `unknownFacts` in steps; notes are kept as long as they fit. */
function fitTrace(trace: JsonValue): StoredPolicyTrace {
  const parts: Record<string, unknown> = isPlainRecord(trace) ? trace : {};
  const conditions = asJsonList(parts.conditions);
  const unknownFacts = asJsonList(parts.unknownFacts);
  const notes = asJsonList(parts.notes).filter((note): note is string => typeof note === 'string');
  const whole: StoredPolicyTrace = { conditions, unknownFacts, notes, truncated: false };
  if (jsonBytes(whole) <= DECISION_TRACE_MAX_BYTES) return whole;
  const candidates: StoredPolicyTrace[] = TRACE_CAP_LADDER.map((cap) => ({
    conditions: conditions.slice(0, cap),
    unknownFacts: unknownFacts.slice(0, cap),
    notes: notes.slice(0, TRACE_NOTES_MAX),
    truncated: true,
  }));
  candidates.push({ conditions: [], unknownFacts: [], notes: [], truncated: true });
  const fits = candidates.find((candidate) => jsonBytes(candidate) <= DECISION_TRACE_MAX_BYTES);
  if (fits === undefined) throw invalid('trace cannot be reduced to the size budget.', 'Pass a standard evaluation trace.');
  return fits;
}

// ─── Read-side validation ────────────────────────────────────────────────────

function parseJson(text: string, where: string, field: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw corrupt(`${field} is not valid JSON (${error instanceof Error ? error.message : String(error)})`, where);
  }
}

function readFactsObject(text: string, where: string): Record<string, JsonValue> {
  const field = 'facts_json';
  if (byteLength(text) > DECISION_FACTS_MAX_BYTES) throw corrupt(`${field} is larger than ${DECISION_FACTS_MAX_BYTES} bytes`, where);
  const parsed = parseJson(text, where, field);
  if (!isPlainRecord(parsed)) throw corrupt(`${field} is not a JSON object`, where);
  const result: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(parsed)) {
    if (!isFactId(key)) throw corrupt(`${field} key "${key}" is not a catalog fact id`, where);
    if (!isJsonValue(entry, 0)) throw corrupt(`${field}.${key} is not a JSON value`, where);
    result[key] = entry;
  }
  return result;
}

function readStringList(value: unknown, where: string, field: string): string[] {
  if (!Array.isArray(value)) throw corrupt(`${field} is not an array`, where);
  const items: unknown[] = value;
  return items.map((item) => {
    if (typeof item !== 'string') throw corrupt(`${field} holds a non-string`, where);
    return item;
  });
}

function readJsonList(value: unknown, where: string, field: string): JsonValue[] {
  if (!Array.isArray(value)) throw corrupt(`${field} is not an array`, where);
  const items: unknown[] = value;
  return items.map((item) => {
    if (!isJsonValue(item, 0)) throw corrupt(`${field} holds a non-JSON value`, where);
    return item;
  });
}

function readMissingJson(text: string, where: string): { acts: string[]; customChecks: string[] } {
  const parsed = parseJson(text, where, 'missing_json');
  if (!isPlainRecord(parsed)) throw corrupt('missing_json is not an object', where);
  return {
    acts: readStringList(parsed.acts, where, 'missing_json.acts'),
    customChecks: readStringList(parsed.customChecks, where, 'missing_json.customChecks'),
  };
}

function readTraceJson(text: string, where: string): StoredPolicyTrace {
  if (byteLength(text) > DECISION_TRACE_MAX_BYTES) throw corrupt(`trace_json is larger than ${DECISION_TRACE_MAX_BYTES} bytes`, where);
  const parsed = parseJson(text, where, 'trace_json');
  if (!isPlainRecord(parsed)) throw corrupt('trace_json is not an object', where);
  if (parsed.truncated !== undefined && typeof parsed.truncated !== 'boolean') throw corrupt('trace_json.truncated is not a boolean', where);
  return {
    conditions: readJsonList(parsed.conditions, where, 'trace_json.conditions'),
    unknownFacts: readJsonList(parsed.unknownFacts, where, 'trace_json.unknownFacts'),
    notes: readStringList(parsed.notes, where, 'trace_json.notes'),
    truncated: parsed.truncated === true,
  };
}

const DECISION_COLUMNS = [
  'decision_id', 'rule_id', 'rule_lineage_id', 'artifact_id', 'activation_id', 'mode', 'host_kind',
  'project_workspace_path', 'host_session_id', 'tool_call_id', 'decided_at', 'expr_result', 'conclusion',
  'missing_json', 'trace_json', 'facts_json', 'advisory_delivered',
] as const;

/** Receipt notes are a read projection; the original decision JSON is never rewritten. */
function traceWithPushbackReceipt(
  trace: StoredPolicyTrace,
  receipt: { readonly status: unknown; readonly detail: unknown },
  projectRoot: string,
): StoredPolicyTrace {
  const { status, detail } = receipt;
  if (status === undefined || status === null) return trace; // old, note-only verdicts
  if (status !== 'reserved' && status !== 'pending_verification' && status !== 'failed'
    && status !== 'accepted' && status !== 'settled') throw corrupt('unknown pushback receipt status', 'decision receipt');
  // Receipt details previously flowed through the trace sanitizer before display.
  // Keep that same boundary when projecting the independent receipt.
  const sanitized = typeof detail === 'string' && findUnredactableSecret(detail, 'receipt.detail', 0) === null
    ? sanitizeValue(detail, 'receipt.detail', projectRoot) : null;
  const cleanDetail = typeof sanitized === 'string' ? sanitized : null;
  const notes = status === 'reserved' || status === 'pending_verification'
    ? ['pushback_send_unverified']
    : status === 'failed'
      ? [`pushback_failed:${cleanDetail ?? 'unknown'}`]
      : ['pushback_sent', ...(cleanDetail === null ? [] : [cleanDetail])];
  return { ...trace, notes: [...trace.notes, ...notes] };
}

function parseDecisionRow(value: unknown): PolicyDecisionRecord {
  if (!isPlainRecord(value)) throw corrupt('row is not an object', 'a decision row');
  const where = `decision ${typeof value.decision_id === 'string' ? value.decision_id : '?'}`;
  for (const column of DECISION_COLUMNS) {
    if (value[column] === undefined || value[column] === null) throw corrupt(`column ${column} is missing`, where);
  }
  const { mode, host_kind: hostKind, expr_result: exprResult, conclusion } = value;
  if (!isNonEmptyString(value.decision_id) || !isNonEmptyString(value.rule_id) || !isNonEmptyString(value.rule_lineage_id)
    || !isNonEmptyString(value.artifact_id) || !isNonEmptyString(value.activation_id)
    || !isNonEmptyString(value.project_workspace_path) || !isNonEmptyString(value.tool_call_id)) {
    throw corrupt('an identifier column is empty or not text', where);
  }
  if (!isOneOf(MODES, mode)) throw corrupt(`mode "${String(mode)}" is unknown`, where);
  if (!isHostKind(hostKind)) throw corrupt(`host_kind "${String(hostKind)}" is unknown`, where);
  if (!checkHostSessionId(value.host_session_id).ok) throw corrupt('host_session_id is not a valid session id', where);
  if (typeof value.host_session_id !== 'string') throw corrupt('host_session_id is not text', where);
  if (typeof value.decided_at !== 'string' || !isIsoTimestamp(value.decided_at)) throw corrupt('decided_at is not an ISO timestamp', where);
  if (exprResult !== 'true' && exprResult !== 'false' && exprResult !== 'unknown') throw corrupt(`expr_result "${String(exprResult)}" is not recorded for decisions`, where);
  if (!isOneOf(CONCLUSIONS, conclusion)) throw corrupt(`conclusion "${String(conclusion)}" is unknown`, where);
  const mismatch = exprConclusionIssue(exprResult, conclusion);
  if (mismatch !== null) throw corrupt(mismatch, where);
  if (value.advisory_delivered !== 0 && value.advisory_delivered !== 1) throw corrupt('advisory_delivered is not 0 or 1', where);
  if (typeof value.missing_json !== 'string' || typeof value.trace_json !== 'string' || typeof value.facts_json !== 'string') {
    throw corrupt('a JSON column is not text', where);
  }
  return {
    decisionId: value.decision_id,
    ruleId: value.rule_id,
    ruleLineageId: value.rule_lineage_id,
    artifactId: value.artifact_id,
    activationId: value.activation_id,
    mode,
    hostKind,
    projectWorkspacePath: value.project_workspace_path,
    hostSessionId: value.host_session_id,
    toolCallId: value.tool_call_id,
    decidedAt: value.decided_at,
    exprResult,
    conclusion,
    missing: readMissingJson(value.missing_json, where),
    trace: traceWithPushbackReceipt(readTraceJson(value.trace_json, where), {
      status: value.pushback_receipt_status, detail: value.pushback_receipt_detail,
    }, value.project_workspace_path),
    facts: readFactsObject(value.facts_json, where),
    advisoryDelivered: value.advisory_delivered === 1,
  };
}

function parseLabelRow(value: unknown): PolicyLabelRecord {
  if (!isPlainRecord(value)) throw corrupt('row is not an object', 'a label row');
  const where = `label ${typeof value.label_id === 'string' ? value.label_id : '?'}`;
  const { target_kind: targetKind, label, actor_kind: actorKind, owner_id: ownerId, note } = value;
  if (!isNonEmptyString(value.label_id) || !isNonEmptyString(value.rule_lineage_id) || !isNonEmptyString(value.target_id)) {
    throw corrupt('an identifier column is empty or not text', where);
  }
  if (!isOneOf(TARGET_KINDS, targetKind)) throw corrupt(`target_kind "${String(targetKind)}" is unknown`, where);
  if (!isOneOf(LABELS, label)) throw corrupt(`label "${String(label)}" is unknown`, where);
  if (!isOneOf(ACTOR_KINDS, actorKind)) throw corrupt(`actor_kind "${String(actorKind)}" is unknown`, where);
  if (typeof value.created_at !== 'string' || !isIsoTimestamp(value.created_at)) throw corrupt('created_at is not an ISO timestamp', where);
  if (note !== null && (typeof note !== 'string' || note.trim().length === 0 || note.length > LABEL_NOTE_MAX_CHARS)) {
    throw corrupt(`note is not null or 1 to ${LABEL_NOTE_MAX_CHARS} characters`, where);
  }
  if (actorKind === 'owner' && !isNonEmptyString(ownerId)) throw corrupt('an owner label has no owner_id', where);
  if (actorKind === 'offline_review' && ownerId !== null) throw corrupt('an offline_review label carries an owner_id', where);
  return {
    labelId: value.label_id,
    ruleLineageId: value.rule_lineage_id,
    targetKind,
    targetId: value.target_id,
    label,
    note,
    actorKind,
    ownerId: typeof ownerId === 'string' ? ownerId : null,
    createdAt: value.created_at,
  };
}

function parseCaseRow(value: unknown): PolicyLabelCaseRecord {
  if (!isPlainRecord(value)) throw corrupt('row is not an object', 'a label case row');
  const where = `case ${typeof value.case_id === 'string' ? value.case_id : '?'}`;
  if (!isNonEmptyString(value.case_id) || !isNonEmptyString(value.rule_lineage_id) || !isNonEmptyString(value.label_id)
    || !isNonEmptyString(value.description)) {
    throw corrupt('an identifier or description column is empty or not text', where);
  }
  if (!isOneOf(CASE_EXPECTS, value.expect)) throw corrupt(`expect "${String(value.expect)}" is unknown`, where);
  if (typeof value.created_at !== 'string' || !isIsoTimestamp(value.created_at)) throw corrupt('created_at is not an ISO timestamp', where);
  if (typeof value.facts_json !== 'string') throw corrupt('facts_json is not text', where);
  return {
    caseId: value.case_id,
    ruleLineageId: value.rule_lineage_id,
    labelId: value.label_id,
    facts: readFactsObject(value.facts_json, where),
    expect: value.expect,
    description: value.description,
    createdAt: value.created_at,
  };
}

function readCount(row: unknown, column: string): number {
  const count = isPlainRecord(row) ? row[column] : undefined;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    throw corrupt(`${column} query returned an unexpected shape`, 'an aggregate query');
  }
  return count;
}

function sqliteErrorCode(error: unknown): string | null {
  return isPlainRecord(error) && typeof error.code === 'string' ? error.code : null;
}

function translateWriteError(error: unknown): unknown {
  if (error instanceof DecisionLedgerStoreError) return error;
  const code = sqliteErrorCode(error);
  if (code !== null && code.startsWith('SQLITE_BUSY')) {
    return new DecisionLedgerStoreError(
      'store_busy',
      'state.db is locked by another writer; nothing was written.',
      'Nothing was written; the same call can be retried. A gate must log a warning and keep its verdict.',
    );
  }
  if (error instanceof Error && /retention floor/.test(error.message)) {
    return new DecisionLedgerStoreError(
      'retention_floor',
      `Decisions younger than ${DECISION_RETENTION_FLOOR_DAYS} days cannot be purged; nothing was deleted.`,
      `Use a cutoff at least ${DECISION_RETENTION_FLOOR_DAYS} days in the past.`,
    );
  }
  return error;
}

function checkOwner(input: AddLabelInput): string | null {
  if (input.actorKind === 'owner') {
    if (!isNonEmptyString(input.ownerId)) throw invalid('An owner label needs ownerId.', 'Pass the Owner identity.');
    return input.ownerId;
  }
  if (input.ownerId !== undefined) throw invalid('An offline_review label must not carry an ownerId.', 'Drop ownerId.');
  return null;
}

/** A 1-to-500-character text (label note, case description): secrets refused, the rest redacted. */
function cleanText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > LABEL_NOTE_MAX_CHARS) {
    throw invalid(`${field} must be 1 to ${LABEL_NOTE_MAX_CHARS} characters.`, `Pass a ${field} within the limit.`);
  }
  assertNoUnredactableSecret(value, field);
  const clean = sanitizeValue(value, field, '');
  if (typeof clean !== 'string' || clean.trim().length === 0 || clean.length > LABEL_NOTE_MAX_CHARS) {
    throw new DecisionLedgerStoreError(
      'sanitization_invalid',
      `${field} is empty or too long once sensitive text is redacted.`,
      'Nothing was recorded. Write the text without secrets or absolute paths.',
    );
  }
  return clean;
}
// Optional internal evidence: opening an existing state.db must not change its baseline.
function ensureRetentionAccounting(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS policy_decision_retention (
      rule_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      host_session_id TEXT NOT NULL,
      deleted_count INTEGER NOT NULL DEFAULT 0,
      first_deleted_at TEXT,
      last_deleted_at TEXT,
      uncertain INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (rule_id, mode, host_session_id)
    )
  `);
}

function hasRetentionAccounting(db: Database): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'policy_decision_retention'").get() !== undefined;
}

/** Standalone row/counter writes cannot prove one row per applicable judgment. */
function noteUnpairedDecisionWrite(db: Database, { ruleId, mode, hostSessionId }: BumpApplicableInput): void {
  ensureRetentionAccounting(db);
  db.prepare(`
    INSERT INTO policy_decision_retention (rule_id, mode, host_session_id, uncertain) VALUES (?, ?, ?, 1)
    ON CONFLICT(rule_id, mode, host_session_id) DO UPDATE SET uncertain = 1
  `).run(ruleId, mode, hostSessionId);
}

/** The caller holds the same write transaction as the following DELETE. */
function accountForPurgedDecisions(db: Database, cutoff: string): void {
  ensureRetentionAccounting(db);
  db.prepare(`
    WITH removed AS (
      SELECT d.rule_id, d.mode, d.host_session_id, COUNT(*) AS n,
        MIN(d.decided_at) AS earliest, MAX(d.decided_at) AS latest
      FROM policy_decisions d
      WHERE d.decided_at < ? AND NOT EXISTS (
        SELECT 1 FROM activations a WHERE a.activation_id = d.activation_id
          AND a.action = 'code_tool_hook_shadow_activate' AND a.deactivated_at IS NULL
      )
      GROUP BY d.rule_id, d.mode, d.host_session_id
    )
    INSERT INTO policy_decision_retention
      (rule_id, mode, host_session_id, deleted_count, first_deleted_at, last_deleted_at, uncertain)
    SELECT r.rule_id, r.mode, r.host_session_id, r.n, r.earliest, r.latest,
      CASE WHEN coalesce(c.applicable_count, 0) <> coalesce(p.deleted_count, 0) + (
        SELECT COUNT(*) FROM policy_decisions d
        WHERE d.rule_id = r.rule_id AND d.mode = r.mode AND d.host_session_id = r.host_session_id
      ) THEN 1 ELSE 0 END
    FROM removed r
    LEFT JOIN policy_session_counters c USING (rule_id, mode, host_session_id)
    LEFT JOIN policy_decision_retention p USING (rule_id, mode, host_session_id)
    WHERE TRUE
    ON CONFLICT(rule_id, mode, host_session_id) DO UPDATE SET
      deleted_count = policy_decision_retention.deleted_count + excluded.deleted_count,
      first_deleted_at = MIN(coalesce(policy_decision_retention.first_deleted_at, excluded.first_deleted_at), excluded.first_deleted_at),
      last_deleted_at = MAX(coalesce(policy_decision_retention.last_deleted_at, excluded.last_deleted_at), excluded.last_deleted_at),
      uncertain = MAX(policy_decision_retention.uncertain, excluded.uncertain)
  `).run(cutoff);
}

// ─── Turn-end pushback sends (SPEC-PD-RULE-POLICY-IMPACT-001 R3) ─────────────
//
// Original evaluations are immutable; the outcome of an external send is not.
// Persist the entire turn and its optional send slot before any dispatch. This
// table links the selected evaluation to its independently evolving receipt.

/**
 * Where a pushback stands. `reserved`: its sender has not reported yet.
 * `pending_verification`: the sender never reported and is gone, so whether the pushback
 * went out is unknown. `failed` is the only state that does not count against the cap.
 */
export type PushbackSendStatus = 'reserved' | 'accepted' | 'failed' | 'settled' | 'pending_verification';

/** What the sender reports about a pushback it took a slot for; `reserved` and `pending_verification` are not reported, only observed. */
export type PushbackSendOutcome = 'accepted' | 'failed' | 'settled';

export interface PushbackSendRecord {
  readonly pushbackKey: string;
  readonly status: PushbackSendStatus;
  /** Settlement note for an accepted or settled send, the failure reason for a failed one; else null. */
  readonly detail: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TurnEndPushbackReservationInput {
  /** One per turn; a replay of the same turn carries the same key and is refused. */
  readonly pushbackKey: string;
  readonly hostKind: ModeHostKind;
  readonly projectWorkspacePath: string;
  readonly hostSessionId: string;
  /** ISO start of the day the cap counts over. */
  readonly dayStart: string;
  readonly ruleId: string;
  readonly activationId: string;
  /** Pushbacks this session may receive in that day. */
  readonly cap: number;
}

export type TurnEndPushbackReservation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'cap_reached' }
  | { readonly ok: false; readonly reason: 'already_reserved'; readonly existing: PushbackSendRecord };

const PUSHBACK_SEND_DDL = `
CREATE TABLE IF NOT EXISTS policy_pushback_sends (
  pushback_key TEXT PRIMARY KEY,
  host_kind TEXT NOT NULL,
  project_workspace_path TEXT NOT NULL,
  host_session_id TEXT NOT NULL,
  day_start TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  decision_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('reserved','accepted','failed','settled','pending_verification')),
  detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS policy_pushback_sends_cap_idx
  ON policy_pushback_sends (host_kind, project_workspace_path, host_session_id, day_start, status);
`;

function hasLinkedPushbackReceipts(db: Database): boolean {
  return db.prepare("SELECT 1 FROM pragma_table_info('policy_pushback_sends') WHERE name='decision_id'").get() !== undefined;
}

/** Forward-readable extension of the state schema. The reservation store creates it when a turn first needs it. */
export function ensurePolicyPushbackSendsSchema(connection: SqliteConnection): void {
  const db = connection.getDb();
  db.exec(PUSHBACK_SEND_DDL);
  if (!hasLinkedPushbackReceipts(db)) db.exec('ALTER TABLE policy_pushback_sends ADD COLUMN decision_id TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS policy_pushback_sends_decision_idx ON policy_pushback_sends(decision_id) WHERE decision_id IS NOT NULL');
}

const PUSHBACK_KEY_MAX_CHARS = 300;
const PUSHBACK_DETAIL_MAX_CHARS = 200;
const DELETE_CHARACTER_CODE = 0x7f;

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === DELETE_CHARACTER_CODE) return true;
  }
  return false;
}

function checkPushbackKey(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > PUSHBACK_KEY_MAX_CHARS || hasControlCharacters(value)) {
    throw invalid('pushbackKey must be a non-empty string of at most 300 characters without control characters.', 'Pass the key the turn-end hook derives from the session and the turn.');
  }
  return value;
}

function checkPushbackCap(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw invalid('cap must be a positive integer.', 'Pass the daily pushback cap the policy configures.');
  }
  return value;
}

function isPushbackSendOutcome(value: string): value is PushbackSendOutcome {
  return value === 'accepted' || value === 'failed' || value === 'settled';
}

function isPushbackSendStatus(value: string): value is PushbackSendStatus {
  return value === 'reserved' || isPushbackSendOutcome(value) || value === 'pending_verification';
}

function parsePushbackSendRow(row: unknown): PushbackSendRecord {
  if (!isPlainRecord(row) || typeof row.pushback_key !== 'string' || typeof row.status !== 'string' || !isPushbackSendStatus(row.status)
    || typeof row.created_at !== 'string' || !isIsoTimestamp(row.created_at) || typeof row.updated_at !== 'string' || !isIsoTimestamp(row.updated_at)) {
    throw invalid('Stored pushback send record is damaged.', 'Inspect policy_pushback_sends for this workspace.');
  }
  return {
    pushbackKey: row.pushback_key,
    status: row.status,
    detail: typeof row.detail === 'string' ? row.detail : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readPushbackSend(db: Database, pushbackKey: string): PushbackSendRecord | null {
  const row: unknown = db.prepare('SELECT pushback_key, status, detail, created_at, updated_at FROM policy_pushback_sends WHERE pushback_key = ?').get(pushbackKey);
  return row === undefined ? null : parsePushbackSendRow(row);
}

/** Append-only decision history, session counters, labels and label cases over the existing state.db connection. */
export class SqliteDecisionLedgerStore {
  constructor(private readonly connection: SqliteConnection) {}

  /** A feedback label judges a live tool-call block verdict, not an achieved intervention. */
  static isBlockLabelEligible(input: {
    readonly mode: unknown;
    readonly conclusion: unknown;
    readonly toolCallId: unknown;
    readonly trace: unknown;
  }): boolean {
    if (input.mode !== 'live' || input.conclusion !== 'block'
      || !isNonEmptyString(input.toolCallId)
      || input.toolCallId.startsWith('turn_end:')) return false;
    try {
      const trace = typeof input.trace === 'string' ? readTraceJson(input.trace, 'block label decision') : input.trace;
      return isPlainRecord(trace) && Array.isArray(trace.notes)
        && trace.notes.every((note) => typeof note === 'string')
        && !trace.notes.includes('evaluation_point:turn_end');
    } catch {
      // A malformed historical trace remains readable as a verdict, not a label target.
      return false;
    }
  }

  /** Records one verdict. Returns the stored row, read back through the same validation as every later reader. */
  recordDecision(input: RecordDecisionInput, now: Date): PolicyDecisionRecord {
    return this.persistDecision(input, now, false).record;
  }

  /** Production gate: decide and count exactly once under the same immediate transaction. */
  recordApplicable(input: RecordDecisionInput, now: Date): { record: PolicyDecisionRecord; inserted: boolean } {
    return this.persistDecision(input, now, true);
  }

  /** Original verdict for one physical call in this rule/mode; never infer identity from time. */
  getPhysicalCallDecision(input: Pick<RecordDecisionInput, 'hostKind' | 'projectWorkspacePath' | 'hostSessionId' | 'toolCallId' | 'ruleId' | 'mode'>): PolicyDecisionRecord | null {
    const session = checkSession(input.projectWorkspacePath, input.hostSessionId);
    const existing: unknown = this.connection.getDb().prepare(`
      SELECT * FROM policy_decisions
      WHERE host_kind = ? AND project_workspace_path = ? AND host_session_id = ?
        AND tool_call_id = ? AND rule_id = ? AND mode = ?
    `).get(input.hostKind, session.projectWorkspacePath, session.hostSessionId, input.toolCallId, input.ruleId, input.mode);
    return existing === undefined ? null : parseDecisionRow(existing);
  }

  private persistDecision(input: RecordDecisionInput, now: Date, count: boolean) {
    const decidedAt = checkClock(now);
    const session = checkSession(input.projectWorkspacePath, input.hostSessionId);
    const { issues, missing } = collectDecisionIssues(input);
    if (issues.length > 0) {
      throw invalid(`Decision is not valid: ${formatIssues(issues)}`, 'Fix the listed fields and record again.', issues);
    }
    assertNoUnredactableSecret(input.facts, 'facts');
    assertNoUnredactableSecret(input.trace, 'trace');
    assertNoUnredactableSecret(missing, 'missing');
    const root = session.projectWorkspacePath;
    const facts = fitFacts(sanitizeFacts(input.facts, 'facts', root));
    const trace = fitTrace(sanitizeValue(input.trace, 'trace', root));
    const cleanMissing = sanitizeValue(missing, 'missing', root);
    const decisionId = randomUUID();
    return this.write(() => {
      const db = this.connection.getDb();
      const record = this.getPhysicalCallDecision(input);
      if (record !== null) {
        if (record.activationId !== input.activationId || record.artifactId !== input.artifactId
          || record.ruleLineageId !== input.ruleLineageId || record.exprResult !== input.exprResult
          || (count && record.conclusion !== input.conclusion) || JSON.stringify(record.facts) !== JSON.stringify(facts)) {
          throw invalid('physical_call_identity_conflict', 'Inspect the host call ID and active rule revision before replaying.');
        }
        return { record, inserted: false };
      }
      db.prepare(`
        INSERT INTO policy_decisions (
          decision_id, rule_id, rule_lineage_id, artifact_id, activation_id, mode, host_kind,
          project_workspace_path, host_session_id, tool_call_id, decided_at, expr_result, conclusion,
          missing_json, trace_json, facts_json, advisory_delivered
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        decisionId, input.ruleId, input.ruleLineageId, input.artifactId, input.activationId, input.mode, input.hostKind,
        session.projectWorkspacePath, session.hostSessionId, input.toolCallId, decidedAt, input.exprResult, input.conclusion,
        JSON.stringify(cleanMissing), JSON.stringify(trace), JSON.stringify(facts), input.advisoryDelivered ? 1 : 0,
      );
      if (count) {
        this.persistApplicable(input, now, false);
      } else {
        noteUnpairedDecisionWrite(db, { ruleId: input.ruleId, mode: input.mode, hostSessionId: session.hostSessionId });
      }
      return { record: parseDecisionRow(db.prepare('SELECT * FROM policy_decisions WHERE decision_id = ?').get(decisionId)), inserted: true };
    });
  }

  /** Counts one applicable judgment of a rule in a session (trigger-rate denominator). Returns the new count. */
  bumpApplicable(input: BumpApplicableInput, now: Date): number {
    return this.persistApplicable(input, now, true);
  }

  private persistApplicable(input: BumpApplicableInput, now: Date, unpaired: boolean): number {
    const at = checkClock(now);
    const ruleId = checkId(input.ruleId, 'ruleId');
    if (!isOneOf(MODES, input.mode)) throw invalid(`mode must be one of ${MODES.join(', ')}.`, 'Pass the rule mode.');
    const session = checkHostSessionId(input.hostSessionId);
    if (!session.ok) {
      throw new DecisionLedgerStoreError(
        'session_id_invalid',
        `Host session id refused: ${session.reason}.`,
        'Use the session id the host reports for this session; do not guess one.',
      );
    }
    const db = this.connection.getDb();
    const bump = db.transaction((): number => {
      const updated = db.prepare(`
        UPDATE policy_session_counters SET applicable_count = applicable_count + 1, last_at = ?
        WHERE rule_id = ? AND mode = ? AND host_session_id = ?
      `).run(at, ruleId, input.mode, session.sessionId);
      if (updated.changes === 0) {
        db.prepare(`
          INSERT INTO policy_session_counters (rule_id, mode, host_session_id, applicable_count, first_at, last_at)
          VALUES (?, ?, ?, 1, ?, ?)
        `).run(ruleId, input.mode, session.sessionId, at, at);
      }
      if (unpaired) noteUnpairedDecisionWrite(db, { ruleId, mode: input.mode, hostSessionId: session.sessionId });
      return readCount(
        db.prepare('SELECT applicable_count FROM policy_session_counters WHERE rule_id = ? AND mode = ? AND host_session_id = ?')
          .get(ruleId, input.mode, session.sessionId),
        'applicable_count',
      );
    });
    try {
      return bump.immediate();
    } catch (error) {
      throw translateWriteError(error);
    }
  }

  /**
   * Delivered live reminder times per rule for one host/session, oldest first. Only
   * `advisory_delivered = 1` counts, and a physical `tool_call_id` counts once even if
   * the host replays the gate for that call. Undelivered reminders never escalate.
   */
  listRemindersForSession({ hostKind, projectWorkspacePath, hostSessionId, beforeToolCallId }: { hostKind: ModeHostKind; projectWorkspacePath: string; hostSessionId: string; beforeToolCallId?: string }): Record<string, string[]> {
    if (!isHostKind(hostKind)) throw invalid('hostKind must be openclaw, codex or workbuddy.', 'Pass the host that owns the session id.');
    const key = checkSession(projectWorkspacePath, hostSessionId);
    const rows: unknown[] = this.connection.getDb().prepare(`
      SELECT rule_id, tool_call_id, decided_at FROM policy_decisions d
      WHERE host_kind = ? AND project_workspace_path = ? AND host_session_id = ?
        AND mode = 'live' AND conclusion = 'remind' AND advisory_delivered = 1
        AND NOT EXISTS (SELECT 1 FROM activations a WHERE a.activation_id=d.activation_id
          AND (a.artifact_id <> d.artifact_id OR a.activated_at > d.decided_at OR a.deactivated_at IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM policy_decisions prior WHERE prior.host_kind=d.host_kind
          AND prior.project_workspace_path=d.project_workspace_path AND prior.host_session_id=d.host_session_id
          AND prior.tool_call_id=? AND prior.rule_id=d.rule_id AND prior.mode=d.mode AND prior.rowid <= d.rowid)
      ORDER BY decided_at ASC, rowid ASC
    `).all(hostKind, key.projectWorkspacePath, key.hostSessionId, beforeToolCallId ?? null);
    const reminders = new Map<string, string[]>();
    const counted = new Set<string>();
    for (const row of rows) {
      if (!isPlainRecord(row) || !isNonEmptyString(row.rule_id) || !isNonEmptyString(row.tool_call_id)
        || typeof row.decided_at !== 'string' || !isIsoTimestamp(row.decided_at)) {
        throw corrupt('reminder row has a missing or mistyped column', 'a reminder row');
      }
      const physical = `${row.rule_id}\u0000${row.tool_call_id}`;
      if (counted.has(physical)) continue;
      counted.add(physical);
      const times = reminders.get(row.rule_id) ?? [];
      times.push(row.decided_at);
      reminders.set(row.rule_id, times);
    }
    return Object.fromEntries(reminders);
  }

  /**
   * Records host confirmation that the reminder of one physical call reached the model.
   * This is deliberately not a general update path: the schema trigger permits only the
   * one-way receipt bit flip and every decision field remains immutable.
   */
  markAdvisoryDelivered(input: {
    hostKind: ModeHostKind;
    projectWorkspacePath: string;
    hostSessionId: string;
    toolCallId: string;
    /** Exactly the rules whose complete reminder text reached the host channel. */
    ruleIds: readonly string[];
  }): readonly string[] {
    if (!isHostKind(input.hostKind)) throw invalid('hostKind must be openclaw, codex or workbuddy.', 'Pass the host that owns the session id.');
    const key = checkSession(input.projectWorkspacePath, input.hostSessionId);
    const toolCallId = checkId(input.toolCallId, 'toolCallId');
    if (!Array.isArray(input.ruleIds)) throw invalid('ruleIds must be an array.', 'Pass the rule ids carried by the gate advisory metadata.');
    const wanted = new Set(input.ruleIds.map((ruleId) => checkId(ruleId, 'ruleIds[]')));
    if (wanted.size === 0) return [];
    return this.write(() => {
      const db = this.connection.getDb();
      const rows: unknown[] = db.prepare(`
        SELECT decision_id, rule_id FROM policy_decisions
        WHERE host_kind = ? AND project_workspace_path = ? AND host_session_id = ? AND tool_call_id = ?
          AND mode = 'live' AND conclusion = 'remind' AND advisory_delivered = 0
        ORDER BY rule_id ASC
      `).all(input.hostKind, key.projectWorkspacePath, key.hostSessionId, toolCallId);
      const targets = rows.map((row) => {
        if (!isPlainRecord(row) || !isNonEmptyString(row.decision_id) || !isNonEmptyString(row.rule_id)) throw corrupt('delivery target row is malformed', 'an advisory receipt write');
        return { decisionId: row.decision_id, ruleId: row.rule_id };
      }).filter((row) => wanted.has(row.ruleId));
      if (targets.length === 0) return [];
      const update = db.prepare('UPDATE policy_decisions SET advisory_delivered = 1 WHERE decision_id = ? AND advisory_delivered = 0');
      for (const target of targets) update.run(target.decisionId);
      return targets.map((target) => target.ruleId);
    });
  }

  /** A read-only capability check also works on workspaces with the pre-receipt schema. */
  static hasLinkedPushbackReceipts(connection: SqliteConnection): boolean {
    return hasLinkedPushbackReceipts(connection.getDb());
  }

  private decisionReadSource(): string {
    return hasLinkedPushbackReceipts(this.connection.getDb())
      ? 'SELECT d.*, s.status AS pushback_receipt_status, s.detail AS pushback_receipt_detail FROM policy_decisions d LEFT JOIN policy_pushback_sends s ON s.decision_id = d.decision_id'
      : 'SELECT d.* FROM policy_decisions d';
  }

  /** Bounded Owner drill-down. Filter the activation before parsing any unrelated rows. */
  listActivationEvents(scope: {
    activationId: string; artifactId: string; ruleId: string; ruleLineageId: string; mode: PolicyDecisionMode;
    since: Date; until: Date; unknownOnly: boolean; page: number;
  }): PolicyDecisionRecord[] {
    if (!Number.isSafeInteger(scope.page) || scope.page < 1 || scope.page > 10000) {
      throw invalid('Invalid event page', 'Choose a page from 1 to 10000.');
    }
    const rows: unknown[] = this.connection.getDb().prepare(`
      ${this.decisionReadSource()}
      WHERE d.activation_id = ? AND d.artifact_id = ? AND d.rule_id = ? AND d.rule_lineage_id = ?
        AND d.mode = ? AND d.decided_at BETWEEN ? AND ? AND (? = 0 OR d.conclusion = 'unknown')
      ORDER BY d.decided_at DESC, d.rowid DESC LIMIT 21 OFFSET ?
    `).all(scope.activationId, scope.artifactId, scope.ruleId, scope.ruleLineageId, scope.mode,
      checkClock(scope.since), checkClock(scope.until), Number(scope.unknownOnly), (scope.page - 1) * 20);
    return rows.map(parseDecisionRow);
  }

  getDecision(decisionId: string): PolicyDecisionRecord | null {
    const id = checkId(decisionId, 'decisionId');
    const row: unknown = this.connection.getDb().prepare(`${this.decisionReadSource()} WHERE d.decision_id = ?`).get(id);
    return row === undefined ? null : parseDecisionRow(row);
  }

  /** Decisions of one rule lineage at or after `since`, newest first. */
  listDecisionsForRule(ruleLineageId: string, since: Date, limit: number): PolicyDecisionRecord[] {
    const lineage = checkId(ruleLineageId, 'ruleLineageId');
    const from = checkClock(since);
    const rows: unknown[] = this.connection.getDb().prepare(`
      ${this.decisionReadSource()} WHERE d.rule_lineage_id = ? AND d.decided_at >= ?
      ORDER BY d.decided_at DESC, d.rowid DESC LIMIT ?
    `).all(lineage, from, checkLimit(limit));
    return rows.map(parseDecisionRow);
  }

  /**
   * Every decision in one rule lineage's window, newest first, without a display cap.
   * Challenger comparison is a measurement, not a sample: newer shadow rows must not
   * crowd older live/challenger pairs out before the caller filters modes.
   */
  listDecisionsForRuleLineageInWindow(ruleLineageId: string, since: Date): PolicyDecisionRecord[] {
    const lineage = checkId(ruleLineageId, 'ruleLineageId');
    const from = checkClock(since);
    const rows: unknown[] = this.connection.getDb().prepare(`
      ${this.decisionReadSource()}
      WHERE d.rule_lineage_id = ? AND d.decided_at >= ?
      ORDER BY d.decided_at DESC, d.rowid DESC
    `).all(lineage, from);
    return rows.map(parseDecisionRow);
  }

  /**
   * Every decision of one mode in one rule version's window, newest first.
   * Metrics must not derive from a bounded mixed-mode list: newer shadow rows
   * would otherwise crowd older live rows out before the caller filters.
   * The key is the versioned ruleId, not the lineage: evidence from a superseded
   * version must not make its replacement look refinement-worthy before the
   * replacement has accumulated behavior of its own.
   */
  listDecisionsForRuleVersionInWindow(ruleId: string, mode: PolicyDecisionMode, since: Date): PolicyDecisionRecord[] {
    const rule = checkId(ruleId, 'ruleId');
    if (!isOneOf(MODES, mode)) throw invalid(`mode must be one of ${MODES.join(', ')}.`, 'Pass the rule mode.');
    const from = checkClock(since);
    const rows: unknown[] = this.connection.getDb().prepare(`
      ${this.decisionReadSource()}
      WHERE d.rule_id = ? AND d.mode = ? AND d.decided_at >= ?
      ORDER BY d.decided_at DESC, d.rowid DESC
    `).all(rule, mode, from);
    return rows.map(parseDecisionRow);
  }

  /** Decisions of one session, newest first. */
  listDecisionsForSession(projectWorkspacePath: string, hostSessionId: string, limit: number): PolicyDecisionRecord[] {
    const key = checkSession(projectWorkspacePath, hostSessionId);
    const rows: unknown[] = this.connection.getDb().prepare(`
      ${this.decisionReadSource()} WHERE d.project_workspace_path = ? AND d.host_session_id = ?
      ORDER BY d.decided_at DESC, d.rowid DESC LIMIT ?
    `).all(key.projectWorkspacePath, key.hostSessionId, checkLimit(limit));
    return rows.map(parseDecisionRow);
  }

  /**
   * Count physical judgments by event time. Returns `null` when session counters
   * overlapping the window prove per-event history is incomplete (e.g., retention
   * pruning deleted rows inside the requested window), so callers never divide by
   * a truncated subset or fall back to unwindowed aggregate counters.
   */
  countApplicableJudgements(ruleId: string, mode: PolicyDecisionMode, { since, until }: { since: Date; until: Date }): number | null {
    const rule = checkId(ruleId, 'ruleId');
    if (!isOneOf(MODES, mode)) throw invalid(`mode must be one of ${MODES.join(', ')}.`, 'Pass the rule mode.');
    const from = checkClock(since);
    const to = checkClock(until);
    const db = this.connection.getDb();
    // In WAL, a concurrent retention sweep cannot change the rows between the
    // completeness check and the denominator read.
    return db.transaction(() => {
      const incomplete = hasRetentionAccounting(db)
        ? db.prepare(`
          SELECT 1 FROM policy_decision_retention p
          WHERE p.rule_id = ? AND p.mode = ? AND p.first_deleted_at <= ? AND p.last_deleted_at >= ?
          UNION ALL
          SELECT 1 FROM policy_session_counters c
          LEFT JOIN policy_decision_retention p USING (rule_id, mode, host_session_id)
          WHERE c.rule_id = ? AND c.mode = ? AND c.last_at >= ? AND c.first_at <= ?
            AND ((p.uncertain = 1 AND p.deleted_count > 0) OR c.applicable_count > coalesce(p.deleted_count, 0) + (
              SELECT COUNT(*) FROM policy_decisions d
              WHERE d.rule_id = c.rule_id AND d.mode = c.mode AND d.host_session_id = c.host_session_id
            ))
          LIMIT 1
        `).get(rule, mode, to, from, rule, mode, from, to)
        : db.prepare(`
          SELECT 1 FROM policy_session_counters c
          WHERE c.rule_id = ? AND c.mode = ? AND c.last_at >= ? AND c.first_at <= ?
            AND c.applicable_count > (
              SELECT COUNT(*) FROM policy_decisions d
              WHERE d.rule_id = c.rule_id AND d.mode = c.mode AND d.host_session_id = c.host_session_id
            )
          LIMIT 1
        `).get(rule, mode, from, to);
      if (incomplete !== undefined) return null;
      const row: unknown = db.prepare(`
        SELECT COUNT(*) AS n FROM policy_decisions WHERE rule_id = ? AND mode = ? AND decided_at >= ? AND decided_at <= ?
      `).get(rule, mode, from, to);
      return readCount(row, 'n');
    })();
  }

  /** Distinct sessions with at least one decision of the rule in the window (trigger-rate numerator). */
  countDecisionSessions(ruleId: string, mode: PolicyDecisionMode, window: DecisionSessionWindow): number {
    const { since, conclusions } = window;
    const rule = checkId(ruleId, 'ruleId');
    if (!isOneOf(MODES, mode)) throw invalid(`mode must be one of ${MODES.join(', ')}.`, 'Pass the rule mode.');
    if (conclusions.length === 0 || !conclusions.every((conclusion) => isOneOf(CONCLUSIONS, conclusion))) {
      throw invalid('conclusions must be a non-empty list of known conclusions.', 'Pass the conclusions to count.');
    }
    const row: unknown = this.connection.getDb().prepare(`
      SELECT COUNT(DISTINCT host_session_id) AS n FROM policy_decisions
      WHERE rule_id = ? AND mode = ? AND decided_at >= ? AND conclusion IN (${conclusions.map(() => '?').join(', ')})
    `).get(rule, mode, checkClock(since), ...conclusions);
    return readCount(row, 'n');
  }

  /**
   * Retention purge: deletes decisions decided before `cutoff`, recording only the range and
   * count of deleted rows in the same transaction. Decisions of a still-active shadow
   * activation are exempt and counted in the result rather than skipped silently: the shadow evidence summary refuses aggregate-only
   * history, so pruning an unpromoted rule's rows would lock it out of promotion until the Owner
   * restarts the observation. The delete trigger refuses rows younger than the 7-day floor, so a
   * cutoff inside the floor fails with `retention_floor` and deletes nothing.
   */
  purgeDecisionsOlderThan(cutoff: Date): { purged: number; retainedForActiveShadow: { activations: number; decisions: number } } {
    const before = checkClock(cutoff);
    return this.write(() => {
      const db = this.connection.getDb();
      const protectedIds = db.prepare(`
        SELECT COUNT(*) AS n FROM activations
        WHERE action = 'code_tool_hook_shadow_activate' AND deactivated_at IS NULL
      `).get();
      // Both counts, pruning evidence, and the physical deletion use the same write snapshot.
      const retained: unknown = db.prepare(`
        SELECT COUNT(*) AS n FROM policy_decisions d WHERE d.decided_at < ? AND EXISTS (
          SELECT 1 FROM activations a WHERE a.activation_id = d.activation_id
            AND a.action = 'code_tool_hook_shadow_activate' AND a.deactivated_at IS NULL
        )
      `).get(before);
      accountForPurgedDecisions(db, before);
      // A send's lifecycle is bookkeeping for the verdicts of its day: it goes with them.
      // Pre-existing workspaces may run retention purge before any turn-end pushback is reserved.
      ensurePolicyPushbackSendsSchema(this.connection);
      const purged = db.prepare(`
        DELETE FROM policy_decisions AS d WHERE d.decided_at < ? AND NOT EXISTS (
          SELECT 1 FROM activations a WHERE a.activation_id = d.activation_id
            AND a.action = 'code_tool_hook_shadow_activate' AND a.deactivated_at IS NULL
        )
      `).run(before).changes;
      // Linked receipts remain alongside any judgment the existing purge retained.
      db.prepare(`
        DELETE FROM policy_pushback_sends WHERE created_at < ?
          AND (decision_id IS NULL OR NOT EXISTS (
            SELECT 1 FROM policy_decisions d WHERE d.decision_id = policy_pushback_sends.decision_id
          ))
      `).run(before);
      return { purged, retainedForActiveShadow: { activations: readCount(protectedIds, 'n'), decisions: readCount(retained, 'n') } };
    });
  }

  /**
   * Atomically persist the complete original turn and, at most, one send reservation.
   * No host I/O occurs here. A second process sees the completed turn under this
   * transaction, not a partial prefix. A legacy orphan reservation is never used
   * to reconstruct the original evaluation with today's rules or facts.
   */
  recordTurnEndEvaluations(
    input: {
      readonly decisions: readonly RecordDecisionInput[];
      readonly pushbackKey: string;
      readonly selected: { readonly index: number; readonly reservation: TurnEndPushbackReservationInput } | null;
    },
    now: Date,
  ):
    | { readonly kind: 'duplicate' }
    | { readonly kind: 'legacy_reservation'; readonly existing: PushbackSendRecord }
    | { readonly kind: 'recorded'; readonly slot: 'none' | 'reserved' | 'cap_reached' | 'unavailable'; readonly note: string | null } {
    const { decisions, pushbackKey, selected } = input;
    const [first] = decisions;
    if (first === undefined || !first.toolCallId.startsWith('turn_end:')) {
      throw invalid('Expected turn-end decisions.', 'Pass the complete original evaluations of one turn.');
    }
    const session = checkSession(first.projectWorkspacePath, first.hostSessionId);
    if (decisions.some((decision) => decision.hostKind !== first.hostKind || decision.toolCallId !== first.toolCallId
      || decision.projectWorkspacePath !== first.projectWorkspacePath || decision.hostSessionId !== first.hostSessionId)) {
      throw invalid('Turn-end decisions must share one physical turn.', 'Pass the evaluations of the same host turn.');
    }
    // Observe-only turns did not previously require a bounded reservation key.
    // The reservation writer validates this key when a send is actually selected.
    const key = pushbackKey;
    return this.write(() => {
      const db = this.connection.getDb();
      const duplicate = db.prepare(`
        SELECT 1 FROM policy_decisions WHERE host_kind = ? AND project_workspace_path = ?
          AND host_session_id = ? AND tool_call_id = ? LIMIT 1
      `).get(first.hostKind, session.projectWorkspacePath, session.hostSessionId, first.toolCallId) !== undefined;
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='policy_pushback_sends'").get() !== undefined) {
        const existing = readPushbackSend(db, key);
        if (existing !== null) {
          // A pre-atomic run may have an actual receipt and a *different* rule's
          // verdict. Do not use that other verdict to hide the missing sender.
          const senderExists = db.prepare(`
            SELECT 1 FROM policy_pushback_sends s JOIN policy_decisions d
              ON d.rule_id = s.rule_id AND d.activation_id = s.activation_id AND d.mode = 'live'
              AND d.host_kind = s.host_kind AND d.project_workspace_path = s.project_workspace_path
              AND d.host_session_id = s.host_session_id
            WHERE s.pushback_key = ? AND d.tool_call_id = ? LIMIT 1
          `).get(key, first.toolCallId) !== undefined;
          if (!senderExists) return { kind: 'legacy_reservation', existing };
          return { kind: 'duplicate' };
        }
      }
      if (duplicate) return { kind: 'duplicate' };
      let slot: 'none' | 'reserved' | 'cap_reached' | 'unavailable' = 'none';
      let note: string | null = null;
      if (selected !== null) {
        const decision = decisions[selected.index];
        const { reservation } = selected;
        if (decision === undefined || decision.mode !== 'live' || reservation.pushbackKey !== key
          || reservation.ruleId !== decision.ruleId || reservation.activationId !== decision.activationId
          || reservation.hostKind !== first.hostKind || reservation.projectWorkspacePath !== first.projectWorkspacePath
          || reservation.hostSessionId !== first.hostSessionId) {
          throw invalid('Reservation does not match the selected evaluation.', 'Use the original selected live rule.');
        }
        try {
          const result = this.reserveTurnEndPushback(reservation, now);
          if (result.ok) slot = 'reserved';
          else if (result.reason === 'cap_reached') { slot = 'cap_reached'; note = 'pushback_cap_reached'; }
          else return { kind: 'legacy_reservation', existing: result.existing };
        } catch (error: unknown) {
          slot = 'unavailable';
          const reason = error instanceof Error ? error.message : String(error);
          note = `pushback_reservation_failed:${reason.replace(/\s+/g, ' ').trim().slice(0, 300)}`;
        }
      }
      for (const [index, decision] of decisions.entries()) {
        const stored = this.recordApplicable(index === selected?.index && note !== null
          ? { ...decision, trace: { ...decision.trace, notes: [...decision.trace.notes, note] } }
          : decision, now);
        if (!stored.inserted) throw invalid('Turn-end evaluation already exists.', 'Inspect the physical turn identity.');
        if (slot === 'reserved' && index === selected?.index) {
          const linked = db.prepare('UPDATE policy_pushback_sends SET decision_id = ? WHERE pushback_key = ? AND decision_id IS NULL')
            .run(stored.record.decisionId, key);
          if (linked.changes !== 1) throw invalid('Pushback reservation link failed.', 'Retry the turn before any external send.');
        }
      }
      return { kind: 'recorded', slot, note };
    });
  }

  /**
   * Take the turn's pushback slot, or say why none was taken: this turn already holds one,
   * or the session has used its cap for the day. The check and the insert share one
   * immediate transaction, so two processes cannot both take the last slot.
   * A reservation whose send failed does not count against the cap and may be taken again.
   */
  reserveTurnEndPushback(input: TurnEndPushbackReservationInput, now: Date): TurnEndPushbackReservation {
    const pushbackKey = checkPushbackKey(input.pushbackKey);
    const session = checkSession(input.projectWorkspacePath, input.hostSessionId);
    if (!isHostKind(input.hostKind)) throw invalid('hostKind must be openclaw, codex or workbuddy.', 'Pass the host that owns the session id.');
    const {hostKind} = input;
    if (!isNonEmptyString(input.ruleId) || !isNonEmptyString(input.activationId) || typeof input.dayStart !== 'string' || !isIsoTimestamp(input.dayStart)) {
      throw invalid('A pushback reservation needs a rule id, an activation id and the ISO start of the day.', 'Pass the values the turn-end hook evaluated with.');
    }
    const cap = checkPushbackCap(input.cap);
    const at = checkClock(now);
    return this.write(() => {
      // Ensured here because initSchema runs for a new database only: a workspace that
      // predates this table gets it the first time one of its turns asks for a slot.
      ensurePolicyPushbackSendsSchema(this.connection);
      const db = this.connection.getDb();
      const existing = readPushbackSend(db, pushbackKey);
      if (existing !== null && (existing.status !== 'failed' || db.prepare(
        'SELECT 1 FROM policy_pushback_sends WHERE pushback_key = ? AND decision_id IS NOT NULL',
      ).get(pushbackKey) !== undefined)) return { ok: false, reason: 'already_reserved', existing };
      const used: unknown = db.prepare(`
        SELECT COUNT(*) AS n FROM policy_pushback_sends
        WHERE host_kind = ? AND project_workspace_path = ? AND host_session_id = ? AND day_start = ? AND status <> 'failed'
      `).get(hostKind, session.projectWorkspacePath, session.hostSessionId, input.dayStart);
      // A workspace may already have sent pushbacks today before the reservation table existed.
      // A matching non-failed durable slot is already counted above; do not count its verdict again.
      const legacyUsed: unknown = db.prepare(`
        SELECT COUNT(*) AS n FROM policy_decisions d
        WHERE d.host_kind = ? AND d.project_workspace_path = ? AND d.host_session_id = ? AND d.mode = 'live'
          AND d.decided_at >= ? AND d.decided_at < strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+1 day')
          AND EXISTS (SELECT 1 FROM json_each(d.trace_json, '$.notes') WHERE value = 'pushback_sent')
          AND NOT EXISTS (
            SELECT 1 FROM policy_pushback_sends s
            JOIN json_each(d.trace_json, '$.notes') note ON note.value = 'pushback_key:' || s.pushback_key
            WHERE s.host_kind = d.host_kind AND s.project_workspace_path = d.project_workspace_path
              AND s.host_session_id = d.host_session_id AND s.day_start = ? AND s.status <> 'failed'
          )
      `).get(hostKind, session.projectWorkspacePath, session.hostSessionId, input.dayStart, input.dayStart, input.dayStart);
      if (readCount(used, 'n') + readCount(legacyUsed, 'n') >= cap) return { ok: false, reason: 'cap_reached' };
      db.prepare(`
        INSERT INTO policy_pushback_sends (
          pushback_key, host_kind, project_workspace_path, host_session_id, day_start, rule_id, activation_id, status, detail, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', NULL, ?, ?)
        ON CONFLICT(pushback_key) DO UPDATE SET
          host_kind = excluded.host_kind, project_workspace_path = excluded.project_workspace_path,
          host_session_id = excluded.host_session_id, status = 'reserved', detail = NULL,
          day_start = excluded.day_start, rule_id = excluded.rule_id,
          activation_id = excluded.activation_id, created_at = excluded.created_at, updated_at = excluded.updated_at
      `).run(pushbackKey, hostKind, session.projectWorkspacePath, session.hostSessionId, input.dayStart, input.ruleId, input.activationId, at, at);
      return { ok: true };
    });
  }

  /**
   * Record how the sender's pushback ended. False when no reservation holds that key.
   * Only the sender reports an outcome; whoever finds a slot still `reserved` afterwards
   * can only flag it (`flagTurnEndPushbackUnverified`).
   */
  recordTurnEndPushbackOutcome(pushbackKey: string, outcome: { readonly status: PushbackSendOutcome; readonly detail?: string | null }, now: Date): boolean {
    const key = checkPushbackKey(pushbackKey);
    if (!isPushbackSendOutcome(outcome.status)) {
      throw invalid('A reported pushback outcome is accepted, failed or settled.', 'Record the outcome the host reported.');
    }
    // By code points, never UTF-16 units: a reason may carry text that a cut surrogate pair would corrupt.
    const detail = typeof outcome.detail === 'string' && outcome.detail.length > 0 ? Array.from(outcome.detail).slice(0, PUSHBACK_DETAIL_MAX_CHARS).join('') : null;
    const at = checkClock(now);
    const guardSql = outcome.status === 'failed'
      ? "UPDATE policy_pushback_sends SET status = ?, detail = ?, updated_at = ? WHERE pushback_key = ? AND status IN ('reserved', 'pending_verification', 'failed')"
      : "UPDATE policy_pushback_sends SET status = ?, detail = ?, updated_at = ? WHERE pushback_key = ? AND status IN ('reserved', 'pending_verification', 'accepted')";
    return this.write(() => {
      const {changes} = this.connection.getDb()
        .prepare(guardSql)
        .run(outcome.status, detail, at, key);
      return changes > 0;
    });
  }

  /**
   * Mark a reservation `pending_verification` when its sender is gone: it is still `reserved`
   * and was last updated before `reservedBefore`. A sender that reports in the meantime
   * overwrites this with what it observed. False when the slot was not in that state.
   */
  flagTurnEndPushbackUnverified(pushbackKey: string, reservedBefore: string, now: Date): boolean {
    const key = checkPushbackKey(pushbackKey);
    if (!isIsoTimestamp(reservedBefore)) throw invalid('reservedBefore must be an ISO timestamp.', 'Pass the instant before which a silent reservation counts as abandoned.');
    const at = checkClock(now);
    return this.write(() => {
      const {changes} = this.connection.getDb()
        .prepare("UPDATE policy_pushback_sends SET status = 'pending_verification', updated_at = ? WHERE pushback_key = ? AND status = 'reserved' AND updated_at < ?")
        .run(at, key, reservedBefore);
      return changes > 0;
    });
  }

  /** The reservation a pushback key holds, or null when it holds none. */
  getTurnEndPushbackSend(pushbackKey: string): PushbackSendRecord | null {
    return readPushbackSend(this.connection.getDb(), checkPushbackKey(pushbackKey));
  }

  addLabel(input: AddLabelInput, now: Date): PolicyLabelRecord {
    const createdAt = checkClock(now);
    const lineage = checkId(input.ruleLineageId, 'ruleLineageId');
    const targetId = checkId(input.targetId, 'targetId');
    if (!isOneOf(TARGET_KINDS, input.targetKind)) throw invalid(`targetKind must be one of ${TARGET_KINDS.join(', ')}.`, 'Pass a known target kind.');
    if (!isOneOf(LABELS, input.label)) throw invalid(`label must be one of ${LABELS.join(', ')}.`, 'Pass a known label.');
    if (!isOneOf(ACTOR_KINDS, input.actorKind)) throw invalid(`actorKind must be one of ${ACTOR_KINDS.join(', ')}.`, 'Pass owner or offline_review.');
    const ownerId = checkOwner(input);
    const note = input.note === undefined ? null : cleanText(input.note, 'note');
    const labelId = randomUUID();
    return this.write(() => {
      const db = this.connection.getDb();
      if (input.targetKind === 'decision') this.assertDecisionTarget(targetId, lineage);
      db.prepare(`
        INSERT INTO policy_labels (label_id, rule_lineage_id, target_kind, target_id, label, note, actor_kind, owner_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(labelId, lineage, input.targetKind, targetId, input.label, note, input.actorKind, ownerId, createdAt);
      return parseLabelRow(db.prepare('SELECT * FROM policy_labels WHERE label_id = ?').get(labelId));
    });
  }

  /** Stores the test case a label produced. The case generator (task 25.1) decides what to store; this only validates and keeps it. */
  addLabelCase(input: AddLabelCaseInput, now: Date): PolicyLabelCaseRecord {
    const createdAt = checkClock(now);
    const lineage = checkId(input.ruleLineageId, 'ruleLineageId');
    const labelId = checkId(input.labelId, 'labelId');
    if (!isOneOf(CASE_EXPECTS, input.expect)) throw invalid(`expect must be one of ${CASE_EXPECTS.join(', ')}.`, 'Pass trigger or no_trigger.');
    const description = cleanText(input.description, 'description');
    const factIssues: ValidationError[] = [];
    checkFactKeys(input.facts, 'facts', factIssues);
    if (factIssues.length > 0) {
      throw invalid(`Case facts are not valid: ${formatIssues(factIssues)}`, 'Pass facts keyed by catalog fact id.', factIssues);
    }
    assertNoUnredactableSecret(input.facts, 'facts');
    const facts = sanitizeFacts(input.facts, 'facts', '');
    const factsJson = JSON.stringify(facts);
    if (byteLength(factsJson) > DECISION_FACTS_MAX_BYTES) {
      throw invalid(
        `Case facts are larger than ${DECISION_FACTS_MAX_BYTES} bytes after redaction; a shortened case would test something else.`,
        'Generate the case from only the facts the expression referenced.',
      );
    }
    const caseId = randomUUID();
    return this.write(() => {
      const db = this.connection.getDb();
      const labelRow: unknown = db.prepare('SELECT * FROM policy_labels WHERE label_id = ?').get(labelId);
      if (labelRow === undefined) throw invalid(`Label ${labelId} does not exist.`, 'Write the label first, then its case.');
      if (parseLabelRow(labelRow).ruleLineageId !== lineage) {
        throw invalid('The label belongs to a different rule lineage than the case.', 'Use the lineage of the labeled rule.');
      }
      if (db.prepare('SELECT 1 FROM policy_label_cases WHERE label_id = ?').get(labelId) !== undefined) {
        throw new DecisionLedgerStoreError(
          'duplicate_case',
          'That label already has a test case; nothing was written.',
          'Use the existing case for this label.',
        );
      }
      db.prepare(`
        INSERT INTO policy_label_cases (case_id, rule_lineage_id, label_id, facts_json, expect, description, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(caseId, lineage, labelId, factsJson, input.expect, description, createdAt);
      return parseCaseRow(db.prepare('SELECT * FROM policy_label_cases WHERE case_id = ?').get(caseId));
    });
  }

  getLabel(labelId: string): PolicyLabelRecord | null {
    const id = checkId(labelId, 'labelId');
    const row: unknown = this.connection.getDb().prepare('SELECT * FROM policy_labels WHERE label_id = ?').get(id);
    return row === undefined ? null : parseLabelRow(row);
  }

  /** Labels of one rule lineage, newest first. */
  listLabels(ruleLineageId: string, limit: number): PolicyLabelRecord[] {
    const lineage = checkId(ruleLineageId, 'ruleLineageId');
    const rows: unknown[] = this.connection.getDb().prepare(`
      SELECT * FROM policy_labels WHERE rule_lineage_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(lineage, checkLimit(limit));
    return rows.map(parseLabelRow);
  }

  /**
   * Every label of one rule lineage at or after `since`, newest first.
   * Metrics must not derive from a bounded list: newer non-triggering labels
   * would otherwise crowd older in-window evidence out before the caller filters.
   */
  listLabelsForRuleInWindow(ruleLineageId: string, since: Date): PolicyLabelRecord[] {
    const lineage = checkId(ruleLineageId, 'ruleLineageId');
    const rows: unknown[] = this.connection.getDb().prepare(`
      SELECT * FROM policy_labels
      WHERE rule_lineage_id = ? AND created_at >= ?
      ORDER BY created_at DESC, rowid DESC
    `).all(lineage, checkClock(since));
    return rows.map(parseLabelRow);
  }

  /** Every label case of one rule lineage, oldest first (they feed the rule's test run). */
  listLabelCases(ruleLineageId: string): PolicyLabelCaseRecord[] {
    const lineage = checkId(ruleLineageId, 'ruleLineageId');
    const rows: unknown[] = this.connection.getDb().prepare(`
      SELECT * FROM policy_label_cases WHERE rule_lineage_id = ? ORDER BY created_at ASC, rowid ASC
    `).all(lineage);
    return rows.map(parseCaseRow);
  }

  private write<T>(body: () => T): T {
    try {
      return this.connection.getDb().transaction(body).immediate();
    } catch (error) {
      throw translateWriteError(error);
    }
  }

  private assertDecisionTarget(decisionId: string, lineage: string): void {
    const row: unknown = this.connection.getDb().prepare('SELECT rule_lineage_id FROM policy_decisions WHERE decision_id = ?').get(decisionId);
    if (!isPlainRecord(row)) {
      throw invalid(`Decision ${decisionId} does not exist (it may have been purged).`, 'Label a decision that is still listed.');
    }
    if (row.rule_lineage_id !== lineage) {
      throw invalid('The decision belongs to a different rule lineage than the label.', 'Use the lineage of the labeled decision.');
    }
  }
}
