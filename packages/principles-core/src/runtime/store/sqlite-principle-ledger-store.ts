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
import type { SqliteConnection } from './sqlite-connection.js';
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
  | { status: 'unreadable'; problem: string };

export interface ImportHybridLedgerResult {
  readonly status: 'imported' | 'already_migrated';
  readonly principlesCount: number;
  readonly metricsCount: number;
  readonly bindingsCount: number;
  readonly bindingRevisionsCount: number;
}

const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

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
  'metrics',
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
INSERT OR REPLACE INTO principles (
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
)
`;

const INSERT_BINDING_SQL = `
INSERT OR IGNORE INTO rule_candidate_bindings (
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
  return isPlainRecord(parsed) ? parsed : {};
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === 'string');
}

function isReuseEvidenceEntry(value: unknown): value is ReuseEvidenceEntry {
  return isPlainRecord(value) && typeof value.candidateId === 'string';
}

function parseReuseEvidenceArray(raw: unknown): ReuseEvidenceEntry[] | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) return undefined;
  return parsed.filter(isReuseEvidenceEntry);
}

function parsePrincipleValueMetrics(raw: unknown): PrincipleValueMetrics | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const parsed = JSON.parse(raw) as unknown;
  if (!isPlainRecord(parsed) || typeof parsed.principleId !== 'string') return undefined;
  const metrics: PrincipleValueMetrics = { principleId: parsed.principleId };
  if (typeof parsed.painPreventedCount === 'number') metrics.painPreventedCount = parsed.painPreventedCount;
  if (typeof parsed.lastPainPreventedAt === 'string') metrics.lastPainPreventedAt = parsed.lastPainPreventedAt;
  if (typeof parsed.avgPainSeverityPrevented === 'number') metrics.avgPainSeverityPrevented = parsed.avgPainSeverityPrevented;
  if (typeof parsed.totalOpportunities === 'number') metrics.totalOpportunities = parsed.totalOpportunities;
  if (typeof parsed.adheredCount === 'number') metrics.adheredCount = parsed.adheredCount;
  if (typeof parsed.violatedCount === 'number') metrics.violatedCount = parsed.violatedCount;
  if (typeof parsed.implementationCost === 'number') metrics.implementationCost = parsed.implementationCost;
  if (typeof parsed.benefitScore === 'number') metrics.benefitScore = parsed.benefitScore;
  if (typeof parsed.calculatedAt === 'string') metrics.calculatedAt = parsed.calculatedAt;
  return metrics;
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

function hasTable(connection: SqliteConnection, tableName: string): boolean {
  const row = connection
    .getDb()
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return row !== undefined;
}

export function ensurePrincipleLedgerSchema(connection: SqliteConnection): void {
  connection.getDb().exec(PRINCIPLE_LEDGER_DDL);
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
    reuse_evidence_json: Array.isArray(principle.reuseEvidence) ? JSON.stringify(principle.reuseEvidence) : null,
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
    extra_json: JSON.stringify(extra),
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
export function readSqlitePrincipleLedgerState(connection: SqliteConnection): {
  ledger: HybridLedgerStore;
  availability: SqliteLedgerAvailability;
} {
  try {
    if (!hasTable(connection, 'principles')) {
      return { ledger: { trainingStore: {}, tree: createEmptyTree() }, availability: { status: 'empty' } };
    }
    const db = connection.getDb();
    const principleRows: unknown[] = db.prepare('SELECT * FROM principles ORDER BY id ASC').all();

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
    if (hasTable(connection, 'principle_ledger_meta')) {
      const metaRow: unknown = db
        .prepare("SELECT value FROM principle_ledger_meta WHERE key = 'last_updated' LIMIT 1")
        .get();
      if (isPlainRecord(metaRow) && typeof metaRow.value === 'string') {
        lastUpdated = metaRow.value;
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

    const tree: LedgerTreeStore = {
      principles,
      rules: {},
      implementations: {},
      metrics,
      lastUpdated,
      ...(Object.keys(ruleCandidateBindings).length > 0 ? { ruleCandidateBindings } : {}),
    };
    return { ledger: { trainingStore: {}, tree }, availability: { status: 'ok' } };
  } catch (err: unknown) {
    return {
      ledger: { trainingStore: {}, tree: createEmptyTree() },
      availability: { status: 'unreadable', problem: err instanceof Error ? err.message : String(err) },
    };
  }
}

/**
 * Rewrite `principles` + `last_updated` inside a `BEGIN IMMEDIATE` transaction.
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

  const tx = db.transaction(() => {
    upsertPrinciple.run(serializePrincipleRow(principle, undefined));
    upsertMeta.run({ key: 'last_updated', value: new Date().toISOString(), updated_at: new Date().toISOString() });
  });
  tx.immediate();
  return principle;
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
    if (current.some((existing) => existing.candidateId === entry.candidateId)) {
      return { principleId, reuseEvidence: current, appended: false };
    }
    const next = [...current, entry];
    updateCol.run(JSON.stringify(next), principleId);
    return { principleId, reuseEvidence: next, appended: true };
  });

  return tx.immediate();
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
  const db = connection.getDb();
  const tx = db.transaction(() => {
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

/**
 * One-time idempotent offline import from a validated `HybridLedgerStore`
 * inside a `BEGIN IMMEDIATE` transaction.
 * Guarded by `principle_ledger_meta.key = 'json_migrated_at'`.
 */
export function importHybridLedgerIntoSqlite(
  connection: SqliteConnection,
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
    const marker = db
      .prepare("SELECT value FROM principle_ledger_meta WHERE key = 'json_migrated_at' LIMIT 1")
      .get() as { value?: unknown } | undefined;
    if (typeof marker?.value === 'string') {
      return {
        status: 'already_migrated',
        principlesCount: 0,
        metricsCount: 0,
        bindingsCount: 0,
        bindingRevisionsCount: 0,
      };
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
