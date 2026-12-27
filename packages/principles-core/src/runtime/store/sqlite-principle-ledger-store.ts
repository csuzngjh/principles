/**
 * Additive `004` SQLite store for formal `principles` and append-only
 * `rule_candidate_bindings` in `.pd/state.db` (PLAN-PD-ARCH-SLIMDOWN-001 P4-3b).
 *
 * Pure SQLite operations — zero `fs` / `path` imports.
 *
 * Clean-Slate `004` compatibility:
 * - Does NOT alter `STATE_DB_SCHEMA_VERSION = '004'` or `STATE_DB_BASELINE_SCHEMA_SQL`.
 * - Provisioned on fresh `initSchema()` and lazily on write paths via
 *   `ensurePrincipleLedgerSchema(connection)`.
 * - Read paths check `sqlite_master` first and return `availability: { status: 'empty' }`
 *   on older `004` databases without executing DDL (safe for `readonly: true`).
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { normalizePrincipleText } from '../../principle-text-normalization.js';
import { isCanonicalBindingPrincipleId, parseRuleCandidateBindings, RuleCandidateBindingCorruptionError } from '../principle-tree/rule-candidate-binding.js';
import { isRecord, parseRules, parseImplementations, parseLegacyTrainingStore } from '../principle-tree/ledger-codec.js';
import type { SqliteConnection } from './sqlite-connection.js';

/** Native ledger operations need only a SQLite handle, including offline in-memory parity checks. */
type LedgerConnection = Pick<SqliteConnection, 'getDb'>;
import type {
  HybridLedgerStore,
  LedgerPrinciple,
  LedgerTreeStore,
  PrincipleValueMetrics,
} from '../types/ledger-store.js';
import type {
  RuleCandidateBinding,
  RuleCandidateBindingRevision,
} from '../types/rule-candidate-binding.js';
import type {
  PrincipleEvaluability,
  PrinciplePriority,
  PrincipleScope,
  PrincipleStatus,
} from '../types/principle-enums.js';
import type { ReuseEvidenceEntry } from '../types/principle-schema.js';

export type SqliteLedgerAvailability =
  | { status: 'ok' }
  | { status: 'empty' }
  | { status: 'unreadable'; problem: string; corrupt?: boolean };

export interface ImportHybridLedgerResult {
  readonly status: 'imported' | 'already_migrated';
  readonly principlesCount: number;
  readonly metricsCount: number;
  readonly bindingsCount: number;
  readonly bindingRevisionsCount: number;
}

const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** sha256 of a normalized text — the first-pass comparison key. */
function exactDedupDigest(normalizedText: string): string {
  return createHash('sha256').update(normalizedText, 'utf8').digest('hex');
}

/**
 * Lifecycle states that participate in exact-duplicate comparison. Kept in
 * lockstep with REUSABLE_PRINCIPLE_STATUSES (reuse-retrieval.ts): archived /
 * deprecated principles are historical material and must never block a
 * re-stated principle. (Defined locally — importing the reuse layer here would
 * create a cycle, since reuse-retrieval imports this module.)
 */
const EXACT_DEDUP_ELIGIBLE_STATUSES: ReadonlySet<string> = new Set(['candidate', 'probation', 'active']);

/**
 * In-lock scan for an existing principle whose normalized text is exactly
 * equivalent to `normalizedIncoming`. SHA-256 digests are compared first; on
 * a digest hit the normalized texts themselves are compared again before a
 * duplicate is declared, so a digest collision can never merge two distinct
 * principles.
 */
export function findExactDuplicatePrinciple<T extends Pick<LedgerPrinciple, 'id' | 'text'> & { status: string }>(
  principles: Iterable<T>,
  normalizedIncoming: string,
): T | null {
  const incomingDigest = exactDedupDigest(normalizedIncoming);
  for (const principle of principles) {
    if (typeof principle?.text !== 'string') continue;
    // Only canonical UUID rows may survive dedup: identity resolution rejects
    // non-UUID targets (e.g. legacy T-01..T-10 bootstrap rows) as target_ineligible.
    if (!isCanonicalBindingPrincipleId(principle.id)) continue;
    if (!EXACT_DEDUP_ELIGIBLE_STATUSES.has(principle.status)) continue;
    const normalizedExisting = normalizePrincipleText(principle.text);
    if (exactDedupDigest(normalizedExisting) !== incomingDigest) continue;
    if (normalizedExisting !== normalizedIncoming) continue;
    return principle;
  }
  return null;
}

const REUSE_EVIDENCE_KEYS: readonly string[] = [
  'painId',
  'candidateId',
  'decision',
  'actor',
  'reason',
  'decidedAt',
  'decisionId',
];

/**
 * Runtime shape check for an untrusted reuse evidence entry (rc-1/rc-2/rc-3).
 * The caller-side decision surface parses owner/model output, so the ledger
 * writer re-validates at this boundary: any malformed or unexpected field
 * refuses the write — a half-valid evidence row must never land in the ledger.
 */
