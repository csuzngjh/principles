/** Durable source facts only. No rule, model, Owner decision, or execution permission is created here. */
import { createHash } from 'node:crypto';
import { resolvePdPath } from '../storage-paths.js';
import { PrincipleTreeLedgerAdapter } from '../../adapter/principle-tree-ledger-adapter.js';
import { readLedgerState } from '../../../principle-tree-ledger.js';
import { assertStatusTransitionLegal } from '../task/task-status-transitions.js';
import { computeTrustedPrincipleDigest, readRouterContextReceipt } from '../../internalization/router-context-evidence.js';
import { denyAllSourceMaterialAuthorization, findUnauthorizedSourceRef, type SourceMaterialAuthorizationPort } from '../../source-material-authorization.js';
import type { SqliteConnection } from '../sqlite-connection.js';
import { SqliteReconciliationCursorStore } from '../reconciliation-cursor-store.js';
import { parsePITaskMetadata } from '../../internalization/pitask-metadata.js';
import { currentEvaluation, parseAdmissionDocument } from './admission-document.js';

const DDL = `
  CREATE TABLE IF NOT EXISTS source_rule_association_facts (
    candidate_id TEXT PRIMARY KEY REFERENCES principle_candidates(candidate_id) ON DELETE CASCADE,
    fact_json TEXT NOT NULL
  )`;

export function ensureSourceRuleAssociationFactsSchema(connection: SqliteConnection): void {
  connection.getDb().exec(DDL);
}

type NativeRow = {
  candidate_id: string; artifact_id: string; task_id: string; source_run_id: string;
  recommendation_kind: string; source_recommendation_json: string; description: string; trigger_pattern: string | null; action: string | null;
};
type SourceRow = { task_id: string; run_id: string; content_json: string; output_payload: string };
function isNativeRow(value: unknown): value is NativeRow {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return ['candidate_id', 'artifact_id', 'task_id', 'source_run_id', 'recommendation_kind', 'source_recommendation_json', 'description']
    .every(key => Object.hasOwn(value, key) && typeof Reflect.get(value, key) === 'string')
    && ['trigger_pattern', 'action'].every(key => {
      const field: unknown = Reflect.get(value, key);
      return Object.hasOwn(value, key) && (field === null || typeof field === 'string');
    });
}

function isSourceRow(value: unknown): value is SourceRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && ['task_id', 'run_id', 'content_json', 'output_payload']
      .every(key => Object.hasOwn(value, key) && typeof Reflect.get(value, key) === 'string');
}

export interface SourceRuleAssociationFact {
  readonly schema: 'source-rule-association-fact-v1';
  readonly candidateId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly artifactId: string;
  readonly targetCandidateId?: string;
  readonly principleId: string;
  readonly principleVersion: number;
  readonly principleDigest: string;
  readonly sourceDigest: string;
}
type AssociationResult =
  | { readonly status: 'recorded' | 'already_recorded'; readonly fact: SourceRuleAssociationFact; readonly authorizesGeneration: false }
  | { readonly status: 'waiting'; readonly reason: string; readonly authorizesGeneration: false };

