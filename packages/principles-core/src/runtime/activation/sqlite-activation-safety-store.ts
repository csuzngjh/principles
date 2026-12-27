import type { SqliteConnection } from '../store/sqlite-connection.js';
import { validatePolicyEnforcement } from '../internalization/rule-policy/rule-policy.js';
import { validateRulePolicyArtifactContent } from '../internalization/rule-policy/policy-artifact.js';
import { isPiArtifactRow, mapPiArtifactRow } from '../store/artifact/sqlite-pi-artifact-store.js';
import { hasMachineSourceIdentityReceipt, hasRecordedMachineSourceRuleReceipt, type MachineSourceRuleDecisionAuthority } from './ledger-identity.js';
import { computeArtifactDigest, verifyPiArtifactRowDigest } from './promotion-evidence-snapshot.js';
import type { ActivationControlState, ActivationDecisionKind, ActivationDecisionRecord, GlobalRuleCodePause } from './activation-control-types.js';
import type { PromotionCommitInput, PromotionReceipt, PromotionReceiptQuery } from './rulecode-owner-decision-service.js';
import { createHash } from 'node:crypto';
import { insertOwnerActivationDecisionRow, selectInheritableEnforcementJson } from './owner-activation-decision-row.js';
import { assertActivationDecisionAuthorized } from './activation-transitions.js';
import { assertEnforcementExecutable, PolicyEnforcementRefusedError, readArtifactEnforcementConstraint } from './policy-enforcement-binding.js';
import { checkPolicyEnforcementCompatibility, type PolicyEnforcementHost, type PolicyEnforcement } from '../internalization/rule-policy/rule-policy.js';

type Authentication = ActivationDecisionRecord['authentication'];
type CredentialAuthentication = Extract<Authentication, { credentialId: string }>;

/**
 * Methods that carry a credential/identity reference. `console_token` is
 * historical; `local_owner_session` is the credential-less local Console.
 */
function hasCredential(authentication: Authentication): authentication is CredentialAuthentication {
  return authentication.method === 'console_token'
    || authentication.method === 'cli_owner_credential'
    || authentication.method === 'local_owner_session';
}

/** Owner-initiated Console actions (not the CLI channel). */
function isConsoleOwnerAuthentication(authentication: Authentication): authentication is CredentialAuthentication {
  return authentication.method === 'console_token' || authentication.method === 'local_owner_session';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requiredString(row: Record<string, unknown>, key: string): string {
  const value = Object.hasOwn(row, key) ? row[key] : undefined;
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Malformed activation safety row: ${key}`);
  return value;
}

function optionalString(row: Record<string, unknown>, key: string): string | null {
  const value = Object.hasOwn(row, key) ? row[key] : undefined;
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Malformed activation safety row: ${key}`);
  return value;
}

function mapControl(row: unknown): ActivationControlState | null {
  if (row === undefined) return null;
  if (!isRecord(row)) throw new Error('Malformed activation control row');
  const enforcement = requiredString(row, 'enforcement');
  const version = Object.hasOwn(row, 'version') ? row.version : undefined;
  if ((enforcement !== 'eligible' && enforcement !== 'safety_isolated') || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new Error('Malformed activation control row: enforcement or version');
  }
  return {
    activationId: requiredString(row, 'activation_id'),
    enforcement,
    isolationDecisionId: optionalString(row, 'isolation_decision_id'),
    version,
    updatedAt: requiredString(row, 'updated_at'),
  };
}

function mapGlobalPause(row: unknown): GlobalRuleCodePause | null {
  if (row === undefined) return null;
  if (!isRecord(row)) throw new Error('Malformed global RuleCode pause row');
  const status = requiredString(row, 'status');
  const version = Object.hasOwn(row, 'version') ? row.version : undefined;
  let affected: unknown;
  try { affected = JSON.parse(requiredString(row, 'affected_activation_ids')); } catch { throw new Error('Malformed global RuleCode pause row: affected_activation_ids'); }
  if ((status !== 'paused' && status !== 'released') || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1
    || !Array.isArray(affected) || !affected.every(value => typeof value === 'string' && value.length > 0)) {
    throw new Error('Malformed global RuleCode pause row: status, version, or affected ids');
  }
  return { pauseId: requiredString(row, 'pause_id'), status, incidentDecisionId: requiredString(row, 'incident_decision_id'),
    releaseDecisionId: optionalString(row, 'release_decision_id'), affectedActivationIds: affected,
    pausedAt: requiredString(row, 'paused_at'), releasedAt: optionalString(row, 'released_at'), version };
}

const DECISIONS: readonly ActivationDecisionKind[] = [
  'continue_observing', 'promote_live', 'reject_after_shadow', 'emergency_deactivate',
  'global_emergency_pause', 'global_emergency_pause_release', 'safety_isolate',
  'recover_to_shadow', 'supersede',
];

function isActivationDecisionKind(value: string): value is ActivationDecisionKind {
  return DECISIONS.some(candidate => candidate === value);
}


function parsePolicyLineage(contentJson: string, artifactId: string): { readonly ruleLineageId: string; readonly principleId: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(contentJson); } catch { throw new Error(`Rollback policy artifact content is not JSON: ${artifactId}`); }
  const validated = validateRulePolicyArtifactContent(parsed);
  if (!validated.ok) throw new Error(`Rollback policy artifact is invalid: ${artifactId}`);
  return { ruleLineageId: validated.content.ruleLineageId, principleId: validated.content.rulePolicy.principleId };
}

type ActivationDb = ReturnType<SqliteConnection['getDb']>;
type PolicyIdentity = { readonly ruleLineageId: string; readonly principleId: string; readonly sourceArtifactId: string | null };
type ChallengerSourceStatus = 'current' | 'retired' | 'unavailable';

function readPolicyIdentity(contentJson: string): PolicyIdentity | null {
  let parsed: unknown;
  try { parsed = JSON.parse(contentJson); } catch { return null; }
  const policy = validateRulePolicyArtifactContent(parsed);
  if (!policy.ok) return null;
  const contract = policy.content.inputContract;
  const source = isRecord(contract) ? contract.refinementOfArtifactId : null;
  return {
    ruleLineageId: policy.content.ruleLineageId,
    principleId: policy.content.rulePolicy.principleId,
    sourceArtifactId: typeof source === 'string' && source.length > 0 ? source : null,
  };
}

function samePolicyLineage(left: PolicyIdentity, right: PolicyIdentity | null): boolean {
  return right !== null && left.ruleLineageId === right.ruleLineageId && left.principleId === right.principleId;
}

function readChallengerSource(db: ActivationDb, identity: PolicyIdentity, startSequence?: number): ChallengerSourceStatus {
  if (identity.sourceArtifactId === null) return 'unavailable';
  const source: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(identity.sourceArtifactId);
  if (!isRecord(source) || !isPiArtifactRow(source) || !samePolicyLineage(identity, readPolicyIdentity(source.content_json))) return 'unavailable';
  // A previously ended baseline does not revive an old trial if the same
  // artifact is later re-enabled. Only an actual authenticated supersession
  // after that trial began is positive retirement evidence.
  const retired: unknown = startSequence === undefined ? undefined : db.prepare(`
    SELECT d.artifact_digest FROM activation_decisions d
    JOIN activations a ON a.activation_id = d.activation_id AND a.artifact_id = d.artifact_id
    WHERE a.artifact_id = ? AND a.channel = 'code_tool_hook' AND a.action = 'code_tool_hook_live_activate'
      AND a.deactivated_at = d.decided_at AND d.rowid > ?
      AND d.decision = 'supersede' AND d.reason_code = 'new_rulecode_version_promoted'
      AND d.principal_kind = 'configured_owner' AND d.authentication_method IN ('console_token', 'cli_owner_credential', 'local_owner_session')
      AND length(d.credential_id) > 0 AND length(d.owner_id) > 0 ORDER BY d.decided_at DESC LIMIT 1
  `).get(identity.sourceArtifactId, startSequence);
  if (isRecord(retired) && typeof retired.artifact_digest === 'string'
    && verifyPiArtifactRowDigest(source, source.content_json, retired.artifact_digest).outcome === 'verified') return 'retired';
  const current: unknown = db.prepare(`
    SELECT d.artifact_digest FROM activations a
    JOIN activation_control_states c ON c.activation_id = a.activation_id AND c.enforcement = 'eligible'
    JOIN activation_decisions d ON d.activation_id = a.activation_id AND d.artifact_id = a.artifact_id
    WHERE a.artifact_id = ? AND a.channel = 'code_tool_hook' AND a.action = 'code_tool_hook_live_activate'
      AND a.deactivated_at IS NULL AND d.decision = 'promote_live' AND d.principal_kind = 'configured_owner'
      AND d.authentication_method IN ('console_token', 'cli_owner_credential', 'local_owner_session')
      AND length(d.credential_id) > 0 AND length(d.owner_id) > 0
  `).all(identity.sourceArtifactId);
  if (!Array.isArray(current) || current.length !== 1 || !isRecord(current[0])) return 'unavailable';
  const [baseline] = current;
  return typeof baseline.artifact_digest === 'string'
    && verifyPiArtifactRowDigest(source, source.content_json, baseline.artifact_digest).outcome === 'verified' ? 'current' : 'unavailable';
}

