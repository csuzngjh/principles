/**
 * Mode_Store: append-only history of host-agent mode declarations and waivers
 * (Requirement 5; design.md §4). Lives in state.db next to the design-gate
 * declarations and reuses the existing SqliteConnection.
 *
 * Write path: validate -> sanitize every string -> validate again -> stable JSON
 * -> digest -> insert under one IMMEDIATE transaction that also allocates the
 * next revision. Read path: every row is re-validated and cross-checked against
 * its own derived columns; a damaged row throws, it is never skipped (rc-3).
 */
import { createHash } from 'node:crypto';
import { canonicalStringify } from '../../internalization/artifact-content-hash.js';
import {
  COGNITIVE_ACTS,
  COGNITIVE_ACT_REGISTRY_VERSION,
  type CognitiveActId,
  type ValidationError,
} from '../../internalization/rule-policy/cognitive-acts.js';
import {
  extractScopeInScope,
  summarizeActIds,
  validateModeDeclarationV2,
  validateWaiverV1,
  type ModeDeclarationContext,
  type ModeDeclarationV2,
  type SituationClass,
  type WaiverV1,
} from '../../internalization/rule-policy/mode-declaration.js';
import type { SqliteConnection } from '../sqlite-connection.js';
import { findUnredactableSecret, SANITIZE_MAX_DEPTH, sanitizeJsonValue as sanitizeSharedJson } from '../store-json-sanitizer.js';

export type ModeHostKind = 'openclaw' | 'codex' | 'workbuddy';

function validDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export type ModeStoreErrorCode =
  | 'invalid_input'
  | 'session_id_invalid'
  | 'declaration_invalid'
  | 'waiver_invalid'
  | 'sanitization_invalid'
  | 'store_busy'
  | 'revision_conflict'
  | 'invocation_conflict'
  | 'record_corrupt';

/** Typed failure. `code` is the machine reason; `nextAction` tells the caller what to do about it. */
export class ModeDeclarationStoreError extends Error {
  private fieldIssues: readonly ValidationError[] = [];