function waiting(reason: string): AssociationResult {
  return { status: 'waiting', reason, authorizesGeneration: false };
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

type SourceRuleAssociationInput = {
  readonly connection: SqliteConnection;
  readonly candidateId: string;
  readonly sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
};
type LedgerSnapshot = ReturnType<typeof readLedgerState>;

/** Snapshot and fact publication share the same SQLite transaction. */
function withLockedSourceRuleLedger<T>(connection: SqliteConnection, use: (snapshot: LedgerSnapshot) => T): T {
  return connection.getDb().transaction(() => use(readLedgerState(resolvePdPath(connection.workspaceDir, 'STATE_DIR'), connection))).immediate();
}

function recordSourceRuleAssociationInSnapshot(input: SourceRuleAssociationInput, ledgerState: LedgerSnapshot, readOnly = false): AssociationResult {
  const { connection, candidateId } = input;
  const db = connection.getDb();
  const ledger = new PrincipleTreeLedgerAdapter({ stateDir: resolvePdPath(connection.workspaceDir,'STATE_DIR') });
  const rule: unknown = db.prepare("SELECT * FROM principle_candidates WHERE candidate_id = ? AND recommendation_kind = 'rule'").get(candidateId);
  if (rule === undefined) return waiting('source_rule_missing');
  if (!isNativeRow(rule)) return waiting('source_round_unreadable');
  const source: unknown = db.prepare(`
    SELECT a.task_id, a.run_id, a.content_json, r.output_payload
    FROM artifacts a JOIN runs r ON r.run_id = a.run_id AND r.task_id = a.task_id
    WHERE a.artifact_id = ? AND a.task_id = ? AND a.run_id = ?
      AND a.artifact_kind = 'diagnostician_output' AND r.execution_status = 'succeeded'
  `).get(rule.artifact_id, rule.task_id, rule.source_run_id);
  if (source === undefined || (source !== null && typeof source === 'object' && Reflect.get(source, 'output_payload') === null)) {
    return waiting('source_round_missing');
  }
  if (!isSourceRow(source)) return waiting('source_round_unreadable');
  if (!source.output_payload) return waiting('source_round_missing');
  const peers: unknown[] = db.prepare(`
    SELECT candidate_id, artifact_id, task_id, source_run_id, recommendation_kind,
      source_recommendation_json, description, trigger_pattern, action FROM principle_candidates
    WHERE artifact_id = ? ORDER BY candidate_id
  `).all(rule.artifact_id);
  if (!peers.every(isNativeRow)) return waiting('source_round_unreadable');
  if (peers.some(row => row.task_id !== source.task_id || row.source_run_id !== source.run_id)) return waiting('source_peers_conflicting');
  let envelope: unknown;
  let runOutput: unknown;
  try {
    envelope = JSON.parse(source.content_json);
    runOutput = JSON.parse(source.output_payload);
  } catch { return waiting('source_round_unreadable'); }
  const receiptRead = readRouterContextReceipt(envelope, { taskId: source.task_id, runId: source.run_id });
  if (receiptRead.status !== 'available') return waiting('source_router_receipt_unavailable');
  const { receipt } = receiptRead;
  const authorizer = input.sourceMaterialAuthorization ?? denyAllSourceMaterialAuthorization;
  const currentAuthorization = (): boolean => {
    try { return findUnauthorizedSourceRef(receipt.evidenceRefs, authorizer) === null; }
    catch { return false; }
  };
  if (!currentAuthorization()) return waiting('source_material_unauthorized');
  if (ledgerState.availability.status === 'unreadable') return waiting('source_principle_unreadable');
  const association = ledger.resolveRuleCandidateShadowAssociation({
    candidateId, artifactId: rule.artifact_id, taskId: source.task_id, runId: source.run_id, envelope, runOutput,
    ledgerSnapshot: ledgerState,
    candidates: peers.map(row => ({
      candidateId: row.candidate_id, artifactId: row.artifact_id, recommendationKind: row.recommendation_kind,
      sourceRecommendationJson: row.source_recommendation_json,
    })),
  });
  if (association.status !== 'proposed') return waiting(association.reason);
  if (Object.hasOwn(ledgerState.ledger.tree.ruleCandidateBindings ?? {}, candidateId)) {
    return waiting('existing_owner_binding_history');
  }
  const entry = Object.hasOwn(ledgerState.ledger.tree.principles, association.principleId)
    ? ledgerState.ledger.tree.principles[association.principleId] : undefined;
  if (!entry || !['candidate', 'probation', 'active'].includes(entry.status)) return waiting('source_principle_unavailable');
  const principleDigest = digest([entry.id, entry.version, entry.text, entry.triggerPattern, entry.action]);
  if (association.targetCandidateId !== undefined) {
    const target = peers.find(row => row.candidate_id === association.targetCandidateId);
    // An old diagnosis cannot authorize a later rewrite just because its ID matches.
    // Reuse/revision paths with no historical version are explicitly not guessed.
    const original: unknown = target ? JSON.parse(target.source_recommendation_json) : null;
    // The resolver has already checked this same row against the router/run.
    const originalDescription = original !== null && typeof original === 'object'
      ? Reflect.get(original, 'description') : undefined;
    if (!target || target.recommendation_kind !== 'principle' || entry.version !== 1
      || originalDescription !== entry.text || (target.trigger_pattern ?? '') !== entry.triggerPattern
      || (target.action ?? '') !== entry.action || !entry.derivedFromPainIds.includes(target.candidate_id)) {
      return waiting('source_principle_revision_unproved');
    }
  } else if (receipt.canonicalPrinciples.status !== 'available'
    || receipt.canonicalPrinciples.principles.filter(pin => pin.principleId === entry.id && pin.version === entry.version
      && pin.contentDigest === computeTrustedPrincipleDigest({
        principleId: entry.id, version: entry.version, status: pin.status, text: entry.text,
      })).length !== 1) {
    return waiting('source_principle_revision_unproved');
  }
  if (!currentAuthorization()) return waiting('source_material_unauthorized');
  const fact: SourceRuleAssociationFact = {
    schema: 'source-rule-association-fact-v1', candidateId, taskId: source.task_id, runId: source.run_id, artifactId: rule.artifact_id,
    ...(association.targetCandidateId === undefined ? {} : { targetCandidateId: association.targetCandidateId }),
    principleId: entry.id, principleVersion: entry.version, principleDigest,
    sourceDigest: digest([source, peers]),
  };
  const factJson = JSON.stringify(fact);
  // Existing workspaces acquire this table only on the first proved write.
  if (readOnly) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_rule_association_facts'").get()) {
      return waiting('source_fact_not_yet_recorded');
    }
  } else ensureSourceRuleAssociationFactsSchema(connection);
  const existing = db.prepare('SELECT fact_json FROM source_rule_association_facts WHERE candidate_id = ?').get(candidateId) as { fact_json: string } | undefined;
  if (existing !== undefined) return existing.fact_json === factJson
    ? { status: 'already_recorded', fact, authorizesGeneration: false } : waiting('source_fact_no_longer_matches');
  if (readOnly) return waiting('source_fact_not_yet_recorded');
  db.prepare('INSERT INTO source_rule_association_facts (candidate_id, fact_json) VALUES (?, ?)').run(candidateId, factJson);
  return { status: 'recorded', fact, authorizesGeneration: false };
}