export function validateReuseEvidenceEntry(entry: unknown): asserts entry is ReuseEvidenceEntry {
  const refuse = (detail: string): never => {
    throw new Error(
      `appendReuseEvidence: malformed reuse evidence entry (${detail}) — refusing to write (fail closed).`,
    );
  };
  if (!isRecord(entry)) return refuse(`expected an object, got ${typeof entry}`);
  for (const key of Object.keys(entry)) {
    if (!REUSE_EVIDENCE_KEYS.includes(key)) refuse(`unknown field "${key}"`);
  }
  if (typeof entry.painId !== 'string' || entry.painId.trim() === '') refuse('painId must be a non-empty string');
  if (typeof entry.candidateId !== 'string' || entry.candidateId.trim() === '') {
    refuse('candidateId must be a non-empty string');
  }
  if (entry.decision !== 'reuse') refuse('decision must be exactly "reuse"');
  if (!isRecord(entry.actor)) return refuse('actor must be an object');
  if (entry.actor.kind !== 'owner' && entry.actor.kind !== 'ai_owner') {
    refuse('actor.kind must be "owner" or "ai_owner"');
  }
  if (typeof entry.actor.id !== 'string' || entry.actor.id.trim() === '') refuse('actor.id must be a non-empty string');
  if (typeof entry.reason !== 'string' || entry.reason.trim() === '') refuse('reason must be a non-empty string');
  if (typeof entry.decidedAt !== 'string' || entry.decidedAt.trim() === '' || Number.isNaN(Date.parse(entry.decidedAt))) {
    refuse('decidedAt must be a parseable date string');
  }
  if (entry.decisionId !== undefined && (typeof entry.decisionId !== 'string' || entry.decisionId.trim() === '')) {
    refuse('decisionId, when present, must be a non-empty string');
  }
}

const NAMED_PRINCIPLE_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'version',
  'text',
  'coreAxiomId',
  'triggerPattern',
  'action',
  'status',
  'priority',
  'scope',
  'domain',
  'evaluability',
  'valueScore',
  'adherenceRate',
  'painPreventedCount',
  'lastPainPreventedAt',
  'derivedFromPainIds',
  'ruleIds',
  'conflictsWithPrincipleIds',
  'supersedesPrincipleId',
  'createdAt',
  'updatedAt',
  'deprecatedAt',
  'deprecatedReason',
  'compilationRetryCount',
  'reuseEvidence',
  'suggestedRules',
  'lastTriggeredAt',
  'detectorMetadata',
]);

const NAMED_REVISION_FIELDS: ReadonlySet<string> = new Set([
  'revision',
  'decisionId',
  'requestId',
  'action',
  'principleId',
  'reason',
  'decidedAt',
  'owner',
  'reviewedCandidateDigest',
  'reviewedPrincipleDigest',
]);

const PRINCIPLE_LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS principles (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  text TEXT NOT NULL DEFAULT '',
  core_axiom_id TEXT,
  trigger_pattern TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('candidate','probation','active','deprecated','archived')),
  priority TEXT NOT NULL DEFAULT 'P1' CHECK (priority IN ('P0','P1','P2')),
  scope TEXT NOT NULL DEFAULT 'general' CHECK (scope IN ('general','domain','scenario')),
  domain TEXT,
  evaluability TEXT NOT NULL DEFAULT 'manual_only' CHECK (evaluability IN ('deterministic','weak_heuristic','manual_only')),
  value_score REAL NOT NULL DEFAULT 0,
  adherence_rate REAL NOT NULL DEFAULT 0,
  pain_prevented_count INTEGER NOT NULL DEFAULT 0,
  last_pain_prevented_at TEXT,
  derived_from_pain_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(derived_from_pain_ids_json)),
  rule_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(rule_ids_json)),
  conflicts_with_principle_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(conflicts_with_principle_ids_json)),
  supersedes_principle_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deprecated_at TEXT,
  deprecated_reason TEXT,
  compilation_retry_count INTEGER,
  reuse_evidence_json TEXT CHECK (reuse_evidence_json IS NULL OR json_valid(reuse_evidence_json)),
  metrics_json TEXT CHECK (metrics_json IS NULL OR json_valid(metrics_json)),
  suggested_rules_json TEXT CHECK (suggested_rules_json IS NULL OR json_valid(suggested_rules_json)),
  last_triggered_at TEXT,
  detector_metadata_json TEXT CHECK (detector_metadata_json IS NULL OR json_valid(detector_metadata_json)),
  extra_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(extra_json))
);

CREATE INDEX IF NOT EXISTS idx_principles_id_version ON principles (id, version);
CREATE INDEX IF NOT EXISTS idx_principles_status ON principles (status);

CREATE TABLE IF NOT EXISTS rule_candidate_bindings (
  candidate_id TEXT NOT NULL CHECK (length(trim(candidate_id)) > 0),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  decision_id TEXT NOT NULL UNIQUE CHECK (length(trim(decision_id)) > 0),
  request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
  action TEXT NOT NULL CHECK (action IN ('bind','revoke')),
  principle_id TEXT NOT NULL CHECK (length(trim(principle_id)) > 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0 AND length(reason) <= 2000),
  decided_at TEXT NOT NULL,
  owner_actor_id TEXT NOT NULL CHECK (length(trim(owner_actor_id)) > 0),
  owner_source TEXT NOT NULL CHECK (owner_source = 'authenticated_console'),
  reviewed_candidate_digest TEXT NOT NULL,
  reviewed_principle_digest TEXT NOT NULL,
  extra_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(extra_json)),
  PRIMARY KEY (candidate_id, revision)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_rcb_owner_request
  ON rule_candidate_bindings (owner_actor_id, request_id);
CREATE INDEX IF NOT EXISTS idx_rcb_principle_id
  ON rule_candidate_bindings (principle_id);

