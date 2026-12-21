import type { SqliteConnection } from '../store/sqlite-connection.js';
import type { ShadowOwnerBinding } from './activation-types.js';

type Db = ReturnType<SqliteConnection['getDb']>;

export interface OwnerActivationDecisionRowInput {
  decisionId: string;
  idempotencyKey: string;
  activationId: string;
  artifactId: string;
  artifactDigest: string;
  /** JSON-serialized PolicyEnforcement chosen on approval; null when absent. */
  enforcementJson: string | null;
  ownerId: string;
  authenticationMethod: string;
  credentialId: string;
  operatorKind: string | null;
  operatorId: string | null;
  reasonCode: string;
  note: string | null;
  evidenceSnapshotId: string | null;
  decidedAt: string;
}

/**
 * The Enforcement an activation's next Owner decision inherits: the latest
 * non-null `enforcement_json` of a configured_owner promote_live /
 * continue_observing / recover_to_shadow row. This is the only definition of
 * that query; recordOwnerDecision and recoverToShadow both read through it,
 * inside their own write transaction.
 */
export function selectInheritableEnforcementJson(db: Db, activationId: string): string | null {
  const row: unknown = db.prepare(`
    SELECT enforcement_json FROM activation_decisions
    WHERE subject_kind = 'activation' AND activation_id = ?
      AND principal_kind = 'configured_owner'
      AND decision IN ('promote_live', 'continue_observing', 'recover_to_shadow')
      AND enforcement_json IS NOT NULL
    ORDER BY decided_at DESC, rowid DESC LIMIT 1
  `).get(activationId);
  if (row === undefined) return null;
  if (typeof row !== 'object' || row === null) throw new Error('Malformed activation decision row: enforcement_json');
  const value: unknown = Reflect.get(row, 'enforcement_json');
  if (typeof value !== 'string') throw new Error('Malformed activation decision row: enforcement_json');
  return value;
}

/**
 * THE single write logic for an authenticated configured_owner
 * `continue_observing` activation decision row. Both the post-activation
 * Owner decision path (recordOwnerDecision) and the atomic initial
 * shadow-approval commit write through this function — there is no second
 * writer. Callers own their transaction; this function only inserts.
 */
export function insertOwnerActivationDecisionRow(db: Db, input: OwnerActivationDecisionRowInput): void {
  db.prepare(`INSERT INTO activation_decisions
    (decision_id, idempotency_key, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json, decision,
     principal_kind, owner_id, authentication_method, credential_id, operator_kind, operator_id,
     reason_code, note, evidence_snapshot_id, decided_at)
    VALUES (?, ?, 'activation', ?, ?, ?, ?, 'continue_observing', 'configured_owner', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      input.decisionId, input.idempotencyKey, input.activationId, input.artifactId,
      input.artifactDigest, input.enforcementJson, input.ownerId, input.authenticationMethod,
      input.credentialId, input.operatorKind, input.operatorId,
      input.reasonCode, input.note, input.evidenceSnapshotId, input.decidedAt,
    );
}

/**
 * Writes the dispatcher-built shadow digest-binding decision for one
 * activation through the single row writer above. Idempotent on the binding's
 * idempotency key (a replayed commit never duplicates the decision). Callers
 * own their transaction.
 */
export function insertShadowOwnerBindingRow(db: Db, target: { activationId: string; artifactId: string }, binding: ShadowOwnerBinding): void {
  const { activationId, artifactId } = target;
  const present = db.prepare('SELECT 1 FROM activation_decisions WHERE idempotency_key = ?').get(binding.decisionIdempotencyKey);
  if (present !== undefined) return;
  insertOwnerActivationDecisionRow(db, {
    decisionId: binding.decisionId,
    idempotencyKey: binding.decisionIdempotencyKey,
    activationId,
    artifactId,
    artifactDigest: binding.artifactDigest,
    enforcementJson: binding.enforcement === undefined ? null : JSON.stringify(binding.enforcement),
    ownerId: binding.ownerId,
    authenticationMethod: binding.authenticationMethod,
    credentialId: binding.credentialId,
    operatorKind: null,
    operatorId: null,
    reasonCode: binding.reasonCode,
    note: binding.note,
    evidenceSnapshotId: null,
    decidedAt: binding.decidedAt,
  });
}