  constructor(
    readonly code: ModeStoreErrorCode,
    message: string,
    readonly nextAction: string,
  ) {
    super(message);
    this.name = 'ModeDeclarationStoreError';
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

function invocationConflict(): ModeDeclarationStoreError {
  return new ModeDeclarationStoreError('invocation_conflict', 'Native invocation identity or content conflict.',
    'Check the trusted host binding and original invocation. Do not resubmit automatically.');
}

/** Outcome of the host session id rule shared by the store and Mode_CLI (Requirement 5.5). */
export type HostSessionIdCheck = { ok: true; sessionId: string } | { ok: false; reason: string };

/** Per-act evidence cross-check result (design §18). Not part of the digested content. */
export interface ModeCrossCheckEntry {
  kind: 'reference' | 'command';
  /** 0..1, or null when nothing could be checked. */
  score: number | null;
}

export type PrincipleCrossCheckStatus =
  | 'active_in_workspace'
  | 'inactive_in_workspace'
  | 'unknown_id';

export interface PrincipleCrossCheckResult {
  status: 'checked' | 'unavailable';
  entries: readonly { principleId: string; status: PrincipleCrossCheckStatus }[];
}

export interface ModeCrossCheck {
  acts: Partial<Record<CognitiveActId, ModeCrossCheckEntry>>;
  principles?: PrincipleCrossCheckResult;
}

export interface DeclareModeInput {
  /** Trusted adapter provenance only. Never read from the model declaration. */
  source?: { readonly invocationKey: string; readonly requestDigest: string };
  hostKind: ModeHostKind;
  projectWorkspacePath: string;
  hostSessionId: string;
  /** Untrusted declaration; validated here. */
  declaration: unknown;
  /** Follow-up question ids the active rules attach to each act. */
  requiredCustomCheckIds?: ModeDeclarationContext['requiredCustomCheckIds'];
  crossCheck?: ModeCrossCheck | null;
  /** Injected clock; becomes `recorded_at`. */
  now: Date;
}

export interface WaiveModeInput {
  hostKind: ModeHostKind;
  projectWorkspacePath: string;
  hostSessionId: string;
  /** Untrusted waiver; validated here. */
  waiver: unknown;
  now: Date;
}

interface ModeRecordBase {
  sequence: number;
  revision: number;
  recordedAt: string;
  hostKind: ModeHostKind;
  projectWorkspacePath: string;
  hostSessionId: string;
  digest: string;
  actRegistryVersion: number;
  actorKind: 'host_agent';
}

export interface ModeDeclarationRecord extends ModeRecordBase {
  replayed?: true;
  recordKind: 'declaration';
  situationClass: SituationClass;
  mode: string;
  actIds: readonly CognitiveActId[];
  /** `acts.scope.inScope` as stored; null when the declaration has no scope act. */
  scopePaths: readonly string[] | null;
  declaration: ModeDeclarationV2;
  crossCheck: ModeCrossCheck | null;
}

export interface ModeWaiverRecord extends ModeRecordBase {
  recordKind: 'waiver';
  ruleId: string;
  waiver: WaiverV1;
}

export type ModeRecord = ModeDeclarationRecord | ModeWaiverRecord;

export interface ModeSessionSummary {
  projectWorkspacePath: string;
  hostSessionId: string;
  hostKind: ModeHostKind;
  recordCount: number;
  latestRevision: number;
  lastRecordedAt: string;
}

interface ModeRow {
  sequence: number;
  record_kind: string;
  host_kind: string;
  project_workspace_path: string;
  host_session_id: string;
  revision: number;
  content_json: string;
  content_digest: string;
  act_ids_json: string | null;
  scope_json: string | null;
  situation_class: string | null;
  waived_rule_id: string | null;
  cross_check_json: string | null;
  act_registry_version: number;
  actor_kind: string;
  recorded_at: string;
}

interface SessionSummaryRow {
  project_workspace_path: string;
  host_session_id: string;
  host_kind: string;
  record_count: number;
  latest_revision: number;
  last_recorded_at: string;
}

interface NewRow {
  source?: DeclareModeInput['source'];
  recordKind: 'declaration' | 'waiver';
  hostKind: ModeHostKind;
  projectWorkspacePath: string;
  hostSessionId: string;
  contentJson: string;
  contentDigest: string;
  actIdsJson: string | null;
  scopeJson: string | null;
  situationClass: SituationClass | null;
  waivedRuleId: string | null;
  crossCheckJson: string | null;
  recordedAt: string;
}

const PLACEHOLDER_SESSION_IDS: ReadonlySet<string> = new Set(['unknown', 'openclaw:session-unavailable']);
const HOST_KINDS: readonly ModeHostKind[] = ['openclaw', 'codex', 'workbuddy'];

// The V2-only read cut below ignores only valid JSON integer version 1.
// Its queries remain static SQL; unknown/malformed records remain visible as errors.
const LIST_RECENT_MAX = 500;
const MAX_ISSUES_IN_MESSAGE = 5;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const CROSS_CHECK_TOP_KEYS: ReadonlySet<string> = new Set(['acts', 'principles']);
const CROSS_CHECK_ENTRY_KEYS: ReadonlySet<string> = new Set(['kind', 'score']);
const PRINCIPLE_CHECK_KEYS: ReadonlySet<string> = new Set(['status', 'entries']);
const PRINCIPLE_CHECK_ENTRY_KEYS: ReadonlySet<string> = new Set(['principleId', 'status']);
const PRINCIPLE_CHECK_STATUSES: ReadonlySet<PrincipleCrossCheckStatus> = new Set([
  'active_in_workspace',
  'inactive_in_workspace',
  'unknown_id',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyAllowedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_KEYS.has(key) || !allowed.has(key)) return false;
  }
  return true;
}

function isActId(key: string): key is CognitiveActId {
  return Object.hasOwn(COGNITIVE_ACTS, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isHostKind(value: unknown): value is ModeHostKind {
  return HOST_KINDS.some((kind) => kind === value);
}

function isSituationClassValue(value: unknown): value is SituationClass {
  return value === 'routine' || value === 'substantial' || value === 'high_stakes'
    || value === 'blocked' || value === 'closing';
}

/**
 * The host session id must be the id the host itself reports (same source as
 * trajectory rows and RuleHostInput). Empty, padded and placeholder ids are
 * refused so a record can never be filed under a guessed identity.
 */
export function checkHostSessionId(value: unknown): HostSessionIdCheck {
  if (typeof value !== 'string') return { ok: false, reason: 'session id must be a string' };
  if (value.trim().length === 0) return { ok: false, reason: 'session id is empty' };
  if (value !== value.trim()) return { ok: false, reason: 'session id has leading or trailing whitespace' };
  if (PLACEHOLDER_SESSION_IDS.has(value)) return { ok: false, reason: `session id "${value}" is a placeholder, not a real host session` };
  return { ok: true, sessionId: value };
}

function formatIssues(issues: readonly ValidationError[]): string {
  const shown = issues.slice(0, MAX_ISSUES_IN_MESSAGE).map((issue) => `${issue.path}: ${issue.message}`);
  const extra = issues.length - shown.length;
  return extra > 0 ? `${shown.join('; ')}; and ${extra} more` : shown.join('; ');
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Runs the existing evidence sanitizer over every string of a JSON value; keys are kept. */
function sanitizeJsonValue(value: unknown, projectRoot: string): unknown {
  const outcome = sanitizeSharedJson(value, projectRoot);
  if (outcome.ok) return outcome.value;
  if (outcome.reason === 'too_deep') {
    throw new ModeDeclarationStoreError(
      'sanitization_invalid',
      `value is nested deeper than ${SANITIZE_MAX_DEPTH} levels and cannot be sanitized`,
      'Flatten the declaration and declare again.',
    );
  }
  throw new ModeDeclarationStoreError(
    'sanitization_invalid',
    `value of type ${outcome.valueType} cannot be stored`,
    'Declare using JSON-compatible values only.',
  );
}

/** Throws `sanitization_invalid` naming the field (never the value) when a string holds a secret the sanitizer cannot redact. */
function assertNoUnredactableSecret(value: unknown, fieldPath: string): void {
  const finding = findUnredactableSecret(value, fieldPath, 0);
  if (finding !== null) {
    throw new ModeDeclarationStoreError(
      'sanitization_invalid',
      `${finding.fieldPath} contains ${finding.label}, which cannot be redacted and could not be removed from the append-only store later.`,
      'Remove the secret from the listed field and describe it in words instead, then record again. Nothing was recorded.',
    );
  }
}

function assertPrincipleIdsUnchangedAfterRedaction(options: {
  rawIds: readonly string[];
  sanitizedIds: readonly string[];
  pathPrefix: string;
  nextAction: string;
}): void {
  const { rawIds, sanitizedIds, pathPrefix, nextAction } = options;
  if (JSON.stringify(sanitizedIds) === JSON.stringify(rawIds)) return;
  const changedIndex = rawIds.findIndex((id, index) => id !== sanitizedIds[index]);
  const fieldPath = changedIndex >= 0 ? `${pathPrefix}[${changedIndex}].principleId` : pathPrefix;
  throw new ModeDeclarationStoreError(
    'sanitization_invalid',
    `Redaction changed ${fieldPath}; a principle id that differs from what was declared would corrupt the decision evidence chain.`,
    nextAction,
  );
}
function isPrincipleCrossCheckStatus(value: unknown): value is PrincipleCrossCheckStatus {
  return typeof value === 'string' && PRINCIPLE_CHECK_STATUSES.has(value as PrincipleCrossCheckStatus);
}

function readPrincipleCrossCheck(value: unknown): PrincipleCrossCheckResult | null {
  if (!isPlainRecord(value) || !hasOnlyAllowedKeys(value, PRINCIPLE_CHECK_KEYS)) return null;
  if (!Object.hasOwn(value, 'status') || !Object.hasOwn(value, 'entries')) return null;
  const { status, entries } = value;
  if (status !== 'checked' && status !== 'unavailable') return null;
  if (!Array.isArray(entries)) return null;
  const parsedEntries: { principleId: string; status: PrincipleCrossCheckStatus }[] = [];
  const rawEntries: unknown[] = entries;
  for (const item of rawEntries) {
    if (!isPlainRecord(item) || !hasOnlyAllowedKeys(item, PRINCIPLE_CHECK_ENTRY_KEYS)) return null;
    if (!Object.hasOwn(item, 'principleId') || !Object.hasOwn(item, 'status')) return null;
    if (!isNonEmptyString(item.principleId)) return null;
    if (!isPrincipleCrossCheckStatus(item.status)) return null;
    parsedEntries.push({ principleId: item.principleId, status: item.status });
  }
  return { status, entries: parsedEntries };
}

function readCrossCheck(value: unknown): ModeCrossCheck | null {
  if (!isPlainRecord(value) || !hasOnlyAllowedKeys(value, CROSS_CHECK_TOP_KEYS)) return null;
  if (!Object.hasOwn(value, 'acts')) return null;
  const rawActs = value.acts;
  if (!isPlainRecord(rawActs)) return null;
  const acts: Partial<Record<CognitiveActId, ModeCrossCheckEntry>> = {};
  for (const [key, entry] of Object.entries(rawActs)) {
    if (FORBIDDEN_KEYS.has(key) || !isActId(key)) return null;
    if (!isPlainRecord(entry) || !hasOnlyAllowedKeys(entry, CROSS_CHECK_ENTRY_KEYS)) return null;
    if (!Object.hasOwn(entry, 'kind') || !Object.hasOwn(entry, 'score')) return null;
    const { kind, score } = entry;
    if (kind !== 'reference' && kind !== 'command') return null;
    if (score !== null && !(typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 1)) return null;
    acts[key] = { kind, score };
  }
  if (Object.hasOwn(value, 'principles')) {
    const principles = readPrincipleCrossCheck(value.principles);
    if (principles === null) return null;
    return { acts, principles };
  }
  return { acts };
}

export function isIsoTimestamp(value: string): boolean {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function isModeRow(value: unknown): value is ModeRow {
  if (!isRecord(value)) return false;
  if (value.source_invocation_key !== null || value.source_request_digest !== null) {
    if (value.record_kind !== 'declaration' || !validDigest(value.source_invocation_key)
      || !validDigest(value.source_request_digest)) return false;
  }
  const nullableString = (field: unknown): boolean => field === null || typeof field === 'string';
  return isPositiveInteger(value.sequence)
    && typeof value.record_kind === 'string'
    && typeof value.host_kind === 'string'
    && isNonEmptyString(value.project_workspace_path)
    && isNonEmptyString(value.host_session_id)
    && isPositiveInteger(value.revision)
    && typeof value.content_json === 'string'
    && typeof value.content_digest === 'string'
    && nullableString(value.act_ids_json)
    && nullableString(value.scope_json)
    && nullableString(value.situation_class)
    && nullableString(value.waived_rule_id)
    && nullableString(value.cross_check_json)
    && isPositiveInteger(value.act_registry_version)
    && typeof value.actor_kind === 'string'
    && typeof value.recorded_at === 'string';
}

function isSessionSummaryRow(value: unknown): value is SessionSummaryRow {
  return isRecord(value)
    && isNonEmptyString(value.project_workspace_path)
    && isNonEmptyString(value.host_session_id)
    && typeof value.host_kind === 'string'
    && isPositiveInteger(value.record_count)
    && isPositiveInteger(value.latest_revision)
    && typeof value.last_recorded_at === 'string';
}

function corrupt(row: { sequence?: unknown }, detail: string): ModeDeclarationStoreError {
  const where = isPositiveInteger(row.sequence) ? `row sequence ${row.sequence}` : 'a row';
  return new ModeDeclarationStoreError(
    'record_corrupt',
    `Stored mode record is damaged (${where}): ${detail}`,
    'Treat mode state for this session as unavailable and ask the Owner to inspect state.db; do not edit the row by hand.',
  );
}

function parseJson(text: string, row: ModeRow, field: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw corrupt(row, `${field} is not valid JSON (${detail})`);
  }
}

/** Follow-up ids already answered inside a stored declaration, so read-time validation needs no rule knowledge. */
function answeredCheckIds(parsed: unknown): Readonly<Record<CognitiveActId, readonly string[]>> {
  const acts = isRecord(parsed) && isRecord(parsed.acts) ? parsed.acts : {};
  const pick = (id: CognitiveActId): readonly string[] => {
    const output = Object.hasOwn(acts, id) ? acts[id] : undefined;
    return isRecord(output) && isRecord(output.customAnswers) ? Object.keys(output.customAnswers) : [];
  };
  // Spelled out per act so adding an act to the registry fails to compile here instead of silently skipping it.
  return {
    clarify: pick('clarify'),
    investigate: pick('investigate'),
    weigh: pick('weigh'),
    anticipate: pick('anticipate'),
    diagnose: pick('diagnose'),
    scope: pick('scope'),
    verify: pick('verify'),
    escalate: pick('escalate'),
  };
}

function parseRow(value: unknown, platform: string): ModeRecord {
  if (!isModeRow(value)) {
    throw corrupt(isRecord(value) ? value : {}, 'row has missing or mistyped columns');
  }
  const row = value;
  if (!isHostKind(row.host_kind)) throw corrupt(row, `host_kind "${row.host_kind}" is not a known host`);
  if (row.actor_kind !== 'host_agent') throw corrupt(row, `actor_kind "${row.actor_kind}" is not host_agent`);
  if (!isIsoTimestamp(row.recorded_at)) throw corrupt(row, 'recorded_at is not an ISO timestamp');
  if (!checkHostSessionId(row.host_session_id).ok) throw corrupt(row, 'host_session_id is not a valid session id');
  if (sha256Hex(row.content_json) !== row.content_digest) throw corrupt(row, 'content_digest does not match content_json');

  const parsed = parseJson(row.content_json, row, 'content_json');
  if (canonicalStringify(parsed).text !== row.content_json) throw corrupt(row, 'content_json is not in canonical key-sorted form');

  const base: ModeRecordBase = {
    sequence: row.sequence,
    revision: row.revision,
    recordedAt: row.recorded_at,
    hostKind: row.host_kind,
    projectWorkspacePath: row.project_workspace_path,
    hostSessionId: row.host_session_id,
    digest: row.content_digest,
    actRegistryVersion: row.act_registry_version,
    actorKind: 'host_agent',
  };

  if (row.record_kind === 'waiver') {
    const outcome = validateWaiverV1(parsed);
    if (!outcome.ok) throw corrupt(row, `waiver content failed validation: ${formatIssues(outcome.errors)}`);
    if (row.waived_rule_id !== outcome.waiver.ruleId) throw corrupt(row, 'waived_rule_id disagrees with content_json');
    if (row.act_ids_json !== null || row.scope_json !== null || row.situation_class !== null || row.cross_check_json !== null) {
      throw corrupt(row, 'waiver row carries declaration-only columns');
    }
    return { ...base, recordKind: 'waiver', ruleId: outcome.waiver.ruleId, waiver: outcome.waiver };
  }

  if (row.record_kind !== 'declaration') throw corrupt(row, `record_kind "${row.record_kind}" is unknown`);
  const outcome = validateModeDeclarationV2(parsed, {
    projectRoot: row.project_workspace_path,
    platform,
    requiredCustomCheckIds: answeredCheckIds(parsed),
  });
  if (!outcome.ok) throw corrupt(row, `declaration content failed validation: ${formatIssues(outcome.errors)}`);
  const { declaration } = outcome;
  const actIds = summarizeActIds(declaration);
  const scope = extractScopeInScope(declaration);
  if (row.act_ids_json !== JSON.stringify(actIds)) throw corrupt(row, 'act_ids_json disagrees with content_json');
  if (row.scope_json !== (scope === null ? null : JSON.stringify(scope))) throw corrupt(row, 'scope_json disagrees with content_json');
  if (!isSituationClassValue(row.situation_class) || row.situation_class !== declaration.situation.class) {
    throw corrupt(row, 'situation_class disagrees with content_json');
  }
  if (row.waived_rule_id !== null) throw corrupt(row, 'declaration row carries waived_rule_id');
  let crossCheck: ModeCrossCheck | null = null;
  if (row.cross_check_json !== null) {
    crossCheck = readCrossCheck(parseJson(row.cross_check_json, row, 'cross_check_json'));
    if (crossCheck === null) throw corrupt(row, 'cross_check_json has an unexpected shape');
  }
  return {
    ...base,
    recordKind: 'declaration',
    situationClass: declaration.situation.class,
    mode: declaration.mode,
    actIds,
    scopePaths: scope,
    declaration,
    crossCheck,
  };
}

function sqliteErrorCode(error: unknown): string | null {
  return isRecord(error) && typeof error.code === 'string' ? error.code : null;
}

function translateWriteError(error: unknown): unknown {
  if (error instanceof ModeDeclarationStoreError) return error;
  const code = sqliteErrorCode(error);
  if (code !== null && code.startsWith('SQLITE_BUSY')) {
    return new ModeDeclarationStoreError(
      'store_busy',
      'state.db is locked by another writer; nothing was recorded.',
      'Retry the same command; the declaration was not written.',
    );
  }
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    return new ModeDeclarationStoreError(
      'revision_conflict',
      'Another writer took the same revision for this session; nothing was recorded.',
      'Retry the same command to receive the next revision.',
    );
  }
  return error;
}

function checkSessionKey(projectWorkspacePath: unknown, hostSessionId: unknown): { projectWorkspacePath: string; hostSessionId: string } {
  if (!isNonEmptyString(projectWorkspacePath)) {
    throw new ModeDeclarationStoreError('invalid_input', 'projectWorkspacePath must be a non-empty string.', 'Pass the project directory of the session.');
  }
  const session = checkHostSessionId(hostSessionId);
  if (!session.ok) {
    throw new ModeDeclarationStoreError(
      'session_id_invalid',
      `Host session id refused: ${session.reason}.`,
      'Use the session id the host reports for this session; do not guess one.',
    );
  }
  return { projectWorkspacePath, hostSessionId: session.sessionId };
}

function checkScopedSessionKey(hostKind: unknown, projectWorkspacePath: unknown, hostSessionId: unknown): {
  hostKind: ModeHostKind;
  projectWorkspacePath: string;
  hostSessionId: string;
} {
  if (!isHostKind(hostKind)) {
    throw new ModeDeclarationStoreError(
      'invalid_input',
      `hostKind must be one of ${HOST_KINDS.join(', ')}.`,
      'Pass the host that produced this session.',
    );
  }
  return { hostKind, ...checkSessionKey(projectWorkspacePath, hostSessionId) };
}

function checkTarget(input: { hostKind: unknown; projectWorkspacePath: unknown; hostSessionId: unknown; now: unknown }): {
  hostKind: ModeHostKind;
  projectWorkspacePath: string;
  hostSessionId: string;
  recordedAt: string;
} {
  const key = checkSessionKey(input.projectWorkspacePath, input.hostSessionId);
  if (!isHostKind(input.hostKind)) {
    throw new ModeDeclarationStoreError(
      'invalid_input',
      `hostKind must be one of ${HOST_KINDS.join(', ')}.`,
      'Pass the host that produced this session.',
    );
  }
  if (!(input.now instanceof Date) || Number.isNaN(input.now.getTime())) {
    throw new ModeDeclarationStoreError('invalid_input', 'now must be a valid Date.', 'Pass the current time.');
  }
  return { hostKind: input.hostKind, ...key, recordedAt: input.now.toISOString() };
}

function serializeContent(content: unknown): { json: string; digest: string } {
  const { text, truncated } = canonicalStringify(content);
  if (truncated) {
    throw new ModeDeclarationStoreError(
      'declaration_invalid',
      'Content is too large to store without truncation.',
      'Shorten the declaration and declare again.',
    );
  }
  return { json: text, digest: sha256Hex(text) };
}

export interface ModeDeclarationSchemaReadiness {
  readonly ready: boolean;
  readonly tableExists: boolean;
  readonly missingColumns: readonly string[];
  readonly legacyV1RowCount: number;
  readonly reason?: string;
}

const REQUIRED_DECISION_COLUMNS: readonly string[] = ['source_invocation_key', 'source_request_digest'];

/**
 * Read-only schema readiness pre-flight for `mode_declarations`.
 * Never mutates, migrates, or deletes existing data.
 */
export function inspectModeDeclarationSchemaReadiness(
  connection: SqliteConnection,
): ModeDeclarationSchemaReadiness {
  const db = connection.getDb();
  const columns: unknown[] = db.prepare('PRAGMA table_info(mode_declarations)').all();
  if (columns.length === 0) {
    return {
      ready: false,
      tableExists: false,
      missingColumns: [...REQUIRED_DECISION_COLUMNS],
      legacyV1RowCount: 0,
      reason: 'mode_declarations table does not exist',
    };
  }
  const presentNames = new Set<string>();
  for (const col of columns) {
    if (isRecord(col) && typeof col.name === 'string') {
      presentNames.add(col.name);
    }
  }
  const missingColumns = REQUIRED_DECISION_COLUMNS.filter((name) => !presentNames.has(name));
  let legacyV1RowCount = 0;
  let reason: string | undefined;
  try {
    const row: unknown = db.prepare(`
      WITH versions AS (
        SELECT CASE
            WHEN record_kind = 'declaration' AND json_valid(content_json)
            THEN COALESCE(json_type(content_json, '$.version') = 'integer'
              AND json_extract(content_json, '$.version') = 1, 0)
            ELSE 0 END AS retired,
          CASE WHEN json_valid(content_json)
            THEN COALESCE(json_type(content_json, '$.version') = 'integer'
              AND json_extract(content_json, '$.version') = 2, 0)
            ELSE 0 END AS supported
        FROM mode_declarations
        WHERE record_kind = 'declaration'
      )
      SELECT COUNT(*) FILTER (WHERE retired = 1) AS legacy,
        COUNT(*) FILTER (WHERE retired = 0 AND supported = 0) AS unsupported
      FROM versions
    `).get();
    if (!isRecord(row) || typeof row.legacy !== 'number' || !Number.isSafeInteger(row.legacy)
      || typeof row.unsupported !== 'number' || !Number.isSafeInteger(row.unsupported)) {
      reason = 'mode declaration version count unavailable';
    } else {
      legacyV1RowCount = row.legacy;
      if (row.unsupported > 0) reason = `found ${row.unsupported} malformed or unsupported declaration row(s)`;
    }
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  const reasons: string[] = [];
  if (missingColumns.length > 0) {
    reasons.push(`missing columns: ${missingColumns.join(', ')}`);
  }
  if (reason !== undefined) reasons.push(reason);
  const ready = missingColumns.length === 0 && reason === undefined;
  return {
    ready,
    tableExists: true,
    missingColumns,
    legacyV1RowCount,
    ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}),
  };
}

/** Append-only declaration and waiver history over the existing state.db connection. */
export class SqliteModeDeclarationStore {
  private readonly platform: string;

  constructor(private readonly connection: SqliteConnection, options: { platform?: string } = {}) {
    this.platform = options.platform ?? process.platform;
  }

  declare(input: DeclareModeInput): ModeDeclarationRecord {
    const target = checkTarget(input);
    const context: ModeDeclarationContext = {
      projectRoot: target.projectWorkspacePath,
      platform: this.platform,
      requiredCustomCheckIds: input.requiredCustomCheckIds,
    };
    const raw = validateModeDeclarationV2(input.declaration, context);
    if (!raw.ok) {
      throw new ModeDeclarationStoreError(
        'declaration_invalid',
        `Declaration is not valid: ${formatIssues(raw.errors)}`,
        'Fix the listed fields in the declaration file and declare again.',
      ).withIssues(raw.errors);
    }
    assertNoUnredactableSecret(raw.declaration, '');
    const sanitized = validateModeDeclarationV2(
      sanitizeJsonValue(raw.declaration, target.projectWorkspacePath),
      context,
    );
    if (!sanitized.ok) {
      throw new ModeDeclarationStoreError(
        'sanitization_invalid',
        `Declaration is no longer valid after sensitive text was redacted: ${formatIssues(sanitized.errors)}`,
        'Remove secrets and absolute paths from the listed fields, then declare again.',
      ).withIssues(sanitized.errors);
    }
    const { declaration } = sanitized;
    assertNoUnredactableSecret(declaration, '');
    const scope = extractScopeInScope(declaration);
    if (JSON.stringify(scope) !== JSON.stringify(extractScopeInScope(raw.declaration))) {
      throw new ModeDeclarationStoreError(
        'sanitization_invalid',
        'Redaction changed acts.scope.inScope; a scope that differs from what was declared would misjudge scope drift.',
        'Use plain project-relative paths without secret-like text in acts.scope.inScope, then declare again.',
      );
    }
    assertPrincipleIdsUnchangedAfterRedaction({
      rawIds: raw.declaration.decisionBasis.principles.map((entry) => entry.principleId),
      sanitizedIds: declaration.decisionBasis.principles.map((entry) => entry.principleId),
      pathPrefix: 'decisionBasis.principles',
      nextAction: 'Use the exact principle id from <directive id="..."> without secret-like text or absolute paths, then declare again. Nothing was recorded.',
    });
    let crossCheck: ModeCrossCheck | null = null;
    if (input.crossCheck !== undefined && input.crossCheck !== null) {
      const validatedCrossCheck = readCrossCheck(input.crossCheck);
      if (validatedCrossCheck === null) {
        throw new ModeDeclarationStoreError(
          'invalid_input',
          'crossCheck must have shape { acts: Record<actId, { kind: "reference" | "command", score: number 0..1 | null }>, principles?: { status: "checked" | "unavailable", entries: { principleId: string, status: "active_in_workspace" | "inactive_in_workspace" | "unknown_id" }[] } }.',
          'Pass a well-formed crossCheck or omit it.',
        );
      }
      assertNoUnredactableSecret(validatedCrossCheck, 'crossCheck');
      const sanitizedCrossCheck = readCrossCheck(
        sanitizeJsonValue(validatedCrossCheck, target.projectWorkspacePath),
      );
      if (sanitizedCrossCheck === null) {
        throw new ModeDeclarationStoreError(
          'sanitization_invalid',
          'crossCheck is no longer valid after sensitive text was redacted.',
          'Remove secrets and absolute paths from crossCheck fields, then declare again. Nothing was recorded.',
        );
      }
      assertNoUnredactableSecret(sanitizedCrossCheck, 'crossCheck');
      if (validatedCrossCheck.principles !== undefined) {
        assertPrincipleIdsUnchangedAfterRedaction({
          rawIds: validatedCrossCheck.principles.entries.map((entry) => entry.principleId),
          sanitizedIds: sanitizedCrossCheck.principles?.entries.map((entry) => entry.principleId) ?? [],
          pathPrefix: 'crossCheck.principles.entries',
          nextAction: 'Use exact principle ids without secret-like text or absolute paths, then declare again. Nothing was recorded.',
        });
      }
      crossCheck = sanitizedCrossCheck;
    }
    const content = serializeContent(declaration);
    return this.append({
      recordKind: 'declaration',
      source: input.source,
      ...target,
      contentJson: content.json,
      contentDigest: content.digest,
      actIdsJson: JSON.stringify(summarizeActIds(declaration)),
      scopeJson: scope === null ? null : JSON.stringify(scope),
      situationClass: declaration.situation.class,
      waivedRuleId: null,
      crossCheckJson: crossCheck === null ? null : JSON.stringify(crossCheck),
      recordedAt: target.recordedAt,
    }, 'declaration');
  }

  waive(input: WaiveModeInput): ModeWaiverRecord {
    const target = checkTarget(input);
    const raw = validateWaiverV1(input.waiver);
    if (!raw.ok) {
      throw new ModeDeclarationStoreError(
        'waiver_invalid',
        `Waiver is not valid: ${formatIssues(raw.errors)}`,
        'Give a rule id and a reason of 20 to 1000 characters, then waive again.',
      ).withIssues(raw.errors);
    }
    assertNoUnredactableSecret(raw.waiver, '');
    const sanitized = validateWaiverV1(sanitizeJsonValue(raw.waiver, target.projectWorkspacePath));
    if (!sanitized.ok) {
      throw new ModeDeclarationStoreError(
        'sanitization_invalid',
        `Waiver is no longer valid after sensitive text was redacted: ${formatIssues(sanitized.errors)}`,
        'Remove secrets and absolute paths from the reason and add concrete detail, then waive again.',
      ).withIssues(sanitized.errors);
    }
    assertNoUnredactableSecret(sanitized.waiver, '');
    if (sanitized.waiver.ruleId !== raw.waiver.ruleId) {
      throw new ModeDeclarationStoreError(
        'sanitization_invalid',
        'Redaction changed the rule id; the waiver would be filed against a different rule.',
        'Pass the exact rule id shown in the block message.',
      );
    }
    const content = serializeContent(sanitized.waiver);
    return this.append({
      recordKind: 'waiver',
      ...target,
      contentJson: content.json,
      contentDigest: content.digest,
      actIdsJson: null,
      scopeJson: null,
      situationClass: null,
      waivedRuleId: sanitized.waiver.ruleId,
      crossCheckJson: null,
      recordedAt: target.recordedAt,
    }, 'waiver');
  }

  /**
   * Validate quota and append one waiver in ONE immediate SQLite transaction. The outer
   * immediate transaction serializes concurrent writers before the count is read; the nested
   * append becomes a savepoint, so count+insert either both commit or neither does.
   */
  waiveWithQuota(input: WaiveModeInput, quota: number): { readonly record: ModeWaiverRecord; readonly used: number } | null {
    if (!Number.isSafeInteger(quota) || quota < 0) {
      throw new ModeDeclarationStoreError('invalid_input', 'quota must be a non-negative safe integer.', 'Pass the waiver quota from the active policy.');
    }
    const db = this.connection.getDb();
    const write = db.transaction(() => {
      const ruleId = isRecord(input.waiver) && typeof input.waiver.ruleId === 'string' ? input.waiver.ruleId : '';
      const used = this.countWaiversForRule({ hostKind: input.hostKind, projectWorkspacePath: input.projectWorkspacePath, hostSessionId: input.hostSessionId, ruleId });
      if (used >= quota) return null;
      return { record: this.waive(input), used };
    });
    try {
      return write.immediate();
    } catch (error) {
      throw translateWriteError(error);
    }
  }

  /**
   * Look up a declaration by its trusted native invocation key (64-char lowercase hex SHA-256).
   * Throws `invalid_input` for malformed keys and `record_corrupt` if the stored row fails validation.
   * Returns `null` when no record matches.
   */
  findBySourceInvocationKey(
    invocationKey: string,
  ): { record: ModeDeclarationRecord; requestDigest: string } | null {
    if (!validDigest(invocationKey)) {
      throw new ModeDeclarationStoreError(
        'invalid_input',
        'source invocation key must be a 64-character lowercase hex digest.',
        'Pass a SHA-256 hex digest computed by the trusted host adapter.',
      );
    }
    const found: unknown = this.connection.getDb()
      .prepare('SELECT * FROM mode_declarations WHERE source_invocation_key = ?')
      .get(invocationKey);
    if (found === undefined) return null;
    const record = parseRow(found, this.platform);
    if (record.recordKind !== 'declaration' || !isRecord(found) || !validDigest(found.source_request_digest)) {
      throw corrupt(record, 'source_invocation_key row is not a declaration with a valid source_request_digest');
    }
    return { record, requestDigest: found.source_request_digest };
  }

  /** V2 declarations and waivers from one host-scoped session, oldest revision first. */
  listForSession(hostKind: unknown, projectWorkspacePath: string, hostSessionId: string): ModeRecord[] {
    const key = checkScopedSessionKey(hostKind, projectWorkspacePath, hostSessionId);
    // Compute physical revision continuity before omitting the old rows. A V1
    // row with a gap must still surface that error, including at the tail.
    const rows: unknown[] = this.connection.getDb().prepare(`
      WITH scoped AS (
        SELECT *, ROW_NUMBER() OVER (ORDER BY revision) AS expected_revision,
          CASE
            WHEN record_kind = 'declaration' AND json_valid(content_json)
            THEN COALESCE(json_type(content_json, '$.version') = 'integer'
              AND json_extract(content_json, '$.version') = 1, 0)
            ELSE 0 END AS legacy_declaration
        FROM mode_declarations
        WHERE host_kind = ? AND project_workspace_path = ? AND host_session_id = ?
      )
      SELECT * FROM scoped
      WHERE legacy_declaration = 0 OR revision <> expected_revision
      ORDER BY revision ASC
    `).all(key.hostKind, key.projectWorkspacePath, key.hostSessionId);
    return rows.map((row) => {
      if (!isRecord(row) || !isPositiveInteger(row.expected_revision)) {
        throw corrupt(isRecord(row) ? row : {}, 'physical revision sequence has a gap');
      }
      if (row.revision !== row.expected_revision) {
        throw corrupt(row, `revision ${String(row.revision)} found where ${row.expected_revision} was expected; the sequence has a gap`);
      }
      return parseRow(row, this.platform);
    });
  }

  /**
   * Project directories that hold records for one host session id, in first-recorded order.
   * `pd mode show --session` knows the session but not the project; this keeps that lookup
   * exact instead of scanning a bounded list of recent sessions.
   */
  listProjectsForSession(hostSessionId: string): string[] {
    const session = checkHostSessionId(hostSessionId);
    if (!session.ok) {
      throw new ModeDeclarationStoreError(
        'session_id_invalid',
        `Host session id refused: ${session.reason}.`,
        'Use the session id the host reports for this session; do not guess one.',
      );
    }
    const rows: unknown[] = this.connection.getDb().prepare(`
      SELECT project_workspace_path, MIN(sequence) AS first_sequence
      FROM mode_declarations
      WHERE host_session_id = ? AND NOT (CASE
            WHEN record_kind = 'declaration' AND json_valid(content_json)
            THEN COALESCE(json_type(content_json, '$.version') = 'integer'
              AND json_extract(content_json, '$.version') = 1, 0)
            ELSE 0 END)
      GROUP BY project_workspace_path
      ORDER BY first_sequence ASC
    `).all(session.sessionId);
    return rows.map((row) => {
      if (!isRecord(row) || !isNonEmptyString(row.project_workspace_path)) {
        throw corrupt({}, 'project listing row has a missing or mistyped project_workspace_path');
      }
      return row.project_workspace_path;
    });
  }

  /** Host+project scopes that hold records for one host session id, in first-recorded order. */
  listScopesForSession(hostSessionId: string): { projectWorkspacePath: string; hostKind: ModeHostKind }[] {
    const session = checkHostSessionId(hostSessionId);
    if (!session.ok) {
      throw new ModeDeclarationStoreError(
        'session_id_invalid',
        `Host session id refused: ${session.reason}.`,
        'Use the session id the host reports for this session; do not guess one.',
      );
    }
    const rows: unknown[] = this.connection.getDb().prepare(`
      SELECT host_kind, project_workspace_path, MIN(sequence) AS first_sequence
      FROM mode_declarations
      WHERE host_session_id = ? AND NOT (CASE
            WHEN record_kind = 'declaration' AND json_valid(content_json)
            THEN COALESCE(json_type(content_json, '$.version') = 'integer'
              AND json_extract(content_json, '$.version') = 1, 0)
            ELSE 0 END)
      GROUP BY host_kind, project_workspace_path
      ORDER BY first_sequence ASC
    `).all(session.sessionId);
    return rows.map((row) => {
      if (!isRecord(row) || !isNonEmptyString(row.project_workspace_path) || !isHostKind(row.host_kind)) {
        throw corrupt({}, 'session scope row has a missing or mistyped column');
      }
      return { projectWorkspacePath: row.project_workspace_path, hostKind: row.host_kind };
    });
  }

  /** Sessions with the most recent activity first. */
  listRecentSessions(limit: number): ModeSessionSummary[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_RECENT_MAX) {
      throw new ModeDeclarationStoreError(
        'invalid_input',
        `limit must be an integer from 1 to ${LIST_RECENT_MAX}.`,
        'Pass a limit in range.',
      );
    }
    // Bare columns (host_kind, recorded_at) take their value from the row holding MAX(sequence).
    const rows: unknown[] = this.connection.getDb().prepare(`
      SELECT project_workspace_path, host_session_id, host_kind,
             COUNT(*) AS record_count, MAX(revision) AS latest_revision,
             recorded_at AS last_recorded_at, MAX(sequence) AS latest_sequence
      FROM mode_declarations
      WHERE NOT (CASE
            WHEN record_kind = 'declaration' AND json_valid(content_json)
            THEN COALESCE(json_type(content_json, '$.version') = 'integer'
              AND json_extract(content_json, '$.version') = 1, 0)
            ELSE 0 END)
      GROUP BY host_kind, project_workspace_path, host_session_id
      ORDER BY latest_sequence DESC
      LIMIT ?
    `).all(limit);
    return rows.map((row) => {
      if (!isSessionSummaryRow(row)) throw corrupt({}, 'session summary row has missing or mistyped columns');
      if (!isHostKind(row.host_kind) || !isIsoTimestamp(row.last_recorded_at)) {
        throw corrupt({}, 'session summary row has an unknown host_kind or a non-ISO recorded_at');
      }
      return {
        projectWorkspacePath: row.project_workspace_path,
        hostSessionId: row.host_session_id,
        hostKind: row.host_kind,
        recordCount: row.record_count,
        latestRevision: row.latest_revision,
        lastRecordedAt: row.last_recorded_at,
      };
    });
  }

  /** Every waiver for one rule at or after `since`, newest first. Metrics use the complete window; display callers may sample afterwards. */
  listWaiversForRuleSince(ruleId: string, since: Date): ModeWaiverRecord[] {
    if (!isNonEmptyString(ruleId)) {
      throw new ModeDeclarationStoreError('invalid_input', 'ruleId must be a non-empty string.', 'Pass the rule id being counted.');
    }
    if (!(since instanceof Date) || !Number.isFinite(since.getTime())) {
      throw new ModeDeclarationStoreError('invalid_input', 'since must be a valid Date.', 'Pass the start of the evidence window.');
    }
    const rows: unknown[] = this.connection.getDb().prepare(`
      SELECT * FROM mode_declarations
      WHERE record_kind = 'waiver' AND waived_rule_id = ? AND recorded_at >= ?
      ORDER BY sequence DESC
    `).all(ruleId, since.toISOString());
    return rows.map((row) => {
      const parsed = parseRow(row, this.platform);
      if (parsed.recordKind !== 'waiver') throw corrupt(parsed, 'waiver window query returned a non-waiver row');
      return parsed;
    });
  }

  countWaiversForRule({ hostKind, projectWorkspacePath, hostSessionId, ruleId }: { hostKind: unknown; projectWorkspacePath: string; hostSessionId: string; ruleId: string }): number {
    const key = checkScopedSessionKey(hostKind, projectWorkspacePath, hostSessionId);
    if (!isNonEmptyString(ruleId)) {
      throw new ModeDeclarationStoreError('invalid_input', 'ruleId must be a non-empty string.', 'Pass the rule id being waived.');
    }
    const row = this.connection.getDb().prepare(`
      SELECT COUNT(*) AS waiver_count FROM mode_declarations
      WHERE host_kind = ? AND project_workspace_path = ? AND host_session_id = ? AND record_kind = 'waiver' AND waived_rule_id = ?
    `).get(key.hostKind, key.projectWorkspacePath, key.hostSessionId, ruleId);
    if (!isRecord(row) || typeof row.waiver_count !== 'number' || !Number.isSafeInteger(row.waiver_count)) {
      throw corrupt({}, 'waiver count query returned an unexpected shape');
    }
    return row.waiver_count;
  }

  private append(row: NewRow, kind: 'declaration'): ModeDeclarationRecord;
  private append(row: NewRow, kind: 'waiver'): ModeWaiverRecord;
  private append(row: NewRow, kind: 'declaration' | 'waiver'): ModeRecord {
    const db = this.connection.getDb();
    const write = db.transaction((): ModeRecord => {
      if (row.source !== undefined) {
        const { invocationKey, requestDigest } = row.source;
        if (!validDigest(invocationKey) || !validDigest(requestDigest)) throw invocationConflict();
        const found: unknown = db.prepare('SELECT * FROM mode_declarations WHERE source_invocation_key = ?').get(invocationKey);
        if (found !== undefined) {
          const prior = parseRow(found, this.platform);
          if (!isRecord(found) || found.source_request_digest !== requestDigest || prior.recordKind !== 'declaration'
            || prior.hostKind !== row.hostKind || prior.hostSessionId !== row.hostSessionId
            || prior.projectWorkspacePath !== row.projectWorkspacePath || prior.digest !== row.contentDigest) {
            throw invocationConflict();
          }
          return { ...prior, replayed: true };
        }
      }
      const next = db.prepare(`
        SELECT COALESCE(MAX(revision), 0) + 1 AS next_revision FROM mode_declarations
        WHERE host_kind = ? AND project_workspace_path = ? AND host_session_id = ?
      `).get(row.hostKind, row.projectWorkspacePath, row.hostSessionId);
      if (!isRecord(next) || !isPositiveInteger(next.next_revision)) {
        throw corrupt({}, 'next revision query returned an unexpected shape');
      }
      const result = db.prepare(`
        INSERT INTO mode_declarations (
          record_kind, host_kind, project_workspace_path, host_session_id, revision,
          content_json, content_digest, act_ids_json, scope_json, situation_class,
          waived_rule_id, cross_check_json, act_registry_version, actor_kind, recorded_at,
          source_invocation_key, source_request_digest
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'host_agent', ?, ?, ?)
      `).run(
        row.recordKind,
        row.hostKind,
        row.projectWorkspacePath,
        row.hostSessionId,
        next.next_revision,
        row.contentJson,
        row.contentDigest,
        row.actIdsJson,
        row.scopeJson,
        row.situationClass,
        row.waivedRuleId,
        row.crossCheckJson,
        COGNITIVE_ACT_REGISTRY_VERSION,
        row.recordedAt,
        row.source?.invocationKey ?? null,
        row.source?.requestDigest ?? null,
      );
      // Read the row back through the same validation as every later reader; a write that cannot be read is a failure.
      const stored: unknown = db.prepare('SELECT * FROM mode_declarations WHERE sequence = ?').get(result.lastInsertRowid);
      return parseRow(stored, this.platform);
    });
    let record: ModeRecord;
    try {
      record = write.immediate();
    } catch (error) {
      throw translateWriteError(error);
    }
    if (record.recordKind !== kind) {
      throw corrupt(record, `wrote a ${kind} but read back a ${record.recordKind}`);
    }
    return record;
  }
}