CREATE TABLE IF NOT EXISTS principle_ledger_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const UPSERT_PRINCIPLE_SQL = `
INSERT INTO principles (
  id, version, text, core_axiom_id, trigger_pattern, action,
  status, priority, scope, domain, evaluability,
  value_score, adherence_rate, pain_prevented_count, last_pain_prevented_at,
  derived_from_pain_ids_json, rule_ids_json, conflicts_with_principle_ids_json,
  supersedes_principle_id, created_at, updated_at,
  deprecated_at, deprecated_reason, compilation_retry_count,
  reuse_evidence_json, metrics_json, suggested_rules_json,
  last_triggered_at, detector_metadata_json, extra_json
) VALUES (
  @id, @version, @text, @core_axiom_id, @trigger_pattern, @action,
  @status, @priority, @scope, @domain, @evaluability,
  @value_score, @adherence_rate, @pain_prevented_count, @last_pain_prevented_at,
  @derived_from_pain_ids_json, @rule_ids_json, @conflicts_with_principle_ids_json,
  @supersedes_principle_id, @created_at, @updated_at,
  @deprecated_at, @deprecated_reason, @compilation_retry_count,
  @reuse_evidence_json, @metrics_json, @suggested_rules_json,
  @last_triggered_at, @detector_metadata_json, @extra_json
) ON CONFLICT(id) DO UPDATE SET
  version = excluded.version,
  text = excluded.text,
  core_axiom_id = excluded.core_axiom_id,
  trigger_pattern = excluded.trigger_pattern,
  action = excluded.action,
  status = excluded.status,
  priority = excluded.priority,
  scope = excluded.scope,
  domain = excluded.domain,
  evaluability = excluded.evaluability,
  value_score = excluded.value_score,
  adherence_rate = excluded.adherence_rate,
  pain_prevented_count = excluded.pain_prevented_count,
  last_pain_prevented_at = excluded.last_pain_prevented_at,
  derived_from_pain_ids_json = excluded.derived_from_pain_ids_json,
  rule_ids_json = excluded.rule_ids_json,
  conflicts_with_principle_ids_json = excluded.conflicts_with_principle_ids_json,
  supersedes_principle_id = excluded.supersedes_principle_id,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  deprecated_at = excluded.deprecated_at,
  deprecated_reason = excluded.deprecated_reason,
  compilation_retry_count = excluded.compilation_retry_count,
  reuse_evidence_json = excluded.reuse_evidence_json,
  metrics_json = excluded.metrics_json,
  suggested_rules_json = excluded.suggested_rules_json,
  last_triggered_at = excluded.last_triggered_at,
  detector_metadata_json = excluded.detector_metadata_json,
  extra_json = excluded.extra_json
`;

const INSERT_BINDING_SQL = `
INSERT INTO rule_candidate_bindings (
  candidate_id, revision, decision_id, request_id, action,
  principle_id, reason, decided_at, owner_actor_id, owner_source,
  reviewed_candidate_digest, reviewed_principle_digest, extra_json
) VALUES (
  @candidate_id, @revision, @decision_id, @request_id, @action,
  @principle_id, @reason, @decided_at, @owner_actor_id, @owner_source,
  @reviewed_candidate_digest, @reviewed_principle_digest, @extra_json
)
`;

const UPSERT_META_SQL = `
INSERT OR REPLACE INTO principle_ledger_meta (key, value, updated_at)
VALUES (@key, @value, @updated_at)
`;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function parseJsonRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!isPlainRecord(parsed)) throw new Error('Malformed ledger JSON object column');
  return parsed;
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed) || !parsed.every((item): item is string => typeof item === 'string')) throw new Error('Malformed ledger array column');
  return parsed;
}

function parseReuseEvidenceArray(raw: unknown): ReuseEvidenceEntry[] | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new Error('Malformed reuse evidence column');
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('Malformed reuseEvidence: expected array');
  // Preserve historical evidence entries exactly. Readers check record shape before
  // consuming evidence; new entries pass validateReuseEvidenceEntry at append.
  // runtime-contract-exempt: ERR-005 historical partial evidence must survive lossless import; consumers validate before authority, append validates new entries
  return parsed as ReuseEvidenceEntry[];
}

function parsePrincipleValueMetrics(raw: unknown): PrincipleValueMetrics | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const parsed = JSON.parse(raw) as unknown;
  if (!isPlainRecord(parsed) || typeof parsed.principleId !== 'string') return undefined;
  return { ...parsed, principleId: parsed.principleId };
}

function createEmptyTree(lastUpdated = new Date(0).toISOString()): LedgerTreeStore {
  return {
    principles: {},
    rules: {},
    implementations: {},
    metrics: {},
    lastUpdated,
  };
}

function hasTable(connection: LedgerConnection, tableName: string): boolean {
  const row = connection
    .getDb()
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return row !== undefined;
}

export function ensurePrincipleLedgerSchema(connection: LedgerConnection): void {
  const db = connection.getDb();
  db.transaction(() => {
    const count = ['principles', 'rule_candidate_bindings', 'principle_ledger_meta'].filter(table => hasTable(connection, table)).length;
    if (count !== 0 && count !== 3) throw new Error('Incomplete principle ledger schema; refusing to recreate missing history');
    if (count === 0) db.exec(PRINCIPLE_LEDGER_DDL);
  }).immediate();
}