/** Both fresh and historical paths store the same exact snapshot, never authority. */
export function recordSourceRuleAssociationFact(input: SourceRuleAssociationInput): AssociationResult {
  const db = input.connection.getDb();
  return withLockedSourceRuleLedger(input.connection, ledgerSnapshot =>
    db.transaction(() => recordSourceRuleAssociationInSnapshot(input, ledgerSnapshot)).immediate());
}

/** Source fact and permitted metadata-only consumer share the same ledger/SQLite decision. */
export function withCurrentSourceRuleAssociation<T>(
  input: SourceRuleAssociationInput,
  use: (outcome: AssociationResult) => T,
): T {
  const db = input.connection.getDb();
  return withLockedSourceRuleLedger(input.connection, ledgerSnapshot =>
    db.transaction(() => use(recordSourceRuleAssociationInSnapshot(input, ledgerSnapshot))).immediate());
}

/** Read an existing verified fact without repairing or writing any record. */
export function withRecordedSourceRuleAssociation<T>(
  input: SourceRuleAssociationInput,
  use: (outcome: AssociationResult) => T,
): T {
  const db = input.connection.getDb();
  return db.transaction(() => use(recordSourceRuleAssociationInSnapshot(input, readLedgerState(resolvePdPath(input.connection.workspaceDir, 'STATE_DIR'), input.connection), true))).deferred();
}

