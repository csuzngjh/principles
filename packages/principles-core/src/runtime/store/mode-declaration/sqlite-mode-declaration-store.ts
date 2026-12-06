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
import { sanitizeStringUnbounded } from '../../evidence-sanitizer.js';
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
  validateModeDeclarationV1,
  validateWaiverV1,
  type ModeDeclarationContext,
  type ModeDeclarationV1,
  type SituationClass,
  type WaiverV1,
} from '../../internalization/rule-policy/mode-declaration.js';
import type { SqliteConnection } from '../sqlite-connection.js';

export type ModeHostKind = 'openclaw' | 'codex' | 'workbuddy';

export type ModeStoreErrorCode =
  | 'invalid_input'
  | 'session_id_invalid'
  | 'declaration_invalid'
  | 'waiver_invalid'
  | 'sanitization_invalid'
  | 'store_busy'
  | 'revision_conflict'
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

/** Outcome of the host session id rule shared by the store and Mode_CLI (Requirement 5.5). */
export type HostSessionIdCheck = { ok: true; sessionId: string } | { ok: false; reason: string };

/** Per-act evidence cross-check result (design §18). Not part of the digested content. */
export interface ModeCrossCheckEntry {
  kind: 'reference' | 'command';
  /** 0..1, or null when nothing could be checked. */
  score: number | null;
}
export type ModeCrossCheck = Partial<Record<CognitiveActId, ModeCrossCheckEntry>>;

export interface DeclareModeInput {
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
  recordKind: 'declaration';
  situationClass: SituationClass;
  mode: string;
  actIds: readonly CognitiveActId[];
  /** `acts.scope.inScope` as stored; null when the declaration has no scope act. */
  scopePaths: readonly string[] | null;
  declaration: ModeDeclarationV1;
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
const SANITIZE_MAX_DEPTH = 16;
const LIST_RECENT_MAX = 500;
const MAX_ISSUES_IN_MESSAGE = 5;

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

function isHostKind(value: unknown): value is ModeHostKind {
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
function sanitizeJsonValue(value: unknown, projectRoot: string, depth: number): unknown {
  if (depth > SANITIZE_MAX_DEPTH) {
    throw new ModeDeclarationStoreError(
      'sanitization_invalid',
      `value is nested deeper than ${SANITIZE_MAX_DEPTH} levels and cannot be sanitized`,
      'Flatten the declaration and declare again.',
    );
  }
  if (typeof value === 'string') return sanitizeStringUnbounded(value, projectRoot);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.map((item) => sanitizeJsonValue(item, projectRoot, depth + 1));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, sanitizeJsonValue(entry, projectRoot, depth + 1)]),
    );
  }
  throw new ModeDeclarationStoreError(
    'sanitization_invalid',
    `value of type ${typeof value} cannot be stored`,
    'Declare using JSON-compatible values only.',
  );
}

/**
 * Secret shapes the shared sanitizer does not redact. The table is append-only (UPDATE and
 * DELETE are blocked), so one that got in could never be removed: refuse instead of storing.
 */