function serializePrincipleRow(
  principle: LedgerPrinciple,
  metrics: PrincipleValueMetrics | undefined,
): Record<string, unknown> {
  if (RESERVED_KEYS.has(principle.id)) {
    throw new Error(`Refusing reserved principle id "${principle.id}".`);
  }
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(principle)) {
    if (!NAMED_PRINCIPLE_FIELDS.has(key) && !RESERVED_KEYS.has(key) && value !== undefined) {
      extra[key] = value;
    }
  }
  const nowIso = new Date().toISOString();
  return {
    id: principle.id,
    version: Number.isInteger(principle.version) && principle.version >= 1 ? principle.version : 1,
    text: typeof principle.text === 'string' ? principle.text : '',
    core_axiom_id: typeof principle.coreAxiomId === 'string' ? principle.coreAxiomId : null,
    trigger_pattern: typeof principle.triggerPattern === 'string' ? principle.triggerPattern : '',
    action: typeof principle.action === 'string' ? principle.action : '',
    status: principle.status,
    priority: principle.priority ?? 'P1',
    scope: principle.scope ?? 'general',
    domain: typeof principle.domain === 'string' ? principle.domain : null,
    evaluability: principle.evaluability ?? 'manual_only',
    value_score: typeof principle.valueScore === 'number' ? principle.valueScore : 0,
    adherence_rate: typeof principle.adherenceRate === 'number' ? principle.adherenceRate : 0,
    pain_prevented_count: typeof principle.painPreventedCount === 'number' ? Math.trunc(principle.painPreventedCount) : 0,
    last_pain_prevented_at: typeof principle.lastPainPreventedAt === 'string' ? principle.lastPainPreventedAt : null,
    derived_from_pain_ids_json: JSON.stringify(Array.isArray(principle.derivedFromPainIds) ? principle.derivedFromPainIds : []),
    rule_ids_json: JSON.stringify(Array.isArray(principle.ruleIds) ? principle.ruleIds : []),
    conflicts_with_principle_ids_json: JSON.stringify(Array.isArray(principle.conflictsWithPrincipleIds) ? principle.conflictsWithPrincipleIds : []),
    supersedes_principle_id: typeof principle.supersedesPrincipleId === 'string' ? principle.supersedesPrincipleId : null,
    created_at: typeof principle.createdAt === 'string' ? principle.createdAt : nowIso,
    updated_at: typeof principle.updatedAt === 'string' ? principle.updatedAt : nowIso,
    deprecated_at: typeof principle.deprecatedAt === 'string' ? principle.deprecatedAt : null,
    deprecated_reason: typeof principle.deprecatedReason === 'string' ? principle.deprecatedReason : null,
    compilation_retry_count: typeof principle.compilationRetryCount === 'number' ? Math.trunc(principle.compilationRetryCount) : null,
    // Keep SQL NULL when reuseEvidence is absent so deserialization omits the key
    // and preserves byte-identical review digests.
    reuse_evidence_json: principle.reuseEvidence === undefined ? null : JSON.stringify(principle.reuseEvidence),
    metrics_json: metrics !== undefined ? JSON.stringify(metrics) : null,
    suggested_rules_json: Array.isArray(principle.suggestedRules) ? JSON.stringify(principle.suggestedRules) : null,
    last_triggered_at: typeof principle.lastTriggeredAt === 'string' ? principle.lastTriggeredAt : null,
    detector_metadata_json: principle.detectorMetadata !== undefined ? JSON.stringify(principle.detectorMetadata) : null,
    extra_json: JSON.stringify(extra),
  };
}

function deserializePrincipleRow(row: Record<string, unknown>): {
  principle: LedgerPrinciple;
  metrics: PrincipleValueMetrics | undefined;
} {
  const extra = parseJsonRecord(row.extra_json);
  const principle: LedgerPrinciple = {
    ...extra,
    id: String(row.id),
    version: Number(row.version),
    text: String(row.text),
    triggerPattern: String(row.trigger_pattern),
    action: String(row.action),
    status: String(row.status) as PrincipleStatus,
    priority: String(row.priority) as PrinciplePriority,
    scope: String(row.scope) as PrincipleScope,
    evaluability: String(row.evaluability) as PrincipleEvaluability,
    valueScore: Number(row.value_score),
    adherenceRate: Number(row.adherence_rate),
    painPreventedCount: Number(row.pain_prevented_count),
    derivedFromPainIds: parseStringArray(row.derived_from_pain_ids_json),
    ruleIds: parseStringArray(row.rule_ids_json),
    conflictsWithPrincipleIds: parseStringArray(row.conflicts_with_principle_ids_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };

  if (typeof row.core_axiom_id === 'string') principle.coreAxiomId = row.core_axiom_id;
  if (typeof row.domain === 'string') principle.domain = row.domain;
  if (typeof row.last_pain_prevented_at === 'string') principle.lastPainPreventedAt = row.last_pain_prevented_at;
  if (typeof row.supersedes_principle_id === 'string') principle.supersedesPrincipleId = row.supersedes_principle_id;
  if (typeof row.deprecated_at === 'string') principle.deprecatedAt = row.deprecated_at;
  if (typeof row.deprecated_reason === 'string') principle.deprecatedReason = row.deprecated_reason;
  if (typeof row.compilation_retry_count === 'number') principle.compilationRetryCount = row.compilation_retry_count;
  // Crucial invariant: omit `reuseEvidence` key when column is NULL.
  const reuseEvidence = parseReuseEvidenceArray(row.reuse_evidence_json);
  if (reuseEvidence !== undefined) {
    principle.reuseEvidence = reuseEvidence;
  }
  if (typeof row.suggested_rules_json === 'string') {
    principle.suggestedRules = parseStringArray(row.suggested_rules_json);
  }
  if (typeof row.last_triggered_at === 'string') principle.lastTriggeredAt = row.last_triggered_at;
  if (typeof row.detector_metadata_json === 'string') {
    principle.detectorMetadata = JSON.parse(row.detector_metadata_json) as unknown;
  }

  const metrics = parsePrincipleValueMetrics(row.metrics_json);
  return { principle, metrics };
}

function serializeRevisionRow(
  candidateId: string,
  rev: RuleCandidateBindingRevision,
): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rev)) {
    if (!NAMED_REVISION_FIELDS.has(key) && !RESERVED_KEYS.has(key) && value !== undefined) {
      extra[key] = value;
    }
  }
  return {
    candidate_id: candidateId,
    revision: rev.revision,
    decision_id: rev.decisionId,
    request_id: rev.requestId,
    action: rev.action,
    principle_id: rev.principleId,
    reason: rev.reason,
    decided_at: rev.decidedAt,
    owner_actor_id: rev.owner.actorId,
    owner_source: rev.owner.source,
    reviewed_candidate_digest: rev.reviewedCandidateDigest,
    reviewed_principle_digest: rev.reviewedPrincipleDigest,
    extra_json: JSON.stringify({ ...extra, owner: rev.owner }),
  };
}