function listActiveChallengerIdentities(db: ActivationDb, activationId: string | null = null): readonly {
  readonly activationId: string; readonly artifactId: string; readonly identity: PolicyIdentity;
  readonly startSequence: number | undefined; readonly trialDigest: string | null;
}[] {
  const rows: unknown = db.prepare(`
    SELECT p.*, a.activation_id AS challenger_activation_id, d.rowid AS trial_rowid, d.artifact_digest AS trial_digest
    FROM activations a JOIN pi_artifacts p ON p.artifact_id = a.artifact_id
    LEFT JOIN activation_decisions d ON d.activation_id = a.activation_id AND d.artifact_id = a.artifact_id
      AND d.decision = 'continue_observing' AND d.principal_kind = 'system_safety' AND d.authentication_method = 'system'
      AND d.reason_code = 'policy_challenger_trial_start'
    WHERE a.channel = 'code_tool_hook' AND a.action = 'code_tool_hook_challenger_activate' AND a.deactivated_at IS NULL
      AND (? IS NULL OR a.activation_id = ?)
  `).all(activationId, activationId);
  if (!Array.isArray(rows)) throw new Error('active_challenger_rows_invalid');
  return rows.flatMap((row: unknown) => {
    if (!isRecord(row) || !isPiArtifactRow(row) || typeof row.challenger_activation_id !== 'string'
      ) return [];
    const identity = readPolicyIdentity(row.content_json);
    if (identity === null) return [];
    const trialDigest = typeof row.trial_digest === 'string'
      && verifyPiArtifactRowDigest(row, row.content_json, row.trial_digest).outcome === 'verified' ? row.trial_digest : null;
    return [{ activationId: row.challenger_activation_id, artifactId: row.artifact_id, identity,
      startSequence: typeof row.trial_rowid === 'number' && Number.isSafeInteger(row.trial_rowid) ? row.trial_rowid : undefined, trialDigest }];
  });
}

function countRows(value: unknown, message: string): number {
  if (!isRecord(value) || typeof value.count !== 'number') throw new Error(message);
  return value.count;
}

/**
 * Least-privilege enforcement used when a recovery finds no Owner-approved
 * enforcement to inherit. A recovered activation is shadow-only, so observing
 * never blocks a tool call; leaving the binding null instead would keep the new
 * shadow permanently `policy_digest_unbound` and unevaluable.
 */
const DEFAULT_RECOVERY_ENFORCEMENT = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } as const;

function parseStoredEnforcement(text: string) {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('Malformed activation decision row: enforcement_json'); }
  const validated = validatePolicyEnforcement(value);
  if (!validated.ok) throw new Error('Malformed activation decision row: enforcement_json');
  return validated.enforcement;
}

function mapDecision(row: unknown): ActivationDecisionRecord {
  if (!isRecord(row)) throw new Error('Malformed activation decision row');
  const decision = requiredString(row, 'decision');
  if (!isActivationDecisionKind(decision)) throw new Error('Malformed activation decision row: decision');
  const principalKind = requiredString(row, 'principal_kind');
  const authenticationMethod = requiredString(row, 'authentication_method');
  const principal = principalKind === 'configured_owner'
    ? { kind: principalKind, ownerId: requiredString(row, 'owner_id') } as const
    : principalKind === 'system_safety'
      ? { kind: principalKind, policyVersion: requiredString(row, 'policy_version') } as const
      : principalKind === 'break_glass' && requiredString(row, 'break_glass_reason') === 'local_no_auth_emergency'
        ? { kind: principalKind, reason: 'local_no_auth_emergency' } as const
        : null;
  const authentication = authenticationMethod === 'console_token' || authenticationMethod === 'cli_owner_credential' || authenticationMethod === 'local_owner_session'
    ? { method: authenticationMethod, credentialId: requiredString(row, 'credential_id') } as const
    : authenticationMethod === 'system' || authenticationMethod === 'local_break_glass'
      ? { method: authenticationMethod } as const
      : null;
  if (!principal) throw new Error('Malformed activation decision row: principal');
  if (!authentication) throw new Error('Malformed activation decision row: authentication');
  const operatorKind = optionalString(row, 'operator_kind');
  const operatorId = optionalString(row, 'operator_id');
  if ((operatorKind === null) !== (operatorId === null) || (operatorKind !== null && operatorKind !== 'local_user')) throw new Error('Malformed activation decision row: operator');
  const enforcementJson = optionalString(row, 'enforcement_json');
  return {
    decisionId: requiredString(row, 'decision_id'),
    subject: {
      kind: 'activation',
      activationId: requiredString(row, 'activation_id'),
      artifactId: requiredString(row, 'artifact_id'),
      artifactDigest: requiredString(row, 'artifact_digest'),
    },
    decision,
    principal,
    authentication,
    operator: operatorId === null ? undefined : { kind: 'local_user', operatorId },
    reasonCode: requiredString(row, 'reason_code'),
    note: optionalString(row, 'note'),
    evidenceSnapshotId: optionalString(row, 'evidence_snapshot_id'),
    ...(enforcementJson !== null ? { enforcement: parseStoredEnforcement(enforcementJson) } : {}),
    decidedAt: requiredString(row, 'decided_at'),
  };
}

function retireChallengers(db: ActivationDb, source: { previousPolicy: PolicyIdentity; artifactId: string; exceptId: string }, decision: ActivationDecisionRecord): void {
  const { previousPolicy, artifactId, exceptId } = source;
  for (const trial of listActiveChallengerIdentities(db)) {
    if (trial.activationId === exceptId || trial.trialDigest === null
      || trial.identity.sourceArtifactId !== artifactId || !samePolicyLineage(previousPolicy, trial.identity)
      || readChallengerSource(db, trial.identity, trial.startSequence) !== 'retired') continue;
    // System-initiated lifecycle row, same attribution as the trial's
    // start: the Owner decided to promote a replacement, not to end
    // this trial. The link to the Owner decision stays in decision_id
    // and the note.
    db.prepare(`
      INSERT INTO activation_decisions (decision_id, subject_kind, activation_id, artifact_id, artifact_digest,
        decision, principal_kind, owner_id, policy_version, authentication_method, credential_id, reason_code, note, decided_at)
      VALUES (?, 'activation', ?, ?, ?, 'supersede', 'system_safety', NULL, 'rule-policy-challenger-trial-v1', 'system', NULL, 'challenger_source_superseded', ?, ?)
    `).run(`${decision.decisionId}:end-challenger:${trial.activationId}`, trial.activationId, trial.artifactId,
      trial.trialDigest,
      `Trial baseline retired by Owner decision ${decision.decisionId}.`, decision.decidedAt);
    db.prepare(`UPDATE activations SET deactivated_at = ? WHERE activation_id = ? AND deactivated_at IS NULL`)
      .run(decision.decidedAt, trial.activationId);
  }
}

export class SqliteActivationSafetyStore {
  constructor(private readonly connection: SqliteConnection,
    private readonly machineSourceDecisionAuthority?:MachineSourceRuleDecisionAuthority) {}

  async getControlState(activationId: string): Promise<ActivationControlState | null> {
    const row: unknown = this.connection.getDb().prepare(`
      SELECT activation_id, enforcement, isolation_decision_id, version, updated_at
      FROM activation_control_states WHERE activation_id = ?
    `).get(activationId);
    return mapControl(row);
  }

  async getActiveGlobalPause(): Promise<GlobalRuleCodePause | null> {
    const row: unknown = this.connection.getDb().prepare(`
      SELECT pause_id, status, incident_decision_id, release_decision_id, affected_activation_ids, paused_at, released_at, version
      FROM global_rulecode_pauses WHERE status = 'paused'
    `).get();
    return mapGlobalPause(row);
  }