const COMMITTED_SOURCE_ASSOCIATION_SCOPE = 'committed-source-rule-association';
const COMMITTED_SOURCE_ASSOCIATION_BATCH = 8;

function isCandidateRecoveryRow(value: unknown): value is { candidate_id: string; admission_json?: unknown } {
  return value !== null && typeof value === 'object'
    && Object.hasOwn(value, 'candidate_id') && typeof Reflect.get(value, 'candidate_id') === 'string';
}

/**
 * Repair the hand-off from a committed diagnosis to the source-fact write.
 * A missing or later-created Scribe is not evidence that this hand-off ran.
 * This sweep neither creates tasks nor consumes forward-observation authority.
 */
export function recoverCommittedSourceRuleAssociationFacts(
  input: Required<Pick<SourceRuleAssociationInput, 'connection' | 'sourceMaterialAuthorization'>>,
): number {
  const { connection } = input;
  const db = connection.getDb();
  if (!db.prepare(`
    SELECT 1 FROM principle_candidates
    WHERE typeof(candidate_id) = 'text' AND candidate_id <> '' AND recommendation_kind = 'rule'
      AND status IN ('pending', 'consumed') AND admission_json IS NOT NULL
    LIMIT 1
  `).get()) return 0;
  return withLockedSourceRuleLedger(connection, ledgerSnapshot => db.transaction(() => {
    const cursors = new SqliteReconciliationCursorStore(connection);
    const cursor = cursors.get(COMMITTED_SOURCE_ASSOCIATION_SCOPE);
    const hasFacts = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'source_rule_association_facts'").get() !== undefined;
    // Prepare complete fixed statements. SQL cannot name an as-yet absent fact table.
    const page = hasFacts
      ? db.prepare(`
        SELECT c.candidate_id, c.admission_json FROM principle_candidates c
        WHERE typeof(c.candidate_id) = 'text' AND c.candidate_id <> '' AND c.recommendation_kind = 'rule'
          AND c.status IN ('pending', 'consumed') AND c.admission_json IS NOT NULL AND c.candidate_id > ?
          AND NOT EXISTS (SELECT 1 FROM source_rule_association_facts f WHERE f.candidate_id = c.candidate_id)
        ORDER BY c.candidate_id LIMIT ?
      `)
      : db.prepare(`
        SELECT c.candidate_id, c.admission_json FROM principle_candidates c
        WHERE typeof(c.candidate_id) = 'text' AND c.candidate_id <> '' AND c.recommendation_kind = 'rule'
          AND c.status IN ('pending', 'consumed') AND c.admission_json IS NOT NULL AND c.candidate_id > ?
        ORDER BY c.candidate_id LIMIT ?
      `);
    const rows: unknown[] = page.all(cursor?.lastTaskId ?? '', COMMITTED_SOURCE_ASSOCIATION_BATCH);
    // Continuation depends only on the stable key, not whether that row's
    // payload is known; the normal parser below refuses unreadable material.
    const last = rows.at(-1);
    if (last === undefined) {
      if (cursor !== null) cursors.clear(COMMITTED_SOURCE_ASSOCIATION_SCOPE);
      return 0;
    }
    if (!isCandidateRecoveryRow(last)) throw new Error('committed_source_association_cursor_row_unreadable');
    let recovered = 0;
    for (const row of rows) {
      if (!isCandidateRecoveryRow(row)) continue;
      const admission = parseAdmissionDocument(row.admission_json);
      if (!admission.ok || currentEvaluation(admission.document)?.decision !== 'admitted') continue;
      const result = recordSourceRuleAssociationInSnapshot({ ...input, candidateId: row.candidate_id }, ledgerSnapshot);
      if (result.status === 'recorded') recovered++;
    }
    // The immutable candidate key uses its existing primary index. Completing
    // a pass revisits missing targets or evidence arriving behind the cursor.
    cursors.set(COMMITTED_SOURCE_ASSOCIATION_SCOPE, { lastUpdatedAt: '', lastTaskId: last.candidate_id });
    return recovered;
  }).immediate());
}