function deserializeRevisionRow(row: Record<string, unknown>): RuleCandidateBindingRevision {
  const extra = parseJsonRecord(row.extra_json);
  return {
    ...extra,
    revision: Number(row.revision),
    decisionId: String(row.decision_id),
    requestId: String(row.request_id),
    action: String(row.action) as 'bind' | 'revoke',
    principleId: String(row.principle_id),
    reason: String(row.reason),
    decidedAt: String(row.decided_at),
    owner: {
      ...(isPlainRecord(extra.owner) ? extra.owner : {}),
      actorId: String(row.owner_actor_id),
      source: String(row.owner_source) as 'authenticated_console',
    },
    reviewedCandidateDigest: String(row.reviewed_candidate_digest),
    reviewedPrincipleDigest: String(row.reviewed_principle_digest),
  };
}

/**
 * Read-only-safe loader: never executes DDL on a `readonly` connection.
 */
export function readSqlitePrincipleLedgerState(connection: LedgerConnection): {
  ledger: HybridLedgerStore;
  availability: SqliteLedgerAvailability;
} {
  try {
    return connection.getDb().transaction(() => {
    const count = ['principles', 'rule_candidate_bindings', 'principle_ledger_meta'].filter(table => hasTable(connection, table)).length;
    if (count !== 0 && count !== 3) throw new Error('Incomplete principle ledger schema');
    if (count === 0) {
      return { ledger: { trainingStore: {}, tree: createEmptyTree() }, availability: { status: 'empty' } } as const;
    }
    const db = connection.getDb();
    const principleRows: unknown[] = db.prepare('SELECT * FROM principles ORDER BY rowid ASC').all();

    const principles: Record<string, LedgerPrinciple> = {};
    const metrics: Record<string, PrincipleValueMetrics> = {};
    for (const row of principleRows) {
      if (!isPlainRecord(row)) continue;
      const id = String(row.id);
      if (RESERVED_KEYS.has(id)) continue;
      const decoded = deserializePrincipleRow(row);
      principles[id] = decoded.principle;
      if (decoded.metrics !== undefined) {
        metrics[id] = decoded.metrics;
      }
    }

    const ruleCandidateBindings: Record<string, RuleCandidateBinding> = {};
    if (hasTable(connection, 'rule_candidate_bindings')) {
      const bindingRows: unknown[] = db
        .prepare('SELECT * FROM rule_candidate_bindings ORDER BY candidate_id ASC, revision ASC')
        .all();
      for (const row of bindingRows) {
        if (!isPlainRecord(row)) continue;
        const candidateId = String(row.candidate_id);
        if (RESERVED_KEYS.has(candidateId)) continue;
        const existing = ruleCandidateBindings[candidateId] ?? { candidateId, revisions: [] };
        existing.revisions.push(deserializeRevisionRow(row));
        ruleCandidateBindings[candidateId] = existing;
      }
    }

    let lastUpdated = new Date(0).toISOString();
    let importedHistorical: { trainingStore: HybridLedgerStore['trainingStore']; tree: Partial<LedgerTreeStore>; bindingExtras?: Record<string, Record<string, unknown>> } = { trainingStore: {}, tree: {} };
    if (hasTable(connection, 'principle_ledger_meta')) {
      const metaRow: unknown = db
        .prepare("SELECT value FROM principle_ledger_meta WHERE key = 'last_updated' LIMIT 1")
        .get();
      if (isPlainRecord(metaRow) && typeof metaRow.value === 'string') {
        lastUpdated = metaRow.value;
      }
      const legacy: unknown = db.prepare("SELECT value FROM principle_ledger_meta WHERE key = 'historical_projection'").get();
      if (legacy !== undefined) {
        if (!isPlainRecord(legacy) || typeof legacy.value !== 'string') throw new Error('Malformed historical projection');
        const projection: unknown = JSON.parse(legacy.value);
        if (!isPlainRecord(projection) || !isPlainRecord(projection.trainingStore) || !isPlainRecord(projection.tree)) throw new Error('Malformed historical projection');
        const { principles: _p, metrics: _m, ruleCandidateBindings: _b, lastUpdated: _u, ...history } = projection.tree;
        const bindingExtras: Record<string, Record<string, unknown>> = {};
        if (projection.bindingExtras !== undefined) {
          if (!isPlainRecord(projection.bindingExtras)) throw new Error('Malformed binding history metadata');
          for (const [id, extra] of Object.entries(projection.bindingExtras)) {
            if (RESERVED_KEYS.has(id) || !isPlainRecord(extra)) throw new Error('Malformed binding history metadata');
            bindingExtras[id] = extra;
          }
        }
        importedHistorical = {
          trainingStore: parseLegacyTrainingStore(projection.trainingStore),
          tree: { ...history, rules: parseRules(history.rules), implementations: parseImplementations(history.implementations) },
          bindingExtras,
        };
      }
      const orphanRows: unknown[] = db
        .prepare("SELECT key, value FROM principle_ledger_meta WHERE key LIKE 'orphan_metrics:%'")
        .all();
      for (const orphan of orphanRows) {
        if (!isPlainRecord(orphan) || typeof orphan.key !== 'string') continue;
        const pid = orphan.key.slice('orphan_metrics:'.length);
        if (!pid || RESERVED_KEYS.has(pid) || Object.hasOwn(metrics, pid)) continue;
        const parsedMetrics = parsePrincipleValueMetrics(orphan.value);
        if (parsedMetrics !== undefined) metrics[pid] = parsedMetrics;
      }
    }

    for (const [candidateId, binding] of Object.entries(ruleCandidateBindings)) {
      const ext = importedHistorical.bindingExtras?.[candidateId];
      if (ext) ruleCandidateBindings[candidateId] = { ...ext, ...binding };
    }
    const tree: LedgerTreeStore = {
      rules: {},
      implementations: {},
      ...importedHistorical.tree,
      principles,
      metrics,
      lastUpdated,
      ...(Object.keys(ruleCandidateBindings).length > 0 ? { ruleCandidateBindings: parseRuleCandidateBindings(ruleCandidateBindings) } : {}),
    };
    return { ledger: { trainingStore: importedHistorical.trainingStore, tree }, availability: { status: 'ok' } } as const;
    }).deferred();
  } catch (err: unknown) {
    return {
      ledger: { trainingStore: {}, tree: createEmptyTree() },
      availability: { status: 'unreadable', problem: err instanceof Error ? err.message : String(err), ...(err instanceof RuleCandidateBindingCorruptionError ? { corrupt: true } : {}) },
    };
  }
}