  async pauseAllLive(decision: ActivationDecisionRecord, pauseId: string, idempotencyKey: string): Promise<GlobalRuleCodePause> {
    const authorized = decision.subject.kind === 'all_live_rulecode' && decision.decision === 'global_emergency_pause'
      && ((decision.principal.kind === 'break_glass' && decision.authentication.method === 'local_break_glass')
        || (decision.principal.kind === 'configured_owner' && isConsoleOwnerAuthentication(decision.authentication)));
    if (!authorized) throw new Error('pauseAllLive requires authorized global_emergency_pause decision');
    const db = this.connection.getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = mapGlobalPause(db.prepare(`SELECT pause_id, status, incident_decision_id, release_decision_id, affected_activation_ids, paused_at, released_at, version FROM global_rulecode_pauses WHERE status = 'paused'`).get());
      if (existing) { db.exec('COMMIT'); return existing; }
      const rows: unknown = db.prepare(`SELECT activation_id FROM activations WHERE channel = 'code_tool_hook' AND action = 'code_tool_hook_live_activate' AND deactivated_at IS NULL ORDER BY activation_id`).all();
      if (!Array.isArray(rows)) throw new Error('Malformed live activation result');
      const affected = rows.map(row => isRecord(row) ? requiredString(row, 'activation_id') : (() => { throw new Error('Malformed live activation row'); })());
      db.prepare(`INSERT INTO activation_decisions (decision_id, idempotency_key, subject_kind, decision, principal_kind, owner_id, policy_version, break_glass_reason, authentication_method, credential_id, operator_kind, operator_id, reason_code, note, decided_at) VALUES (?, ?, 'all_live_rulecode', 'global_emergency_pause', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(decision.decisionId, idempotencyKey, decision.principal.kind,
          decision.principal.kind === 'configured_owner' ? decision.principal.ownerId : null,
          decision.principal.kind === 'break_glass' ? decision.principal.reason : null,
          decision.authentication.method,
          hasCredential(decision.authentication) ? decision.authentication.credentialId : null,
          decision.operator?.kind ?? null, decision.operator?.operatorId ?? null, decision.reasonCode, decision.note, decision.decidedAt);
      db.prepare(`INSERT INTO global_rulecode_pauses (pause_id, status, incident_decision_id, release_decision_id, affected_activation_ids, paused_at, released_at, version) VALUES (?, 'paused', ?, NULL, ?, ?, NULL, 1)`)
        .run(pauseId, decision.decisionId, JSON.stringify(affected), decision.decidedAt);
      const result = mapGlobalPause(db.prepare(`SELECT pause_id, status, incident_decision_id, release_decision_id, affected_activation_ids, paused_at, released_at, version FROM global_rulecode_pauses WHERE pause_id = ?`).get(pauseId));
      if (!result) throw new Error('Global pause missing after insert');
      db.exec('COMMIT'); return result;
    } catch (error) { try { db.exec('ROLLBACK'); } catch { /* best effort */ } throw error; }
  }

  async releaseGlobalPause(decision: ActivationDecisionRecord, input: { pauseId: string; expectedVersion: number; idempotencyKey: string }): Promise<GlobalRuleCodePause> {
    const { pauseId, expectedVersion, idempotencyKey } = input;
    if (decision.subject.kind !== 'all_live_rulecode' || decision.decision !== 'global_emergency_pause_release'
      || decision.principal.kind !== 'configured_owner' || !isConsoleOwnerAuthentication(decision.authentication)) {
      throw new Error('releaseGlobalPause requires authenticated configured_owner release decision');
    }
    const db = this.connection.getDb(); db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO activation_decisions (decision_id, idempotency_key, subject_kind, decision, principal_kind, owner_id, authentication_method, credential_id, operator_kind, operator_id, reason_code, note, decided_at) VALUES (?, ?, 'all_live_rulecode', 'global_emergency_pause_release', 'configured_owner', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(decision.decisionId, idempotencyKey, decision.principal.ownerId, decision.authentication.method, decision.authentication.credentialId,
          decision.operator?.kind ?? null, decision.operator?.operatorId ?? null, decision.reasonCode, decision.note, decision.decidedAt);
      const update = db.prepare(`UPDATE global_rulecode_pauses SET status = 'released', release_decision_id = ?, released_at = ?, version = version + 1 WHERE pause_id = ? AND status = 'paused' AND version = ?`)
        .run(decision.decisionId, decision.decidedAt, pauseId, expectedVersion);
      if (update.changes !== 1) throw new Error(`Global pause expected version ${expectedVersion}: ${pauseId}`);
      const result = mapGlobalPause(db.prepare(`SELECT pause_id, status, incident_decision_id, release_decision_id, affected_activation_ids, paused_at, released_at, version FROM global_rulecode_pauses WHERE pause_id = ?`).get(pauseId));
      if (!result) throw new Error('Global pause missing after release');
      db.exec('COMMIT'); return result;
    } catch (error) { try { db.exec('ROLLBACK'); } catch { /* best effort */ } throw error; }
  }

  async deactivateWithDecision(decision: ActivationDecisionRecord, idempotencyKey: string): Promise<{ activationId: string; decisionId: string; deactivatedAt: string }> {
    if (decision.subject.kind !== 'activation') throw new Error('deactivateWithDecision requires activation subject');
    const ownerAuthenticated = decision.principal.kind === 'configured_owner'
      && hasCredential(decision.authentication);
    const breakGlass = decision.principal.kind === 'break_glass' && decision.authentication.method === 'local_break_glass';
    const authorized = decision.decision === 'reject_after_shadow' ? ownerAuthenticated
      : decision.decision === 'emergency_deactivate' && (ownerAuthenticated || breakGlass);
    if (!authorized) throw new Error('deactivateWithDecision requires authorized rejection or emergency decision');

    const db = this.connection.getDb(); db.exec('BEGIN IMMEDIATE');
    try {
      const rejectAfterShadow = decision.decision === 'reject_after_shadow';
      const subjectStatement = rejectAfterShadow
        ? db.prepare(`SELECT COUNT(*) AS count FROM activations WHERE activation_id = ? AND artifact_id = ? AND channel = 'code_tool_hook' AND action IN ('code_tool_hook_shadow_activate', 'code_tool_hook_challenger_activate') AND deactivated_at IS NULL`)
        : db.prepare(`SELECT COUNT(*) AS count FROM activations WHERE activation_id = ? AND artifact_id = ? AND channel = 'code_tool_hook' AND deactivated_at IS NULL`);
      const subject: unknown = subjectStatement
        .get(decision.subject.activationId, decision.subject.artifactId);
      if (!isRecord(subject) || subject.count !== 1) throw new Error(`Deactivation requires exactly one matching active activation: ${decision.subject.activationId}`);
      db.prepare(`INSERT INTO activation_decisions
        (decision_id, idempotency_key, subject_kind, activation_id, artifact_id, artifact_digest, decision,
         principal_kind, owner_id, policy_version, break_glass_reason, authentication_method, credential_id,
         operator_kind, operator_id, reason_code, note, evidence_snapshot_id, decided_at)
        VALUES (?, ?, 'activation', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(decision.decisionId, idempotencyKey, decision.subject.activationId, decision.subject.artifactId,
          decision.subject.artifactDigest, decision.decision, decision.principal.kind,
          decision.principal.kind === 'configured_owner' ? decision.principal.ownerId : null,
          decision.principal.kind === 'break_glass' ? decision.principal.reason : null,
          decision.authentication.method,
          hasCredential(decision.authentication)
            ? decision.authentication.credentialId : null,
          decision.operator?.kind ?? null, decision.operator?.operatorId ?? null, decision.reasonCode,
          decision.note, decision.evidenceSnapshotId, decision.decidedAt);
      const updateStatement = rejectAfterShadow
        ? db.prepare(`UPDATE activations SET deactivated_at = ? WHERE activation_id = ? AND artifact_id = ? AND action IN ('code_tool_hook_shadow_activate', 'code_tool_hook_challenger_activate') AND deactivated_at IS NULL`)
        : db.prepare(`UPDATE activations SET deactivated_at = ? WHERE activation_id = ? AND artifact_id = ? AND deactivated_at IS NULL`);
      const update = updateStatement
        .run(decision.decidedAt, decision.subject.activationId, decision.subject.artifactId);
      if (update.changes !== 1) throw new Error('Activation state changed during atomic deactivation');
      db.exec('COMMIT');
      return { activationId: decision.subject.activationId, decisionId: decision.decisionId, deactivatedAt: decision.decidedAt };
    } catch (error) { try { db.exec('ROLLBACK'); } catch { /* best effort */ } throw error; }
  }


  /**
   * Start a RulePolicy challenger trial. This is a system lifecycle binding, not
   * an Owner approval: the immutable decision row binds the candidate digest and
   * the evaluation enforcement context, while the action remains
   * `code_tool_hook_challenger_activate` and therefore can never deliver or block.
   */
  /** Read a trial's effective source without changing historic activation rows. */
  readPolicyChallengerSourceStatus(activationId: string): ChallengerSourceStatus {
    const db = this.connection.getDb();
    const [trial] = listActiveChallengerIdentities(db, activationId);
    return trial?.trialDigest ? readChallengerSource(db, trial.identity, trial.startSequence) : 'unavailable';
  }

  async startPolicyChallenger(input: {
    activationId: string;
    idempotencyKey: string;
    artifactId: string;
    targetRef: string;
    artifactDigest: string;
    enforcement: ActivationDecisionRecord['enforcement'];
    activatedAt: string;
    note?: string;
  }): Promise<{ activationId: string; decisionId: string; activatedAt: string }> {
    if (input.enforcement === undefined) throw new Error('startPolicyChallenger requires an evaluation enforcement context');
    const db = this.connection.getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const artifact: unknown = db.prepare('SELECT COUNT(*) AS count FROM pi_artifacts WHERE artifact_id = ?').get(input.artifactId);
      if (!isRecord(artifact) || artifact.count !== 1) throw new Error(`Challenger artifact is missing: ${input.artifactId}`);
      const candidate: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(input.artifactId);
      // A trial samples with the level it will enforce; one that cannot act at the artifact's
      // evaluation point would measure nothing and read as evidence.
      assertEnforcementExecutable(input.enforcement, readArtifactEnforcementConstraint(db, input.artifactId));
      const scope = isPiArtifactRow(candidate) ? readPolicyIdentity(candidate.content_json) : null;
      // Refiner-produced trials always carry this exact source. Keep the
      // historical low-level untyped transition readable without giving it
      // sampling or the ability to release another candidate's slot.
      if (scope !== null) {
        if (readChallengerSource(db, scope) !== 'current') throw new Error('source_not_current_live');
        const occupied = listActiveChallengerIdentities(db).some(trial =>
          scope.ruleLineageId === trial.identity.ruleLineageId
          && (trial.trialDigest === null || readChallengerSource(db, trial.identity, trial.startSequence) !== 'retired'));
        if (occupied) throw new Error('challenger_already_active');
      }
      const duplicate: unknown = db.prepare(`SELECT COUNT(*) AS count FROM activations WHERE artifact_id = ? AND channel = 'code_tool_hook'`).get(input.artifactId);
      if (!isRecord(duplicate) || duplicate.count !== 0) throw new Error(`Challenger artifact already has an activation lifecycle row: ${input.artifactId}`);
      const decisionId = `decision-challenger-${input.activationId}`;
      db.prepare(`
        INSERT INTO activations
          (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
        VALUES (?, ?, ?, 'code_tool_hook', 'code_tool_hook_challenger_activate', ?, ?, NULL, NULL)
      `).run(input.activationId, input.idempotencyKey, input.artifactId, input.targetRef, input.activatedAt);
      db.prepare(`
        INSERT INTO activation_control_states
          (activation_id, enforcement, isolation_decision_id, version, updated_at)
        VALUES (?, 'eligible', NULL, 1, ?)
      `).run(input.activationId, input.activatedAt);
      db.prepare(`
        INSERT INTO activation_decisions
          (decision_id, idempotency_key, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json, decision,
           principal_kind, owner_id, policy_version, break_glass_reason, authentication_method, credential_id,
           reason_code, note, decided_at)
        VALUES (?, ?, 'activation', ?, ?, ?, ?, 'continue_observing', 'system_safety', NULL, 'rule-policy-challenger-trial-v1', NULL, 'system', NULL, 'policy_challenger_trial_start', ?, ?)
      `).run(decisionId, input.idempotencyKey, input.activationId, input.artifactId, input.artifactDigest, JSON.stringify(input.enforcement), input.note ?? null, input.activatedAt);
      db.exec('COMMIT');
      return { activationId: input.activationId, decisionId, activatedAt: input.activatedAt };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* best effort */ }
      throw error;
    }
  }

  /** Reject one active RulePolicy challenger atomically, with the artifact digest re-verified inside the write transaction. */
  async rejectPolicyChallenger(decision: ActivationDecisionRecord, idempotencyKey: string): Promise<{ activationId: string; decisionId: string; deactivatedAt: string }> {
    if (decision.subject.kind !== 'activation' || decision.decision !== 'reject_after_shadow'
      || decision.principal.kind !== 'configured_owner' || !hasCredential(decision.authentication)) {
      throw new Error('rejectPolicyChallenger requires an authenticated configured_owner rejection decision');
    }
    const db = this.connection.getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const replay: unknown = db.prepare('SELECT decision_id, activation_id, decided_at FROM activation_decisions WHERE idempotency_key = ?').get(idempotencyKey);
      if (replay !== undefined) {
        if (!isRecord(replay)) throw new Error('Malformed challenger rejection idempotency row');
        if (requiredString(replay, 'activation_id') !== decision.subject.activationId) throw new Error('Challenger rejection idempotency key subject mismatch');
        db.exec('COMMIT');
        return { activationId: decision.subject.activationId, decisionId: requiredString(replay, 'decision_id'), deactivatedAt: requiredString(replay, 'decided_at') };
      }
      const subject: unknown = db.prepare(`
        SELECT COUNT(*) AS count FROM activations
        WHERE activation_id = ? AND artifact_id = ? AND channel = 'code_tool_hook'
          AND action = 'code_tool_hook_challenger_activate' AND deactivated_at IS NULL
      `).get(decision.subject.activationId, decision.subject.artifactId);
      if (!isRecord(subject) || subject.count !== 1) throw new Error(`Challenger rejection requires exactly one active challenger activation: ${decision.subject.activationId}`);
      const artifact: unknown = db.prepare(`
        SELECT artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
               lineage_artifact_ids, validation_status, content_json, created_at, updated_at
        FROM pi_artifacts WHERE artifact_id = ?
      `).get(decision.subject.artifactId);
      if (!isRecord(artifact) || typeof artifact.content_json !== 'string') throw new Error(`Challenger artifact is missing: ${decision.subject.artifactId}`);
      const digest = verifyPiArtifactRowDigest(artifact, artifact.content_json, decision.subject.artifactDigest);
      if (digest.outcome !== 'verified') throw new Error(`Challenger artifact digest binding is ${digest.outcome}`);
      db.prepare(`INSERT INTO activation_decisions
        (decision_id, idempotency_key, subject_kind, activation_id, artifact_id, artifact_digest, decision,
         principal_kind, owner_id, authentication_method, credential_id, operator_kind, operator_id,
         reason_code, note, evidence_snapshot_id, decided_at)
        VALUES (?, ?, 'activation', ?, ?, ?, 'reject_after_shadow', 'configured_owner', ?, ?, ?, ?, ?, ?, ?, NULL, ?)`)
        .run(decision.decisionId, idempotencyKey, decision.subject.activationId, decision.subject.artifactId,
          decision.subject.artifactDigest, decision.principal.ownerId, decision.authentication.method,
          decision.authentication.credentialId, decision.operator?.kind ?? null, decision.operator?.operatorId ?? null,
          decision.reasonCode, decision.note, decision.decidedAt);
      const update = db.prepare(`
        UPDATE activations SET deactivated_at = ?
        WHERE activation_id = ? AND artifact_id = ? AND action = 'code_tool_hook_challenger_activate' AND deactivated_at IS NULL
      `).run(decision.decidedAt, decision.subject.activationId, decision.subject.artifactId);
      if (update.changes !== 1) throw new Error('Challenger state changed during atomic rejection');
      db.exec('COMMIT');
      return { activationId: decision.subject.activationId, decisionId: decision.decisionId, deactivatedAt: decision.decidedAt };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* best effort */ }
      throw error;
    }
  }

  async recordOwnerDecision(decision: ActivationDecisionRecord, idempotencyKey: string): Promise<{ decisionId: string }> {
    if (decision.subject.kind !== 'activation' || decision.decision !== 'continue_observing'
      || decision.principal.kind !== 'configured_owner'
      || !hasCredential(decision.authentication)) {
      throw new Error('recordOwnerDecision requires authenticated configured_owner continue_observing decision');
    }
    const db = this.connection.getDb(); db.exec('BEGIN IMMEDIATE');
    try {
      // Idempotent replay: return the original decision, write nothing, recompute nothing.
      const replayed: unknown = db.prepare('SELECT decision_id, activation_id, decision FROM activation_decisions WHERE idempotency_key = ?').get(idempotencyKey);
      if (replayed !== undefined) {
        if (!isRecord(replayed) || replayed.activation_id !== decision.subject.activationId || replayed.decision !== 'continue_observing') {
          throw new Error('idempotency_conflict: this idempotency key already belongs to a different decision; use a new key');
        }
        const originalId = requiredString(replayed, 'decision_id');
        db.exec('COMMIT');
        return { decisionId: originalId };
      }
      const subject: unknown = db.prepare(`SELECT COUNT(*) AS count FROM activations WHERE activation_id = ? AND artifact_id = ? AND channel = 'code_tool_hook' AND action = 'code_tool_hook_shadow_activate' AND deactivated_at IS NULL`)
        .get(decision.subject.activationId, decision.subject.artifactId);
      if (!isRecord(subject) || subject.count !== 1) throw new Error(`Continue observing requires exactly one active shadow activation: ${decision.subject.activationId}`);
      // Enforcement precedence, in this transaction: an explicit value must be the already-approved one > inherited > refuse.
      // Continuing an observation never changes the approved level: the new row would become the value every later reader
      // (gate, evaluability, promotion) selects as the Owner's choice. Changing the level goes through recovery or promotion.
      let selected: PolicyEnforcement;
      const inheritable = selectInheritableEnforcementJson(db, decision.subject.activationId);
      const constraint = readArtifactEnforcementConstraint(db, decision.subject.artifactId);
      if (decision.enforcement !== undefined) {
        const validated = validatePolicyEnforcement(decision.enforcement);
        if (!validated.ok) throw new Error('recordOwnerDecision requires a valid policy enforcement');
        if (inheritable !== null) {
          const approved = parseStoredEnforcement(inheritable);
          // The approved level is judged before the supplied one: when it cannot act at this
          // evaluation point, "send the approved value" would be a dead end, so the Owner is told
          // the real problem — the rule — instead of being sent back to change their input.
          assertEnforcementExecutable(approved, constraint);
          if (approved.start !== validated.enforcement.start || approved.escalateAfterReminders !== validated.enforcement.escalateAfterReminders
            || approved.waiverQuota !== validated.enforcement.waiverQuota) {
            throw new PolicyEnforcementRefusedError('policy_enforcement_change_requires_reapproval', {
              reason: 'approved_level_change',
              allowedStarts: [approved.start],
              message: `continue_observing keeps the approved enforcement (${approved.start}); send that value or omit the enforcement`,
            });
          }
        }
        selected = validated.enforcement;
      } else {
        if (inheritable === null) {
          throw new Error(`enforcement_unavailable: activation ${decision.subject.activationId} has no Owner enforcement to keep; specify an enforcement in the request, or inspect this activation's approval record`);
        }
        selected = parseStoredEnforcement(inheritable);
      }
      assertEnforcementExecutable(selected, constraint);
      const enforcementJson = JSON.stringify(selected);
      insertOwnerActivationDecisionRow(db, {
        decisionId: decision.decisionId,
        idempotencyKey,
        activationId: decision.subject.activationId,
        artifactId: decision.subject.artifactId,
        artifactDigest: decision.subject.artifactDigest,
        enforcementJson,
        ownerId: decision.principal.ownerId,
        authenticationMethod: decision.authentication.method,
        credentialId: decision.authentication.credentialId,
        operatorKind: decision.operator?.kind ?? null,
        operatorId: decision.operator?.operatorId ?? null,
        reasonCode: decision.reasonCode,
        note: decision.note,
        evidenceSnapshotId: decision.evidenceSnapshotId,
        decidedAt: decision.decidedAt,
      });
      db.exec('COMMIT'); return { decisionId: decision.decisionId };
    } catch (error) { try { db.exec('ROLLBACK'); } catch { /* best effort */ } throw error; }
  }

  async recoverToShadow(decision: ActivationDecisionRecord, input: { expectedControlVersion: number; newActivationId: string; idempotencyKey: string;
    repair?: { confirmed: boolean; artifactId: string; artifactDigest: string; hostKind: string;
      resolveHost: () => (PolicyEnforcementHost & { kind: string }) | null };
  }): Promise<{ sourceActivationId: string; shadowActivationId: string; decisionId: string }> {
    if (decision.subject.kind !== 'activation' || decision.decision !== 'recover_to_shadow'
      || decision.principal.kind !== 'configured_owner' || !isConsoleOwnerAuthentication(decision.authentication)) {
      throw new Error('recoverToShadow requires authenticated configured_owner recovery decision');
    }
    const { subject, principal, authentication } = decision;
    const db = this.connection.getDb();
    const preview: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id=?').get(subject.artifactId);
    const isMachineSource = (row: unknown): boolean =>
      (isRecord(row) && typeof row.content_json === 'string' && hasMachineSourceIdentityReceipt(row.content_json))
      || hasRecordedMachineSourceRuleReceipt(this.connection, subject.artifactId);
    const machine = isMachineSource(preview);
    // An explicit Owner enforcement is validated BEFORE any write: a value that
    // satisfies the TypeScript field types can still violate the enforcement
    // constraints, and an unvalidated row makes every later listDecisions read
    // throw while the recovered shadow stays unevaluable.
    let explicitEnforcementJson: string | null = null;
    if (decision.enforcement !== undefined) {
      const validatedEnforcement = validatePolicyEnforcement(decision.enforcement);
      if (!validatedEnforcement.ok) throw new Error('recoverToShadow requires a valid policy enforcement');
      assertEnforcementExecutable(validatedEnforcement.enforcement, readArtifactEnforcementConstraint(db, subject.artifactId));
      explicitEnforcementJson = JSON.stringify(validatedEnforcement.enforcement);
    }
    const commit = db.transaction(() => {
      const current: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id=?').get(subject.artifactId);
      // SPEC-003 recovery creates a usable new shadow. Treat that write like
      // initial machine-source shadow and promotion: never inherit stale proof.
      if ((machine || isMachineSource(current)) && (
        !machine || !hasRecordedMachineSourceRuleReceipt(this.connection, subject.artifactId)
        || !isPiArtifactRow(current) || computeArtifactDigest(mapPiArtifactRow(current)) !== subject.artifactDigest
      )) {
        throw new Error('machine_source_rule_evidence_not_current');
      }
      const repairLive = decision.reasonCode === 'repair_incompatible_live';
      let childKey = `recovery:${subject.activationId}:${input.idempotencyKey}`;
      if (repairLive) {
        const proof = input.repair;
        if (!proof || proof.confirmed !== true || proof.artifactId !== subject.artifactId
          || proof.artifactDigest !== subject.artifactDigest || !decision.enforcement || !explicitEnforcementJson
          || !isPiArtifactRow(current) || current.validation_status !== 'validated'
          || computeArtifactDigest(mapPiArtifactRow(current)) !== subject.artifactDigest) {
          throw new Error('Live repair requires exactly one confirmed current artifact and explicit level');
        }
        childKey = JSON.stringify(['repair', subject.activationId, input.idempotencyKey, input.expectedControlVersion, proof.hostKind]);
        const replay: unknown = db.prepare(`
          SELECT d.*, a.activation_id AS child FROM activation_decisions d
          LEFT JOIN activations a ON a.idempotency_key = ? AND a.artifact_id = d.artifact_id
          WHERE d.idempotency_key = ?
        `).get(childKey, input.idempotencyKey);
        if (isRecord(replay)) {
          if (replay.activation_id !== subject.activationId || replay.artifact_id !== subject.artifactId
            || replay.artifact_digest !== subject.artifactDigest || replay.owner_id !== principal.ownerId
            || replay.credential_id !== authentication.credentialId || replay.authentication_method !== authentication.method
            || replay.operator_id !== (decision.operator?.operatorId ?? null)
            || replay.reason_code !== decision.reasonCode || replay.decision !== 'recover_to_shadow'
            || replay.note !== decision.note || replay.enforcement_json !== explicitEnforcementJson
            || typeof replay.child !== 'string') throw new Error('idempotency_conflict: live repair');
          return { sourceActivationId: subject.activationId, shadowActivationId: replay.child, decisionId: requiredString(replay, 'decision_id') };
        }
        const host = proof.resolveHost();
        const constraint = readArtifactEnforcementConstraint(db, subject.artifactId);
        const approval: unknown = db.prepare(`SELECT * FROM activation_decisions
          WHERE activation_id = ? AND principal_kind = 'configured_owner'
          ORDER BY decided_at DESC, rowid DESC LIMIT 1`).get(subject.activationId);
        if (!host || host.kind !== proof.hostKind || !constraint || !isRecord(approval)
          || approval.decision !== 'promote_live' || approval.artifact_id !== subject.artifactId
          || approval.artifact_digest !== subject.artifactDigest || approval.owner_id !== principal.ownerId
          || typeof approval.enforcement_json !== 'string'
          || checkPolicyEnforcementCompatibility(parseStoredEnforcement(approval.enforcement_json).start, constraint.appliesTo, host).ok
          || !checkPolicyEnforcementCompatibility(decision.enforcement.start, constraint.appliesTo, host).ok) {
          throw new Error('Live repair requires exactly one incompatible approved level on the reviewed host');
        }
      }
      const restartShadow = decision.reasonCode === 'restart_shadow_observation';
      const source: unknown = db.prepare(
        restartShadow
          ? `SELECT artifact_id, target_ref FROM activations WHERE activation_id = ? AND artifact_id = ? AND channel = 'code_tool_hook' AND action = 'code_tool_hook_shadow_activate' AND deactivated_at IS NULL`
          : `SELECT artifact_id, target_ref FROM activations WHERE activation_id = ? AND artifact_id = ? AND channel = 'code_tool_hook' AND action = 'code_tool_hook_live_activate' AND deactivated_at IS NULL`,
      ).get(subject.activationId, subject.artifactId);
      if (!isRecord(source) || requiredString(source, 'artifact_id') !== subject.artifactId) {
        if (repairLive) throw new Error('Live repair requires exactly one active Live binding');
        throw new Error(restartShadow
          ? `Shadow observation restart requires exactly one active shadow activation: ${subject.activationId}`
          : `Recovery requires one isolated live activation: ${subject.activationId}`);
      }
      const control: unknown = db.prepare(`SELECT enforcement, version FROM activation_control_states WHERE activation_id = ?`).get(subject.activationId);
      // Only the verified mismatch above permits an eligible Live source.
      const expectedEnforcement = restartShadow || repairLive ? 'eligible' : 'safety_isolated';
      if (!isRecord(control) || control.enforcement !== expectedEnforcement || control.version !== input.expectedControlVersion) {
        throw new Error(restartShadow
          ? `Shadow observation restart expected version ${input.expectedControlVersion}`
          : `Recovery expected version ${input.expectedControlVersion}`);
      }
      assertActivationDecisionAuthorized(decision);
      // SPEC-003 F4 / OD-3: inherit Owner-approved enforcement_json from source activation so
      // the newly created shadow activation is immediately digest-bound for loadActivePolicies.
      const inheritedEnforcementJson = explicitEnforcementJson ?? selectInheritableEnforcementJson(db, subject.activationId);
      // A recovery must always yield an evaluable shadow. Without an Owner row
      // carrying valid enforcement the new activation stays policy_digest_unbound
      // forever, so fall back to the least-privilege observe configuration
      // instead of writing a null binding.
      const boundEnforcementJson = inheritedEnforcementJson === null
        ? JSON.stringify(DEFAULT_RECOVERY_ENFORCEMENT)
        : JSON.stringify(parseStoredEnforcement(inheritedEnforcementJson));
      // An inherited level that can no longer act at this evaluation point must not be
      // re-bound onto a fresh observation: the Owner restarts with an explicit choice instead.
      assertEnforcementExecutable(parseStoredEnforcement(boundEnforcementJson), readArtifactEnforcementConstraint(db, subject.artifactId));
      db.prepare(`INSERT INTO activation_decisions (decision_id, idempotency_key, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json, decision, principal_kind, owner_id, authentication_method, credential_id, operator_kind, operator_id, reason_code, note, evidence_snapshot_id, decided_at) VALUES (?, ?, 'activation', ?, ?, ?, ?, 'recover_to_shadow', 'configured_owner', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(decision.decisionId, input.idempotencyKey, subject.activationId, subject.artifactId, subject.artifactDigest, boundEnforcementJson, principal.ownerId, authentication.method, authentication.credentialId, decision.operator?.kind ?? null, decision.operator?.operatorId ?? null, decision.reasonCode, decision.note, decision.evidenceSnapshotId, decision.decidedAt);
      db.prepare(`UPDATE activations SET deactivated_at = ? WHERE activation_id = ? AND deactivated_at IS NULL`)
        .run(decision.decidedAt, subject.activationId);
      if (repairLive && isPiArtifactRow(current)) {
        const identity = readPolicyIdentity(current.content_json);
        if (identity) retireChallengers(db, { previousPolicy: identity, artifactId: subject.artifactId, exceptId: subject.activationId }, decision);
      }
      db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at) VALUES (?, ?, ?, 'code_tool_hook', 'code_tool_hook_shadow_activate', ?, ?, NULL, NULL)`)
        .run(input.newActivationId, childKey, subject.artifactId, requiredString(source, 'target_ref'), decision.decidedAt);
      db.prepare(`INSERT INTO activation_control_states (activation_id, enforcement, isolation_decision_id, version, updated_at) VALUES (?, 'eligible', NULL, 1, ?)`).run(input.newActivationId, decision.decidedAt);
      insertOwnerActivationDecisionRow(db, {
        decisionId: `${decision.decisionId}:shadow`,
        idempotencyKey: `${input.idempotencyKey}:shadow`,
        activationId: input.newActivationId,
        artifactId: subject.artifactId,
        artifactDigest: subject.artifactDigest,
        enforcementJson: boundEnforcementJson,
        ownerId: principal.ownerId,
        authenticationMethod: authentication.method,
        credentialId: authentication.credentialId,
        operatorKind: decision.operator?.kind ?? null,
        operatorId: decision.operator?.operatorId ?? null,
        reasonCode: 'recovered_shadow_binding',
        note: decision.note,
        evidenceSnapshotId: decision.evidenceSnapshotId,
        decidedAt: decision.decidedAt,
      });
      return { sourceActivationId: subject.activationId, shadowActivationId: input.newActivationId, decisionId: decision.decisionId };
    });
    if (machine) {
      const result = isPiArtifactRow(preview)
        ? this.machineSourceDecisionAuthority?.withVerifiedArtifact(mapPiArtifactRow(preview), () => commit.immediate()) : null;
      if (!result) throw new Error('machine_source_rule_evidence_not_current');
      return result;
    }
    return commit.immediate();
  }

  async listDecisions(activationId: string): Promise<ActivationDecisionRecord[]> {
    const rows: unknown = this.connection.getDb().prepare(`
      SELECT decision_id, activation_id, artifact_id, artifact_digest, enforcement_json, decision, principal_kind,
             owner_id, policy_version, break_glass_reason, authentication_method, credential_id,
             operator_kind, operator_id, reason_code, note, evidence_snapshot_id, decided_at
      FROM activation_decisions WHERE activation_id = ? ORDER BY decided_at, decision_id
    `).all(activationId);
    if (!Array.isArray(rows)) throw new Error('Malformed activation decision result');
    return rows.map(mapDecision);
  }

  async safetyIsolate(decision: ActivationDecisionRecord, expectedVersion: number): Promise<ActivationControlState> {
    if (decision.decision !== 'safety_isolate' || decision.principal.kind !== 'system_safety' || decision.authentication.method !== 'system' || decision.subject.kind !== 'activation') {
      throw new Error('safetyIsolate requires a system_safety/system safety_isolate activation decision');
    }
    const db = this.connection.getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      assertActivationDecisionAuthorized(decision);
      // SPEC-003 F5 / OD-2: safety isolation applies strictly to active LIVE code_tool_hook activations
      // (symmetric with recoverToShadow; shadow/challenger rows use reject/deactivate).
      const subjectRow: unknown = db.prepare(`
        SELECT artifact_id, channel, action, deactivated_at FROM activations
        WHERE activation_id = ?
      `).get(decision.subject.activationId);
      if (!isRecord(subjectRow) || subjectRow.artifact_id !== decision.subject.artifactId) {
        throw new Error(`Safety isolation subject mismatch for activation ${decision.subject.activationId}`);
      }
      if (
        subjectRow.channel !== 'code_tool_hook'
        || subjectRow.action !== 'code_tool_hook_live_activate'
        || subjectRow.deactivated_at !== null
      ) {
        throw new Error(`Safety isolation requires one active live activation: ${decision.subject.activationId}`);
      }
      db.prepare(`
        INSERT INTO activation_decisions
          (decision_id, subject_kind, activation_id, artifact_id, artifact_digest, decision, principal_kind,
           owner_id, policy_version, break_glass_reason, authentication_method, credential_id,
           operator_kind, operator_id, reason_code, note, evidence_snapshot_id, decided_at)
        VALUES (?, 'activation', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        decision.decisionId, decision.subject.activationId, decision.subject.artifactId,
        decision.subject.artifactDigest, decision.decision, decision.principal.kind,
        null, decision.principal.policyVersion, null, decision.authentication.method, null,
        decision.operator?.kind ?? null, decision.operator?.operatorId ?? null,
        decision.reasonCode, decision.note, decision.evidenceSnapshotId, decision.decidedAt,
      );
      const result = db.prepare(`
        UPDATE activation_control_states
        SET enforcement = 'safety_isolated', isolation_decision_id = ?, version = version + 1, updated_at = ?
        WHERE activation_id = ? AND enforcement = 'eligible' AND version = ?
      `).run(decision.decisionId, decision.decidedAt, decision.subject.activationId, expectedVersion);
      if (result.changes !== 1) throw new Error(`Safety isolation expected version ${expectedVersion} for activation ${decision.subject.activationId}`);
      const state = mapControl(db.prepare(`
        SELECT activation_id, enforcement, isolation_decision_id, version, updated_at
        FROM activation_control_states WHERE activation_id = ?
      `).get(decision.subject.activationId));
      if (!state) throw new Error(`Safety isolation control state missing for activation ${decision.subject.activationId}`);
      db.exec('COMMIT');
      return state;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* best effort */ }
      throw error;
    }
  }

  /** The original Owner receipt is not a new promotion. Read in one snapshot. */
  async readPromotionReceipt(input: PromotionReceiptQuery): Promise<PromotionReceipt> {
    const db = this.connection.getDb();
    return db.transaction(() => this.readPromotionReceiptCurrent(input))();
  }

  private readPromotionReceiptCurrent(input: PromotionReceiptQuery): PromotionReceipt {
    const { request, actor, enforcement } = input;
    const db = this.connection.getDb();
    const receipt: unknown = db.prepare(`
      SELECT decision_id, activation_id, artifact_id, artifact_digest, subject_kind, decision,
        principal_kind, owner_id, authentication_method, credential_id, operator_kind, operator_id,
        reason_code, note, enforcement_json, decided_at
      FROM activation_decisions WHERE idempotency_key = ?
    `).get(request.idempotencyKey);
    if (receipt === undefined) return { status: 'missing' };
    if (!isRecord(receipt) || receipt.subject_kind !== 'activation' || receipt.decision !== 'promote_live'
      || receipt.activation_id !== request.activationId || receipt.artifact_id !== request.expectedArtifactId
      || receipt.artifact_digest !== request.expectedArtifactDigest
      || receipt.principal_kind !== 'configured_owner' || actor.principal.kind !== 'configured_owner'
      || receipt.owner_id !== actor.principal.ownerId || !hasCredential(actor.authentication)
      || receipt.authentication_method !== actor.authentication.method || receipt.credential_id !== actor.authentication.credentialId
      || receipt.operator_kind !== (actor.operator?.kind ?? null) || receipt.operator_id !== (actor.operator?.operatorId ?? null)
      || receipt.reason_code !== request.reasonCode || receipt.note !== (request.note?.trim() || null)
      || receipt.enforcement_json !== (enforcement === undefined ? null : JSON.stringify(enforcement))
      || !Number.isSafeInteger(request.expectedControlVersion) || request.expectedControlVersion < 1) {
      return { status: 'conflict' };
    }
    // The original control version is not stored separately: a normal
    // promotion advances it exactly once. A later state change is not replay.
    // A global pause is a separate latch, not a change to this historical receipt.
    const live: unknown = db.prepare(`
      SELECT COUNT(*) AS count FROM activations a JOIN activation_control_states c USING (activation_id)
      WHERE a.activation_id = ? AND a.artifact_id = ? AND a.channel = 'code_tool_hook'
        AND a.action = 'code_tool_hook_live_activate' AND a.deactivated_at IS NULL AND a.promoted_at = ?
        AND c.enforcement = 'eligible' AND c.version = ?
    `).get(request.activationId, request.expectedArtifactId, receipt.decided_at, request.expectedControlVersion + 1);
    const artifact: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(request.expectedArtifactId);
    if (!isRecord(live) || live.count !== 1 || !isRecord(artifact) || typeof artifact.content_json !== 'string'
      || verifyPiArtifactRowDigest(artifact, artifact.content_json, request.expectedArtifactDigest).outcome !== 'verified') {
      return { status: 'conflict' };
    }
    return { status: 'matched', activationId: request.activationId, decisionId: requiredString(receipt, 'decision_id'), promotedAt: requiredString(receipt, 'decided_at') };
  }

  async commitPromotion(input: PromotionCommitInput): Promise<{ activationId: string; decisionId: string; promotedAt: string }> {
    const { decision, evidenceSnapshot } = input;
    if (decision.decision !== 'promote_live' || decision.subject.kind !== 'activation'
      || decision.principal.kind !== 'configured_owner'
      || !hasCredential(decision.authentication)) {
      throw new Error('commitPromotion requires an authenticated configured_owner promote_live decision');
    }
    if (decision.evidenceSnapshotId !== evidenceSnapshot.snapshotId
      || input.evidenceSnapshotDigest !== evidenceSnapshot.snapshotDigest
      || decision.subject.artifactDigest !== evidenceSnapshot.artifactDigest) {
      throw new Error('Promotion evidence binding mismatch');
    }
    if (!Array.isArray(evidenceSnapshot.lineageRefs) || !evidenceSnapshot.lineageRefs.every(value => typeof value === 'string' && value.length > 0)
      || !Array.isArray(evidenceSnapshot.safetyGateResults)
      || !evidenceSnapshot.safetyGateResults.every(value => value !== null && typeof value === 'object' && !Array.isArray(value)
        && typeof value.checkId === 'string' && (value.status === 'passed' || value.status === 'failed'))) {
      throw new Error('Promotion evidence snapshot is malformed');
    }

    const { subject:boundSubject, principal:boundPrincipal, authentication:boundAuthentication }=decision;
    const db = this.connection.getDb();
    const preview:unknown=db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id=?').get(boundSubject.artifactId);
    const previewSnapshot=isPiArtifactRow(preview)?mapPiArtifactRow(preview):null;
    const isMachine=previewSnapshot!==null&&(hasMachineSourceIdentityReceipt(previewSnapshot.contentJson)
      ||hasRecordedMachineSourceRuleReceipt(this.connection,previewSnapshot.artifactId));
    const commit=db.transaction(()=>{
      const currentArtifactRow:unknown=db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id=?').get(boundSubject.artifactId);
      const currentArtifact=isPiArtifactRow(currentArtifactRow)?mapPiArtifactRow(currentArtifactRow):null;
      if(currentArtifact&&(isMachine||hasMachineSourceIdentityReceipt(currentArtifact.contentJson)
        ||hasRecordedMachineSourceRuleReceipt(this.connection,currentArtifact.artifactId))
        &&(!isMachine||computeArtifactDigest(currentArtifact)!==boundSubject.artifactDigest)) {
        throw new Error('machine_source_rule_evidence_not_current');
      }
      const replay: unknown = db.prepare(`
        SELECT decision_id, activation_id, decided_at FROM activation_decisions WHERE idempotency_key = ?
      `).get(input.idempotencyKey);
      if (replay !== undefined) {
        // A concurrent exact retry can reach here after an earlier read saw
        // no receipt. For ordinary promotion use the same durable binding.
        if (input.rollbackActivation === undefined) {
          const receipt = this.readPromotionReceiptCurrent({
            request: {
              activationId: boundSubject.activationId, expectedArtifactId: boundSubject.artifactId,
              expectedArtifactDigest: boundSubject.artifactDigest, expectedControlVersion: input.expectedControlVersion,
              idempotencyKey: input.idempotencyKey, reasonCode: decision.reasonCode,
              ...(decision.note === null ? {} : { note: decision.note }),
            },
            actor: { principal: boundPrincipal, authentication: boundAuthentication, ...(decision.operator === undefined ? {} : { operator: decision.operator }) },
            enforcement: decision.enforcement,
          });
          if (receipt.status !== 'matched') throw new Error('Promotion idempotency replay conflict: the original decision or current activation no longer matches this request.');
          return { activationId: receipt.activationId, decisionId: receipt.decisionId, promotedAt: receipt.promotedAt };
        }
        if (!isRecord(replay)) throw new Error('Malformed promotion idempotency row');
        const activationId = requiredString(replay, 'activation_id');
        if (activationId !== boundSubject.activationId) throw new Error('Promotion idempotency key subject mismatch');
        const stillLive: unknown = db.prepare(`
          SELECT COUNT(*) AS count FROM activations
          WHERE activation_id = ? AND action = 'code_tool_hook_live_activate' AND deactivated_at IS NULL
        `).get(activationId);
        if (!isRecord(stillLive) || stillLive.count !== 1) {
          throw new Error(`Promotion idempotency replay conflict: activation ${activationId} is no longer live; the recorded decision was undone by a later activation change, so this request must not report success.`);
        }
        return { activationId, decisionId: requiredString(replay, 'decision_id'), promotedAt: requiredString(replay, 'decided_at') };
      }

      if (input.rollbackActivation !== undefined) {
        const rollback = input.rollbackActivation;
        if (rollback.currentArtifactId === boundSubject.artifactId) throw new Error('Rollback target is already the current artifact');
        const artifactRows: unknown = db.prepare(`
          SELECT artifact_id, content_json FROM pi_artifacts WHERE artifact_id IN (?, ?)
        `).all(boundSubject.artifactId, rollback.currentArtifactId);
        if (!Array.isArray(artifactRows) || artifactRows.length !== 2) throw new Error('Rollback target or current artifact is missing');
        const rowsByArtifact = new Map<string, Record<string, unknown>>();
        for (const row of artifactRows) {
          if (!isRecord(row)) throw new Error('Malformed rollback artifact row');
          rowsByArtifact.set(requiredString(row, 'artifact_id'), row);
        }
        const targetRow = rowsByArtifact.get(boundSubject.artifactId);
        const currentRow = rowsByArtifact.get(rollback.currentArtifactId);
        if (targetRow === undefined || currentRow === undefined) throw new Error('Rollback target or current artifact is missing');
        const target = parsePolicyLineage(requiredString(targetRow, 'content_json'), boundSubject.artifactId);
        const current = parsePolicyLineage(requiredString(currentRow, 'content_json'), rollback.currentArtifactId);
        if (target.ruleLineageId !== current.ruleLineageId || target.principleId !== current.principleId) {
          throw new Error('Rollback target does not belong to the current live rule version chain');
        }
        const targetActive = countRows(db.prepare(`
          SELECT COUNT(*) AS count FROM activations
          WHERE artifact_id = ? AND channel = 'code_tool_hook' AND deactivated_at IS NULL
        `).get(boundSubject.artifactId), 'Malformed rollback target activation count');
        if (targetActive !== 0) throw new Error('Rollback target already has an active activation');
        const currentActive = countRows(db.prepare(`
          SELECT COUNT(*) AS count FROM activations
          WHERE activation_id = ? AND artifact_id = ? AND channel = 'code_tool_hook'
            AND action = 'code_tool_hook_live_activate' AND deactivated_at IS NULL
        `).get(rollback.currentActivationId, rollback.currentArtifactId), 'Malformed rollback current activation count');
        if (currentActive !== 1) throw new Error('Rollback requires exactly one matching current live activation');
        const approved = countRows(db.prepare(`
          SELECT COUNT(*) AS count FROM activation_decisions
          WHERE artifact_id = ? AND artifact_digest = ? AND decision = 'promote_live' AND principal_kind = 'configured_owner'
        `).get(boundSubject.artifactId, boundSubject.artifactDigest), 'Malformed rollback approval count');
        if (approved < 1) throw new Error('Rollback target has no matching prior Owner promote_live approval');
        db.prepare(`
          INSERT INTO activations
            (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
          VALUES (?, ?, ?, 'code_tool_hook', 'code_tool_hook_shadow_activate', ?, ?, NULL, NULL)
        `).run(boundSubject.activationId, `${input.idempotencyKey}:rollback-activation`, boundSubject.artifactId,
          rollback.targetRef, decision.decidedAt);
        db.prepare(`
          INSERT INTO activation_control_states
            (activation_id, enforcement, isolation_decision_id, version, updated_at)
          VALUES (?, 'eligible', NULL, 1, ?)
        `).run(boundSubject.activationId, decision.decidedAt);
      }

      const subject: unknown = db.prepare(`
        SELECT COUNT(*) AS count FROM activations
        WHERE activation_id = ? AND artifact_id = ? AND channel = 'code_tool_hook'
          AND action IN ('code_tool_hook_shadow_activate', 'code_tool_hook_challenger_activate') AND deactivated_at IS NULL
      `).get(boundSubject.activationId, boundSubject.artifactId);
      if (!isRecord(subject) || subject.count !== 1) throw new Error(`Promotion requires exactly one active shadow or challenger activation: ${boundSubject.activationId}`);
      const control: unknown = db.prepare(`
        SELECT enforcement, version FROM activation_control_states WHERE activation_id = ?
      `).get(boundSubject.activationId);
      if (!isRecord(control) || control.enforcement !== 'eligible' || control.version !== input.expectedControlVersion) {
        throw new Error(`Promotion expected control version ${input.expectedControlVersion} in eligible state for activation ${boundSubject.activationId}`);
      }

      const artifactRow: unknown = db.prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?').get(boundSubject.artifactId);
      if (!isRecord(artifactRow)) throw new Error(`Promotion artifact is missing: ${boundSubject.artifactId}`);
      let isRulePolicy: boolean;
      try {
        const content: unknown = JSON.parse(requiredString(artifactRow, 'content_json'));
        isRulePolicy = isRecord(content) && isRecord(content.rulePolicy);
      } catch { isRulePolicy = false; }
      if (isRulePolicy && decision.enforcement === undefined) throw new Error('RulePolicy promotion requires the Owner enforcement decision');
      if (!isRulePolicy && decision.enforcement !== undefined) throw new Error('Owner policy enforcement was supplied for a non-RulePolicy artifact');
      // The last word on "can this start act where this policy is judged": Console promotion,
      // challenger approval and rollback all commit through here.
      if (isRulePolicy && decision.enforcement !== undefined) {
        assertEnforcementExecutable(decision.enforcement, readArtifactEnforcementConstraint(db, boundSubject.artifactId));
      }

      db.prepare(`
        INSERT INTO activation_evidence_snapshots
          (snapshot_id, snapshot_digest, artifact_digest, lineage_refs, host_runtime_version,
           safety_gate_results, shadow_summary, configuration_version, redaction_metadata, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        evidenceSnapshot.snapshotId, evidenceSnapshot.snapshotDigest, evidenceSnapshot.artifactDigest,
        JSON.stringify(evidenceSnapshot.lineageRefs), evidenceSnapshot.hostRuntimeVersion,
        JSON.stringify(evidenceSnapshot.safetyGateResults), JSON.stringify(evidenceSnapshot.shadowSummary),
        evidenceSnapshot.configurationVersion, JSON.stringify(evidenceSnapshot.redaction), evidenceSnapshot.createdAt,
      );
      db.prepare(`
        INSERT INTO activation_decisions
          (decision_id, idempotency_key, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json, decision,
           principal_kind, owner_id, policy_version, break_glass_reason, authentication_method, credential_id,
           operator_kind, operator_id, reason_code, note, evidence_snapshot_id, readiness_evaluation_id,
           evidence_snapshot_digest, decided_at)
        VALUES (?, ?, 'activation', ?, ?, ?, ?, 'promote_live', 'configured_owner', ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        decision.decisionId, input.idempotencyKey, boundSubject.activationId, boundSubject.artifactId,
        boundSubject.artifactDigest, decision.enforcement === undefined ? null : JSON.stringify(decision.enforcement), boundPrincipal.ownerId, boundAuthentication.method,
        boundAuthentication.credentialId, decision.operator?.kind ?? null, decision.operator?.operatorId ?? null,
        decision.reasonCode, decision.note, decision.evidenceSnapshotId, input.readinessEvaluationId,
        input.evidenceSnapshotDigest, decision.decidedAt,
      );
      const newPrinciple: unknown = db.prepare(`SELECT COALESCE(source_principle_id, json_extract(content_json, '$.principleId'), json_extract(content_json, '$.sourcePrincipleId')) AS principle_id FROM pi_artifacts WHERE artifact_id = ?`).get(boundSubject.artifactId);
      const principleId = isRecord(newPrinciple) && (typeof newPrinciple.principle_id === 'string' ? newPrinciple.principle_id : null);
      if (principleId) {
        const oldRows: unknown = db.prepare(`SELECT a.activation_id, a.artifact_id, p.artifact_kind, p.source_task_id, p.source_principle_id, p.source_rule_id, p.lineage_artifact_ids, p.validation_status, p.content_json, p.created_at, p.updated_at FROM activations a JOIN pi_artifacts p ON p.artifact_id = a.artifact_id WHERE a.channel = 'code_tool_hook' AND a.action = 'code_tool_hook_live_activate' AND a.deactivated_at IS NULL AND a.activation_id <> ? AND COALESCE(p.source_principle_id, json_extract(p.content_json, '$.principleId'), json_extract(p.content_json, '$.sourcePrincipleId')) = ?`).all(boundSubject.activationId, principleId);
        if (!Array.isArray(oldRows) || oldRows.length > 1) throw new Error(`Promotion replacement requires at most one prior live RuleCode for Principle ${principleId}`);
        for (const old of oldRows) {
          if (!isRecord(old)) throw new Error('Malformed prior live RuleCode row');
          const lineage: unknown = JSON.parse(requiredString(old, 'lineage_artifact_ids'));
          if (!Array.isArray(lineage) || !lineage.every(value => typeof value === 'string')) throw new Error('Malformed prior artifact lineage');
          const oldArtifact = { artifactId: requiredString(old, 'artifact_id'), artifactKind: requiredString(old, 'artifact_kind'), sourceTaskId: requiredString(old, 'source_task_id'), ...(optionalString(old, 'source_principle_id') ? { sourcePrincipleId: optionalString(old, 'source_principle_id') } : {}), ...(optionalString(old, 'source_rule_id') ? { sourceRuleId: optionalString(old, 'source_rule_id') } : {}), lineageArtifactIds: lineage, validationStatus: requiredString(old, 'validation_status'), contentJson: requiredString(old, 'content_json'), createdAt: requiredString(old, 'created_at'), updatedAt: requiredString(old, 'updated_at') };
          const oldActivationId = requiredString(old, 'activation_id'); const oldArtifactDigest = `sha256:${createHash('sha256').update(JSON.stringify(oldArtifact), 'utf8').digest('hex')}`;
          db.prepare(`INSERT INTO activation_decisions (decision_id, subject_kind, activation_id, artifact_id, artifact_digest, decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, note, evidence_snapshot_id, decided_at) VALUES (?, 'activation', ?, ?, ?, 'supersede', 'configured_owner', ?, ?, ?, 'new_rulecode_version_promoted', ?, NULL, ?)`)
            .run(`${decision.decisionId}:supersede:${oldActivationId}`, oldActivationId, oldArtifact.artifactId, oldArtifactDigest, boundPrincipal.ownerId, boundAuthentication.method, boundAuthentication.credentialId, `Superseded by ${boundSubject.activationId}.`, decision.decidedAt);
          db.prepare(`UPDATE activations SET deactivated_at = ? WHERE activation_id = ? AND deactivated_at IS NULL`).run(decision.decidedAt, oldActivationId);
          const previousPolicy = readPolicyIdentity(oldArtifact.contentJson);
          if (previousPolicy !== null && currentArtifact !== null && samePolicyLineage(previousPolicy, readPolicyIdentity(currentArtifact.contentJson))) {
            retireChallengers(db, { previousPolicy, artifactId: oldArtifact.artifactId, exceptId: boundSubject.activationId }, decision);
          }
        }
      }
      const activationResult = db.prepare(`
        UPDATE activations SET action = 'code_tool_hook_live_activate', promoted_at = ?
        WHERE activation_id = ? AND artifact_id = ? AND action IN ('code_tool_hook_shadow_activate', 'code_tool_hook_challenger_activate') AND deactivated_at IS NULL
      `).run(decision.decidedAt, boundSubject.activationId, boundSubject.artifactId);
      const controlResult = db.prepare(`
        UPDATE activation_control_states SET version = version + 1, updated_at = ?
        WHERE activation_id = ? AND enforcement = 'eligible' AND version = ?
      `).run(decision.decidedAt, boundSubject.activationId, input.expectedControlVersion);
      if (activationResult.changes !== 1 || controlResult.changes !== 1) throw new Error('Promotion state changed during atomic commit');
      return { activationId: boundSubject.activationId, decisionId: decision.decisionId, promotedAt: decision.decidedAt };
    });
    if(isMachine&&previewSnapshot){
      const result=this.machineSourceDecisionAuthority?.withVerifiedArtifact(previewSnapshot,()=>commit.immediate());
      if(!result)throw new Error('machine_source_rule_evidence_not_current');
      return result;
    }
    return commit.immediate();
  }
}