type ParkedTask = { task_id: string; diagnostic_json: string; updated_at: string };
const HISTORICAL_SOURCE_ASSOCIATION_SCOPE = 'historical-source-rule-association';

function readUntrustedObject(json: string): Record<string, unknown> | null {
  let value: unknown;
  try { value = JSON.parse(json); } catch { return null; }
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readParkedScribeCandidate(connection: SqliteConnection, task: ParkedTask): string | null {
  const db = connection.getDb();
  const metadata = parsePITaskMetadata(task.diagnostic_json);
  if (!metadata || metadata.channel !== 'code_tool_hook' || !metadata.correlationId || metadata.dependencyTaskIds.length !== 1) return null;
  const philosophers = db.prepare(`
    SELECT pi.content_json FROM tasks t JOIN pi_artifacts pi ON pi.source_task_id = t.task_id
    WHERE t.task_id = ? AND t.task_kind = 'philosopher' AND t.status = 'succeeded' LIMIT 2
  `).all(metadata.dependencyTaskIds[0]) as { content_json: string }[];
  if (philosophers.length !== 1 || !philosophers[0]) return null;
  const dreamerId = readUntrustedObject(philosophers[0].content_json)?.sourceDreamerArtifactId;
  if (typeof dreamerId !== 'string' || !dreamerId.trim()) return null;
  const dreamer = db.prepare(`
    SELECT t.diagnostic_json FROM tasks t JOIN pi_artifacts pi ON pi.source_task_id = t.task_id
    WHERE pi.artifact_id = ? AND t.task_kind = 'dreamer' AND t.status = 'succeeded'
  `).get(dreamerId) as { diagnostic_json: string } | undefined;
  if (!dreamer) return null;
  const seed = readUntrustedObject(dreamer.diagnostic_json);
  if (!seed) return null;
  const { candidateId, sourceArtifactId, sourceTaskId, sourceRunId } = seed;
  if (typeof candidateId !== 'string' || candidateId !== metadata.correlationId || typeof sourceArtifactId !== 'string'
    || typeof sourceTaskId !== 'string' || typeof sourceRunId !== 'string') return null;
  const original = db.prepare(`
    SELECT 1 FROM principle_candidates WHERE candidate_id = ? AND artifact_id = ? AND task_id = ? AND source_run_id = ?
  `).get(candidateId, sourceArtifactId, sourceTaskId, sourceRunId);
  return original === undefined ? null : candidateId;
}

/**
 * Bounded, restart-durable repair of historical Scribe parks that explicitly
 * lacked a binding. No task transitions, old Owner decisions, or provider calls.
 */
export function recoverParkedSourceRuleAssociationFacts(input: {
  readonly connection: SqliteConnection;
  readonly sourceMaterialAuthorization: SourceMaterialAuthorizationPort;
  /** Consumer has verified the existing Code Rule capability is enabled. */
  readonly requeueVerifiedScribes?: boolean;
  readonly qualifySourceRule?: (fact:SourceRuleAssociationFact)=>boolean;
}): number {
  const { connection } = input;
  const db = connection.getDb();
  // Most workspaces have no parked Scribe; don't take a write lock on every cycle.
  if (!db.prepare("SELECT 1 FROM tasks WHERE task_kind = 'scribe' AND status = 'needs_human_review' LIMIT 1").get()) return 0;
  return withLockedSourceRuleLedger(connection, ledgerSnapshot => db.transaction(() => {
    const cursorStore = new SqliteReconciliationCursorStore(connection);
    const cursor = cursorStore.get(HISTORICAL_SOURCE_ASSOCIATION_SCOPE);
    const rows = db.prepare(`
      SELECT task_id, diagnostic_json, updated_at FROM tasks
      WHERE task_kind = 'scribe' AND status = 'needs_human_review'
        AND lease_owner IS NULL AND lease_expires_at IS NULL
        AND CASE WHEN json_valid(diagnostic_json) THEN
          ( (json_extract(diagnostic_json, '$.identityPreflight.reason') = 'awaiting_owner_binding'
            AND json_extract(diagnostic_json, '$.identityPreflight.detail') = 'missing')
            OR json_extract(diagnostic_json, '$.identityPreflight.reason') = 'source_rule_waiting_for_evidence' )
          AND json_extract(diagnostic_json, '$.identityPreflight.stage') = 'preflight_before_generation'
          AND json_extract(diagnostic_json, '$.identityPreflight.modelRequests') = 0
          AND json_extract(diagnostic_json, '$.identityPreflight.generated') = 0
        ELSE 0 END
        AND (updated_at > ? OR (updated_at = ? AND task_id > ?))
      ORDER BY updated_at, task_id LIMIT 8
    `).all(cursor?.lastUpdatedAt ?? '', cursor?.lastUpdatedAt ?? '', cursor?.lastTaskId ?? '') as ParkedTask[];
    let recovered = 0;
    for (const task of rows) {
      const candidateId = readParkedScribeCandidate(connection, task);
      if (!candidateId) continue;
      const result = recordSourceRuleAssociationInSnapshot({ ...input, candidateId }, ledgerSnapshot);
      if (result.status === 'recorded') recovered++;
      if (input.requeueVerifiedScribes && result.status !== 'waiting' && (input.qualifySourceRule?.(result.fact)??true)) {
        // This exception is exclusively for machine-sourced, never-model-called
        // exact Scribe parks. Preserve the attempt budget, run history and reasons.
        // No ordinary eligible task can overtake an in-flight or completed claim.
        const privateTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'source_rule_private_drafts'").get();
        const dispatched = privateTable && db.prepare('SELECT 1 FROM source_rule_private_drafts WHERE task_id = ?').get(task.task_id);
        if (!dispatched) {
          assertStatusTransitionLegal('needs_human_review', 'pending', {
            authority: 'machine_evidence_reopen',
            context: `recoverParkedSourceRuleAssociationFacts(${task.task_id})`,
          });
          db.prepare(`
            UPDATE tasks SET status = 'pending', updated_at = ? WHERE task_id = ?
            AND task_kind = 'scribe' AND status = 'needs_human_review'
            AND lease_owner IS NULL AND lease_expires_at IS NULL AND diagnostic_json = ?
          `).run(new Date().toISOString(), task.task_id, task.diagnostic_json);
        }
      }
    }
    const last = rows.at(-1);
    if (last) {
      cursorStore.set(HISTORICAL_SOURCE_ASSOCIATION_SCOPE, { lastUpdatedAt: last.updated_at, lastTaskId: last.task_id });
    } else if (cursor) {
      // Revisit unresolved materials after each complete pass; never starve
      // a later record just because the first batch cannot currently be proved.
      cursorStore.clear(HISTORICAL_SOURCE_ASSOCIATION_SCOPE);
    }
    return recovered;
  }).immediate());
}

/** Read-only UI enrollment marker: existence is never a verdict or an artifact permission. */
export function machineSourceRuleAssociationManaged(connection: SqliteConnection, candidateId: string): boolean {
  const db = connection.getDb();
  return db.prepare(`
    SELECT 1 FROM tasks WHERE task_kind='scribe' AND status IN ('needs_human_review','pending','leased')
    AND CASE WHEN json_valid(diagnostic_json) THEN json_extract(diagnostic_json, '$.pi_metadata.correlationId') = ?
      AND json_extract(diagnostic_json, '$.identityPreflight.reason') IN
        ('source_rule_waiting_for_evidence','source_rule_dispatch_unconfirmed','source_rule_awaiting_independent_quality')
      ELSE 0 END LIMIT 1
  `).get(candidateId) !== undefined;
}