/**
 * Test/synthetic fixture seeding only. Never used by production ledger mutations.
 * Rewrite fixture rows inside a `BEGIN IMMEDIATE` transaction.
 * Preserves the `treeWithoutBindingAuthority` invariant: NEVER modifies
 * `rule_candidate_bindings`.
 */
export function writeSqlitePrincipleLedger(
  connection: SqliteConnection,
  store: HybridLedgerStore,
): void {
  ensurePrincipleLedgerSchema(connection);
  const db = connection.getDb();
  const upsertPrinciple = db.prepare(UPSERT_PRINCIPLE_SQL);
  const upsertMeta = db.prepare(UPSERT_META_SQL);
  const deleteMissing = db.prepare('DELETE FROM principles');
  const deleteOrphans = db.prepare("DELETE FROM principle_ledger_meta WHERE key LIKE 'orphan_metrics:%'");

  const tx = db.transaction(() => {
    deleteMissing.run();
    deleteOrphans.run();

    const writtenIds = new Set<string>();
    for (const [id, principle] of Object.entries(store.tree.principles)) {
      if (RESERVED_KEYS.has(id)) continue;
      const metrics = Object.hasOwn(store.tree.metrics, id) ? store.tree.metrics[id] : undefined;
      upsertPrinciple.run(serializePrincipleRow({ ...principle, id }, metrics));
      writtenIds.add(id);
    }

    const nowIso = new Date().toISOString();
    for (const [pid, metric] of Object.entries(store.tree.metrics)) {
      if (RESERVED_KEYS.has(pid) || writtenIds.has(pid)) continue;
      upsertMeta.run({
        key: `orphan_metrics:${pid}`,
        value: JSON.stringify(metric),
        updated_at: nowIso,
      });
    }

    const { principles: _p, metrics: _m, ruleCandidateBindings: _b, lastUpdated: _u, ...historicalTree } = store.tree;
    upsertMeta.run({ key: 'historical_projection', value: JSON.stringify({ trainingStore: store.trainingStore, tree: historicalTree,
      bindingExtras: Object.fromEntries(Object.entries(store.tree.ruleCandidateBindings ?? {}).map(([id, { candidateId: _c, revisions: _r, ...rest }]) => [id, rest])) }), updated_at: nowIso });
    upsertMeta.run({
      key: 'last_updated',
      value: store.tree.lastUpdated || nowIso,
      updated_at: nowIso,
    });
  });

  tx.immediate();
}

export function addSqlitePrinciple(
  connection: SqliteConnection,
  principle: LedgerPrinciple,
): LedgerPrinciple {
  ensurePrincipleLedgerSchema(connection);
  if (RESERVED_KEYS.has(principle.id)) {
    throw new Error(`Refusing reserved principle id "${principle.id}".`);
  }
  const db = connection.getDb();
  const upsertPrinciple = db.prepare(UPSERT_PRINCIPLE_SQL);
  const upsertMeta = db.prepare(UPSERT_META_SQL);

  return db.transaction(() => {
    const current = readSqlitePrincipleLedgerState(connection);
    if (current.availability.status === 'unreadable') throw new Error(current.availability.problem);
    const duplicate = findExactDuplicatePrinciple(Object.values(current.ledger.tree.principles), normalizePrincipleText(principle.text));
    const now = new Date().toISOString();
    if (!duplicate) {
      const metric = current.ledger.tree.metrics[principle.id];
      upsertPrinciple.run(serializePrincipleRow(principle, metric));
      db.prepare("DELETE FROM principle_ledger_meta WHERE key = ?").run(`orphan_metrics:${principle.id}`);
    }
    upsertMeta.run({ key: 'last_updated', value: now, updated_at: now });
    return duplicate ?? principle;
  }).immediate();
}