const UNREDACTABLE_SECRET_PATTERNS: readonly { label: string; pattern: RegExp }[] = [
  { label: 'an AWS access key id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: 'a PEM private key block', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/ },
  { label: 'a Bearer token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/ },
];

/** Throws `sanitization_invalid` naming the field (never the value) when a string holds an unredactable secret. */
function assertNoUnredactableSecret(value: unknown, fieldPath: string, depth: number): void {
  if (depth > SANITIZE_MAX_DEPTH) return; // sanitizeJsonValue refuses over-deep values right after
  if (typeof value === 'string') {
    const hit = UNREDACTABLE_SECRET_PATTERNS.find(({ pattern }) => pattern.test(value));
    if (hit !== undefined) {
      throw new ModeDeclarationStoreError(
        'sanitization_invalid',
        `${fieldPath} contains ${hit.label}, which cannot be redacted and could not be removed from the append-only store later.`,
        'Remove the secret from the listed field and describe it in words instead, then record again. Nothing was recorded.',
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    items.forEach((item, index) => assertNoUnredactableSecret(item, `${fieldPath}[${index}]`, depth + 1));
    return;
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      assertNoUnredactableSecret(entry, fieldPath === '' ? key : `${fieldPath}.${key}`, depth + 1);
    }
  }
}

function readCrossCheck(value: unknown): ModeCrossCheck | null {
  if (!isRecord(value)) return null;
  const result: ModeCrossCheck = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isActId(key) || !isRecord(entry)) return null;
    const { kind, score } = entry;
    if (kind !== 'reference' && kind !== 'command') return null;
    if (score !== null && !(typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 1)) return null;
    result[key] = { kind, score };
  }
  return result;
}

function isIsoTimestamp(value: string): boolean {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function isModeRow(value: unknown): value is ModeRow {
  if (!isRecord(value)) return false;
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
  const outcome = validateModeDeclarationV1(parsed, {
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
    const raw = validateModeDeclarationV1(input.declaration, context);
    if (!raw.ok) {
      throw new ModeDeclarationStoreError(
        'declaration_invalid',
        `Declaration is not valid: ${formatIssues(raw.errors)}`,
        'Fix the listed fields in the declaration file and declare again.',
      ).withIssues(raw.errors);
    }
    assertNoUnredactableSecret(raw.declaration, '', 0);
    const sanitized = validateModeDeclarationV1(
      sanitizeJsonValue(raw.declaration, target.projectWorkspacePath, 0),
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
    assertNoUnredactableSecret(declaration, '', 0);
    const scope = extractScopeInScope(declaration);
    if (JSON.stringify(scope) !== JSON.stringify(extractScopeInScope(raw.declaration))) {
      throw new ModeDeclarationStoreError(
        'sanitization_invalid',
        'Redaction changed acts.scope.inScope; a scope that differs from what was declared would misjudge scope drift.',
        'Use plain project-relative paths without secret-like text in acts.scope.inScope, then declare again.',
      );
    }
    let crossCheck: ModeCrossCheck | null = null;
    if (input.crossCheck !== undefined && input.crossCheck !== null) {
      crossCheck = readCrossCheck(input.crossCheck);
      if (crossCheck === null) {
        throw new ModeDeclarationStoreError(
          'invalid_input',
          'crossCheck must map act ids to { kind: "reference" | "command", score: number 0..1 | null }.',
          'Pass a well-formed crossCheck or omit it.',
        );
      }
    }
    const content = serializeContent(declaration);
    return this.append({
      recordKind: 'declaration',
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
    assertNoUnredactableSecret(raw.waiver, '', 0);
    const sanitized = validateWaiverV1(sanitizeJsonValue(raw.waiver, target.projectWorkspacePath, 0));
    if (!sanitized.ok) {
      throw new ModeDeclarationStoreError(
        'sanitization_invalid',
        `Waiver is no longer valid after sensitive text was redacted: ${formatIssues(sanitized.errors)}`,
        'Remove secrets and absolute paths from the reason and add concrete detail, then waive again.',
      ).withIssues(sanitized.errors);
    }
    assertNoUnredactableSecret(sanitized.waiver, '', 0);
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

  /** All records of one host-scoped session, oldest revision first. Throws on any damaged row. */
  listForSession(hostKind: unknown, projectWorkspacePath: string, hostSessionId: string): ModeRecord[] {
    const key = checkScopedSessionKey(hostKind, projectWorkspacePath, hostSessionId);
    const rows: unknown[] = this.connection.getDb().prepare(`
      SELECT * FROM mode_declarations
      WHERE host_kind = ? AND project_workspace_path = ? AND host_session_id = ?
      ORDER BY revision ASC
    `).all(key.hostKind, key.projectWorkspacePath, key.hostSessionId);
    const records = rows.map((row) => parseRow(row, this.platform));
    records.forEach((record, index) => {
      if (record.revision !== index + 1) {
        throw corrupt(record, `revision ${record.revision} found where ${index + 1} was expected; the sequence has a gap`);
      }
    });
    return records;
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
      WHERE host_session_id = ?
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
      WHERE host_session_id = ?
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
          waived_rule_id, cross_check_json, act_registry_version, actor_kind, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'host_agent', ?)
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