export function updateSqlitePrinciple(
  connection: SqliteConnection,
  principleId: string,
  options: {
    readonly updates: Partial<LedgerPrinciple>;
    readonly onlyFromStatus?: readonly PrincipleStatus[];
  },
): LedgerPrinciple {
  const { updates, onlyFromStatus } = options;
  ensurePrincipleLedgerSchema(connection);
  if (RESERVED_KEYS.has(principleId)) {
    throw new Error(`Cannot update reserved principle id "${principleId}".`);
  }
  const db = connection.getDb();
  const selectRow = db.prepare('SELECT * FROM principles WHERE id = ? LIMIT 1');
  const upsertPrinciple = db.prepare(UPSERT_PRINCIPLE_SQL);
  const upsertMeta = db.prepare(UPSERT_META_SQL);

  const tx = db.transaction(() => {
    const raw: unknown = selectRow.get(principleId);
    if (!isPlainRecord(raw)) {
      throw new Error(`Cannot update missing principle "${principleId}".`);
    }
    const { principle: existing, metrics } = deserializePrincipleRow(raw);
    if (onlyFromStatus && !onlyFromStatus.includes(existing.status)) {
      throw new Error(
        `Cannot update principle "${principleId}" from status "${existing.status}". `
        + `Allowed: ${onlyFromStatus.join(', ')}`,
      );
    }
    const updated: LedgerPrinciple = {
      ...existing,
      ...updates,
      id: principleId,
      ruleIds: updates.ruleIds ? uniqueStrings(updates.ruleIds) : existing.ruleIds,
      derivedFromPainIds: updates.derivedFromPainIds
        ? uniqueStrings(updates.derivedFromPainIds)
        : existing.derivedFromPainIds,
      conflictsWithPrincipleIds: updates.conflictsWithPrincipleIds
        ? uniqueStrings(updates.conflictsWithPrincipleIds)
        : existing.conflictsWithPrincipleIds,
    };
    upsertPrinciple.run(serializePrincipleRow(updated, metrics));
    upsertMeta.run({ key: 'last_updated', value: new Date().toISOString(), updated_at: new Date().toISOString() });
    return updated;
  });

  return tx.immediate();
}

/**
 * Idempotently append a reuse evidence entry WITHOUT mutating `updated_at`
 * (preserves INV-R05).
 */
export function appendSqliteReuseEvidence(
  connection: SqliteConnection,
  principleId: string,
  entry: ReuseEvidenceEntry,
): { principleId: string; reuseEvidence: ReuseEvidenceEntry[]; appended: boolean } {
  ensurePrincipleLedgerSchema(connection);
  validateReuseEvidenceEntry(entry);
  if (!isCanonicalBindingPrincipleId(principleId)) {
    throw new Error(`Cannot append reuse evidence: target principleId "${principleId}" is not a canonical UUID ledger principle id.`);
  }
  if (RESERVED_KEYS.has(principleId)) {
    throw new Error(`Cannot append reuse evidence to reserved principle id "${principleId}".`);
  }
  const db = connection.getDb();
  const selectRow = db.prepare('SELECT reuse_evidence_json FROM principles WHERE id = ? LIMIT 1');
  const updateCol = db.prepare('UPDATE principles SET reuse_evidence_json = ? WHERE id = ?');

  const tx = db.transaction(() => {
    const row: unknown = selectRow.get(principleId);
    if (!isPlainRecord(row)) {
      throw new Error(`Cannot append reuse evidence to missing principle "${principleId}".`);
    }
    const current: ReuseEvidenceEntry[] = parseReuseEvidenceArray(row.reuse_evidence_json) ?? [];
    const now = new Date().toISOString();
    db.prepare(UPSERT_META_SQL).run({ key: 'last_updated', value: now, updated_at: now });
    if (current.some((existing) => isRecord(existing) && existing.candidateId === entry.candidateId)) {
      return { principleId, reuseEvidence: current, appended: false };
    }
    const next = [...current, entry];
    updateCol.run(JSON.stringify(next), principleId);
    return { principleId, reuseEvidence: next, appended: true };
  });

  return tx.immediate();
}

/**
 * B1 fast-path resolution: no new principle on a miss. Lookup and evidence
 * append share the existing SQLite write transaction so a lifecycle change
 * cannot invalidate the match between them.
 */
export function tryAppendExactReuseEvidence(connection: SqliteConnection, text: string, evidence: ReuseEvidenceEntry): { principleId: string; evidence: ReuseEvidenceEntry } | null {
  const state = readSqlitePrincipleLedgerState(connection);
  if (state.availability.status === 'unreadable') throw new Error(state.availability.problem);
  const duplicate = findExactDuplicatePrinciple(Object.values(state.ledger.tree.principles), normalizePrincipleText(text));
  if (!duplicate || duplicate.derivedFromPainIds.includes(evidence.candidateId)) return null;
  const appended = appendSqliteReuseEvidence(connection, duplicate.id, evidence);
  const recorded = appended.reuseEvidence.find(item => item.candidateId === evidence.candidateId);
  if (!recorded) throw new Error('Exact duplicate reuse evidence was not recorded');
  return { principleId: duplicate.id, evidence: recorded };
}

export function updateSqlitePrincipleMetrics(
  connection: SqliteConnection,
  principleId: string,
  metrics: PrincipleValueMetrics,
): PrincipleValueMetrics {
  ensurePrincipleLedgerSchema(connection);
  if (RESERVED_KEYS.has(principleId)) {
    throw new Error(`Cannot update metrics for reserved principle id "${principleId}".`);
  }
  metrics = { ...metrics, principleId };
  const db = connection.getDb();
  const tx = db.transaction(() => {
    const now = new Date().toISOString();
    db.prepare(UPSERT_META_SQL).run({ key: 'last_updated', value: now, updated_at: now });
    const exists = db.prepare('SELECT 1 FROM principles WHERE id = ? LIMIT 1').get(principleId);
    if (exists) {
      db.prepare('UPDATE principles SET metrics_json = ? WHERE id = ?').run(JSON.stringify(metrics), principleId);
    } else {
      db.prepare(UPSERT_META_SQL).run({
        key: `orphan_metrics:${principleId}`,
        value: JSON.stringify(metrics),
        updated_at: new Date().toISOString(),
      });
    }
  });
  tx.immediate();
  return metrics;
}

export function appendSqliteRuleCandidateBindingRevision(
  connection: SqliteConnection,
  candidateId: string,
  revision: RuleCandidateBindingRevision,
): { inserted: boolean } {
  ensurePrincipleLedgerSchema(connection);
  const db = connection.getDb();
  const stmt = db.prepare(INSERT_BINDING_SQL);
  const result = stmt.run(serializeRevisionRow(candidateId, revision));
  return { inserted: result.changes > 0 };
}

/** Compare parsed historical values, not property order or undefined optional keys. */
export function ledgerEquivalent(left: HybridLedgerStore, right: HybridLedgerStore): boolean {
  const canonical = (store: HybridLedgerStore): unknown => {
    const { ruleCandidateBindings, ...tree } = store.tree;
    return JSON.parse(JSON.stringify({ trainingStore: store.trainingStore, tree: {
      ...tree,
      ...(Object.keys(ruleCandidateBindings ?? {}).length ? { ruleCandidateBindings } : {}),
    } }));
  };
  return isDeepStrictEqual(canonical(left), canonical(right));
}

/** One predicate for offline preflight and the actual immediate import transaction. */
export function assessSqliteLedgerDestination(connection: LedgerConnection, source: HybridLedgerStore): 'empty' | 'identical' {
  const current = readSqlitePrincipleLedgerState(connection);
  if (current.availability.status === 'unreadable') throw new Error(current.availability.problem);
  if (ledgerEquivalent(current.ledger, source)) return 'identical';
  const marker = hasTable(connection, 'principle_ledger_meta')
    ? connection.getDb().prepare("SELECT value FROM principle_ledger_meta WHERE key = 'json_migrated_at' LIMIT 1").get()
    : undefined;
  if (!ledgerEquivalent(current.ledger, { trainingStore: {}, tree: createEmptyTree() }) || marker !== undefined) {
    throw new Error('Ledger migration destination is nonempty and differs from source');
  }
  return 'empty';
}

/**
 * One-time idempotent offline import from a validated `HybridLedgerStore`
 * inside a `BEGIN IMMEDIATE` transaction.
 * Guarded by `principle_ledger_meta.key = 'json_migrated_at'`.
 */
export function importHybridLedgerIntoSqlite(
  connection: LedgerConnection,
  store: HybridLedgerStore,
  options?: { readonly now?: string },
): ImportHybridLedgerResult {
  ensurePrincipleLedgerSchema(connection);
  const db = connection.getDb();
  const nowIso = options?.now ?? new Date().toISOString();
  const upsertPrinciple = db.prepare(UPSERT_PRINCIPLE_SQL);
  const insertBinding = db.prepare(INSERT_BINDING_SQL);
  const upsertMeta = db.prepare(UPSERT_META_SQL);

  const tx = db.transaction((): ImportHybridLedgerResult => {
    if (assessSqliteLedgerDestination(connection, store) === 'identical') {
      return { status: 'already_migrated', principlesCount: Object.keys(store.tree.principles).length,
        metricsCount: Object.keys(store.tree.metrics).length, bindingsCount: Object.keys(store.tree.ruleCandidateBindings ?? {}).length,
        bindingRevisionsCount: Object.values(store.tree.ruleCandidateBindings ?? {}).reduce((sum, b) => sum + b.revisions.length, 0) };
    }

    let principlesCount = 0;
    let metricsCount = 0;
    const importedIds = new Set<string>();
    for (const [id, principle] of Object.entries(store.tree.principles)) {
      if (RESERVED_KEYS.has(id)) continue;
      const metrics = Object.hasOwn(store.tree.metrics, id) ? store.tree.metrics[id] : undefined;
      upsertPrinciple.run(serializePrincipleRow({ ...principle, id }, metrics));
      importedIds.add(id);
      principlesCount += 1;
      if (metrics !== undefined) metricsCount += 1;
    }

    for (const [pid, metric] of Object.entries(store.tree.metrics)) {
      if (RESERVED_KEYS.has(pid) || importedIds.has(pid)) continue;
      upsertMeta.run({
        key: `orphan_metrics:${pid}`,
        value: JSON.stringify(metric),
        updated_at: nowIso,
      });
      metricsCount += 1;
    }

    let bindingsCount = 0;
    let bindingRevisionsCount = 0;
    const bindings = store.tree.ruleCandidateBindings ?? {};
    for (const [candidateId, binding] of Object.entries(bindings)) {
      if (RESERVED_KEYS.has(candidateId)) continue;
      bindingsCount += 1;
      for (const rev of binding.revisions) {
        insertBinding.run(serializeRevisionRow(candidateId, rev));
        bindingRevisionsCount += 1;
      }
    }

    const { principles: _p, metrics: _m, ruleCandidateBindings: _b, lastUpdated: _u, ...historicalTree } = store.tree;
    upsertMeta.run({ key: 'historical_projection', value: JSON.stringify({ trainingStore: store.trainingStore, tree: historicalTree,
      bindingExtras: Object.fromEntries(Object.entries(store.tree.ruleCandidateBindings ?? {}).map(([id, { candidateId: _c, revisions: _r, ...rest }]) => [id, rest])) }), updated_at: nowIso });
    upsertMeta.run({
      key: 'last_updated',
      value: store.tree.lastUpdated || nowIso,
      updated_at: nowIso,
    });
    upsertMeta.run({
      key: 'json_migrated_at',
      value: nowIso,
      updated_at: nowIso,
    });

    const reread = readSqlitePrincipleLedgerState(connection);
    if (reread.availability.status === 'unreadable' || !ledgerEquivalent(reread.ledger, store)) {
      throw new Error('Ledger migration parity check failed; source must remain untouched');
    }
    return {
      status: 'imported',
      principlesCount,
      metricsCount,
      bindingsCount,
      bindingRevisionsCount,
    };
  });

  return tx.immediate();
}
