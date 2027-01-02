/**
 * Forward observation evidence primitives (schema v4).
 *
 * Pure SQLite writes against the canonical trajectory store. This module is
 * deliberately small: host adapters supply decoded facts; it owns identity
 * discipline, first-write provenance, exact correlation, lifecycle state and
 * coverage diagnostics. It never guesses missing host identity and never uses
 * time proximity as a correlation key.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { sanitizeToolParams } from './evidence-sanitizer.js';
import { forwardObservationCloseRuleApproved, resolveApprovedForwardObservationCloseRule } from './forward-observation-scope.js';

export const OPPORTUNITY_SCHEMA_VERSION = 'pd-observation-opportunity.v1';
export const OPPORTUNITY_CORRELATION_RULE_VERSION = 'pd-exact-native-correlation.v1';

export type ForwardHostKind = 'codex' | 'workbuddy' | 'openclaw' | string;

export type OpportunityIdentityStatus = 'complete' | 'incomplete';
export type OpportunityCloseState = 'OPEN' | 'CLOSED' | 'NOT_CLOSABLE' | 'INDETERMINATE';
export type OpportunityBehaviorState = 'UNEVALUATED' | 'PAIN_CANDIDATE' | 'NO_PAIN_SIGNAL' | 'NON_PAIN_CONFIRMED' | 'INVALIDATED';

export interface NativeToolIdentity {
  openClawPre?: { sessionId: string; runId: string; toolCallId: string };
  hostKind: ForwardHostKind;
  sessionId?: string | null;
  turnId?: string | null;
  toolCallId?: string | null;
}

export interface DerivedOpportunityIdentity {
  identityKey: string | null;
  opportunityId: string;
  status: OpportunityIdentityStatus;
  reason: string | null;
  completeness: 'complete' | 'incomplete';
}

function isRecordRow(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function nonEmptyNativeSessionId(value: string | null | undefined): value is string {
  return nonEmpty(value) && value !== 'openclaw:session-unavailable';
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function jsonEvidenceTextEquivalent(left: string | null | undefined, right: string | null | undefined): boolean {
  if (left === right) return true;
  if (left == null || right == null) return false;
  try {
    return canonicalJson(JSON.parse(left)) === canonicalJson(JSON.parse(right));
  } catch {
    return false;
  }
}

export function forwardDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

// Post, Pain and close can only look up a previously proven Pre. They never mint one.
function opportunityTuple(identity: NativeToolIdentity, lookup: boolean): DerivedOpportunityIdentity {
  const completeTuple = nonEmptyNativeSessionId(identity.sessionId) && nonEmpty(identity.turnId) && nonEmpty(identity.toolCallId);
  const native = identity.openClawPre;
  const hostSupportsPreIdentity = identity.hostKind === 'codex' || identity.hostKind === 'workbuddy'
    || (identity.hostKind === 'openclaw' && lookup)
    || (identity.hostKind === 'openclaw' && native != null && native.sessionId === identity.sessionId
      && native.runId === identity.turnId && native.toolCallId === identity.toolCallId);
  if (completeTuple && hostSupportsPreIdentity) {
    const tuple = {
      hostKind: identity.hostKind,
      sessionId: identity.sessionId,
      turnId: identity.turnId,
      toolCallId: identity.toolCallId,
    };
    const digest = forwardDigest({ domain: 'pd-opp-v1', tuple });
    return {
      identityKey: canonicalJson(tuple),
      opportunityId: `pd-opp-v1:${digest}`,
      status: 'complete',
      reason: null,
      completeness: 'complete',
    };
  }
  const missing: string[] = [];
  if (!nonEmptyNativeSessionId(identity.sessionId)) missing.push('session_id');
  if (!nonEmpty(identity.turnId)) missing.push('turn_id');
  if (!nonEmpty(identity.toolCallId)) missing.push('tool_call_id');
  const reason = !hostSupportsPreIdentity
    ? `host_pre_identity_unproven:${identity.hostKind}`
    : `host_identity_incomplete:${missing.join(',')}`;
  return {
    identityKey: null,
    opportunityId: `pd-opp-v1:local:${randomUUID()}`,
    status: 'incomplete',
    reason,
    completeness: 'incomplete',
  };
}

/**
 * Host-verified identity only. Codex/WorkBuddy require session+turn+tool id.
 * OpenClaw requires matching event and context identifiers.
 */
export function deriveOpportunityIdentity(identity: NativeToolIdentity): DerivedOpportunityIdentity {
  return opportunityTuple(identity, false);
}

export interface CoverageDiagnosticInput {
  hostKind?: string | null;
  sessionId?: string | null;
  eventKind?: string | null;
  diagnosticKind: string;
  reason: string;
  sourceEventIdentity?: unknown;
  createdAt?: string;
}

export function recordCoverageDiagnostic(db: Database, input: CoverageDiagnosticInput): number {
  const result = db.prepare(`INSERT INTO observation_coverage_diagnostics
    (host_kind, session_id, event_kind, diagnostic_kind, reason, source_event_identity_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    input.hostKind ?? null,
    input.sessionId ?? null,
    input.eventKind ?? null,
    input.diagnosticKind,
    input.reason,
    input.sourceEventIdentity === undefined ? null : canonicalJson(input.sourceEventIdentity),
    input.createdAt ?? new Date().toISOString(),
  );
  return Number(result.lastInsertRowid);
}

export interface FirstWriterProvenanceInput {
  hostKind: string;
  sessionId: string;
  writerKind: string;
  evidenceTable: string;
  evidenceRowid: number | string;
  sourceEventIdentity?: unknown;
  inceptionStatus?: 'OBSERVED_FROM_INCEPTION' | 'UNKNOWN' | 'NOT_FROM_INCEPTION';
  identityCompleteness?: 'complete' | 'incomplete' | 'unknown';
  identityReason?: string | null;
  writerSchemaVersion?: number;
  writeTime?: string;
}

/** First-write-wins. Must be called in the same transaction as the evidence write it claims. */
export function claimFirstWriterProvenance(db: Database, input: FirstWriterProvenanceInput): 'claimed' | 'existing' | 'unclaimable' {
  if (!nonEmpty(input.hostKind) || !nonEmpty(input.sessionId) || !nonEmpty(input.writerKind)) {
    throw new Error('first-writer provenance requires hostKind, sessionId and writerKind');
  }
  if (input.sessionId === 'cli' || input.sessionId === 'openclaw:session-unavailable') return 'unclaimable';
  const writeTime = input.writeTime ?? new Date().toISOString();
  const sourceIdentity = input.sourceEventIdentity === undefined ? null : canonicalJson(input.sourceEventIdentity);
  // E0 has no authoritative host-start proof and no continuous-capture
  // coverage witness. Therefore inception is always UNKNOWN, even when older
  // rows happen to survive or a caller asserts a stronger status. The first
  // durable observed write is still preserved separately below; it is a fact
  // about PD observation, not proof about the host session's true inception.
  const inceptionStatus = 'UNKNOWN';
  const identityCompleteness = input.identityCompleteness ?? 'unknown';
  const identityReason = input.identityReason ?? null;
  const writerSchemaVersion = input.writerSchemaVersion ?? 4;
  const digest = forwardDigest({
    domain: 'pd-first-writer-provenance-v1',
    hostKind: input.hostKind,
    sessionId: input.sessionId,
    writerKind: input.writerKind,
    evidenceTable: input.evidenceTable,
    evidenceRowid: String(input.evidenceRowid),
    sourceIdentity,
    inceptionStatus,
    earliestObservedWrite: writeTime,
    identityCompleteness,
    identityReason,
    writerSchemaVersion,
    writeTime,
  });
  const result = db.prepare(`INSERT OR IGNORE INTO evidence_write_provenance
    (host_kind, session_id, first_writer_kind, first_evidence_table, first_evidence_rowid,
     source_event_identity_json, inception_status, earliest_observed_write, identity_completeness,
     identity_reason, writer_schema_version, write_time, provenance_digest)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    input.hostKind,
    input.sessionId,
    input.writerKind,
    input.evidenceTable,
    Number(input.evidenceRowid),
    sourceIdentity,
    inceptionStatus,
    writeTime,
    identityCompleteness,
    identityReason,
    writerSchemaVersion,
    writeTime,
    digest,
  );
  return result.changes === 1 ? 'claimed' : 'existing';
}

export interface RecordOpportunityInput extends NativeToolIdentity {
  toolName: string;
  canonicalKind?: string | null;
  params?: unknown;
  workspaceDir?: string;
  preReceivedAt?: string;
  approvedScope?: boolean;
}

export interface RecordOpportunityResult {
  opportunityId: string;
  inserted: boolean;
  duplicate: boolean;
  conflict: boolean;
  identityStatus: OpportunityIdentityStatus;
  identityReason: string | null;
}

function recordObservationOpportunityInner(db: Database, input: RecordOpportunityInput): RecordOpportunityResult {
  const now = input.preReceivedAt ?? new Date().toISOString();
  const identity = deriveOpportunityIdentity(input);
  const sanitizedParams = sanitizeToolParams(input.params ?? {}, input.workspaceDir);
  const paramsJson = JSON.stringify(sanitizedParams);
  const paramsDigest = forwardDigest({ domain: 'pd-opportunity-params-v1', params: sanitizedParams });
  const sessionId = nonEmptyNativeSessionId(input.sessionId) ? input.sessionId : null;

  const insertRow = db.prepare(`INSERT OR IGNORE INTO observation_opportunities
    (opportunity_id, opportunity_schema_version, identity_key, host_kind, host_session_id, turn_id,
     native_tool_call_id, identity_status, identity_reason, tool_name, canonical_kind, params_json,
     params_digest, pre_received_at, pd_action, execution_state, execution_result,
     correlation_rule_version, correlation_status, pain_state, close_state, behavior_classification,
     created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unevaluated', 'unknown', 'unknown', ?, 'unmatched', 'none_observed', 'OPEN', 'UNEVALUATED', ?, ?)`);
  const result = insertRow.run(
    identity.opportunityId,
    OPPORTUNITY_SCHEMA_VERSION,
    identity.identityKey,
    input.hostKind,
    sessionId,
    nonEmpty(input.turnId) ? input.turnId : null,
    nonEmpty(input.toolCallId) ? input.toolCallId : null,
    identity.status,
    identity.reason,
    input.toolName,
    input.canonicalKind ?? null,
    paramsJson,
    paramsDigest,
    now,
    OPPORTUNITY_CORRELATION_RULE_VERSION,
    now,
    now,
  );

  if (result.changes === 1) {
    const {rowid} = (db.prepare('SELECT rowid FROM observation_opportunities WHERE opportunity_id = ?').get(identity.opportunityId) as { rowid: number });
    if (sessionId !== null) {
      claimFirstWriterProvenance(db, {
        hostKind: input.hostKind,
        sessionId,
        writerKind: 'opportunity_writer',
        evidenceTable: 'observation_opportunities',
        evidenceRowid: rowid,
        sourceEventIdentity: { sessionId, turnId: input.turnId ?? null, toolCallId: input.toolCallId ?? null },
        inceptionStatus: 'UNKNOWN',
        identityCompleteness: identity.completeness,
        identityReason: identity.reason,
        writeTime: now,
      });
    }
    return { opportunityId: identity.opportunityId, inserted: true, duplicate: false, conflict: false, identityStatus: identity.status, identityReason: identity.reason };
  }

  const existingRow: unknown = db.prepare('SELECT * FROM observation_opportunities WHERE opportunity_id = ?').get(identity.opportunityId);
  const existing = isRecordRow(existingRow) ? existingRow : undefined;
  if (existing === undefined) throw new Error('observation opportunity insert conflict but no existing row');
  const same = existing.params_digest === paramsDigest
    && existing.tool_name === input.toolName
    && (existing.canonical_kind ?? null) === (input.canonicalKind ?? null)
    && (existing.host_session_id ?? null) === sessionId
    && (existing.turn_id ?? null) === (nonEmpty(input.turnId) ? input.turnId : null)
    && (existing.native_tool_call_id ?? null) === (nonEmpty(input.toolCallId) ? input.toolCallId : null);
  if (same) {
    return { opportunityId: identity.opportunityId, inserted: false, duplicate: true, conflict: false, identityStatus: identity.status, identityReason: identity.reason };
  }
  db.prepare('UPDATE observation_opportunities SET conflict_count = conflict_count + 1, updated_at = ? WHERE opportunity_id = ?').run(new Date().toISOString(), identity.opportunityId);
  recordCoverageDiagnostic(db, {
    hostKind: input.hostKind,
    sessionId,
    eventKind: 'before_tool_call',
    diagnosticKind: 'opportunity_identity_conflict',
    reason: 'same native identity arrived with different evidence; first row preserved',
    sourceEventIdentity: { opportunityId: identity.opportunityId, paramsDigest },
  });
  return { opportunityId: identity.opportunityId, inserted: false, duplicate: false, conflict: true, identityStatus: identity.status, identityReason: identity.reason };
}

export function recordObservationOpportunity(db: Database, input: RecordOpportunityInput): RecordOpportunityResult {
  if (db.inTransaction) return recordObservationOpportunityInner(db, input);
  return db.transaction(() => recordObservationOpportunityInner(db, input)).immediate();
}

export type PdGateAction = 'allow' | 'deny' | 'requireApproval' | 'modify' | 'observe' | 'unevaluated';

export function recordOpportunityGateDecision(db: Database, opportunityId: string, input: {
  action: PdGateAction;
  reason?: string | null;
  ruleId?: string | null;
  activationId?: string | null;
  decidedAt?: string;
}): void {
  const executionState = input.action === 'deny' ? 'not_executed_pd_blocked' : 'unknown';
  const decidedAt = input.decidedAt ?? new Date().toISOString();
  const writeDecision = (): void => {
    // Gate verdicts are first-write-wins for the same opportunity identity.
    // The conditional UPDATE is the atomic claim: exact redelivery with the
    // same verdict is a no-op, while a different later verdict is conflict
    // evidence and can never rewrite the decision the host actually first saw.
    const result = db.prepare(`UPDATE observation_opportunities SET
      pd_action = ?, pd_action_reason = ?, winning_rule_id = ?, winning_activation_id = ?,
      gate_decision_at = ?, execution_state = CASE WHEN ? = 'deny' THEN ? ELSE execution_state END,
      updated_at = ?
      WHERE opportunity_id = ? AND gate_decision_at IS NULL`).run(
      input.action,
      input.reason ?? null,
      input.ruleId ?? null,
      input.activationId ?? null,
      decidedAt,
      input.action,
      executionState,
      new Date().toISOString(),
      opportunityId,
    );
    if (result.changes === 1) {
      if (input.action === 'deny') {
        // A deny means the tool must not be represented as executed. If a
        // fail-open/post row exact-linked while the verdict was pending, that
        // derived link is contradictory cache state: quarantine it rather
        // than leaving not_executed beside executed/success evidence labels.
        db.prepare(`UPDATE observation_opportunities SET
          execution_result = 'unknown',
          correlation_status = CASE WHEN tool_call_rowid IS NOT NULL THEN 'ambiguous' ELSE correlation_status END,
          invalid_reason = CASE WHEN tool_call_rowid IS NOT NULL THEN 'post_for_pd_denied_opportunity' ELSE invalid_reason END,
          tool_call_rowid = NULL,
          updated_at = ?
          WHERE opportunity_id = ?`).run(new Date().toISOString(), opportunityId);
      }
      return;
    }
    const existingRow: unknown = db.prepare('SELECT host_kind, host_session_id, pd_action, pd_action_reason, winning_rule_id, winning_activation_id, gate_decision_at FROM observation_opportunities WHERE opportunity_id = ?').get(opportunityId);
    const existing = isRecordRow(existingRow) ? existingRow : undefined;
    if (existing === undefined) return;
    const same = existing.pd_action === input.action
      && (existing.pd_action_reason ?? null) === (input.reason ?? null)
      && (existing.winning_rule_id ?? null) === (input.ruleId ?? null)
      && (existing.winning_activation_id ?? null) === (input.activationId ?? null);
    if (same || existing.gate_decision_at === null || existing.gate_decision_at === undefined) return;
    db.prepare('UPDATE observation_opportunities SET conflict_count = conflict_count + 1, updated_at = ? WHERE opportunity_id = ?').run(new Date().toISOString(), opportunityId);
    recordCoverageDiagnostic(db, {
      hostKind: typeof existing.host_kind === 'string' ? existing.host_kind : null,
      sessionId: typeof existing.host_session_id === 'string' ? existing.host_session_id : null,
      eventKind: 'before_tool_call',
      diagnosticKind: 'gate_decision_conflict',
      reason: 'same opportunity received a different gate verdict; first decision preserved',
      sourceEventIdentity: { opportunityId, firstAction: existing.pd_action, laterAction: input.action },
    });
  };
  if (db.inTransaction) {
    writeDecision();
  } else {
    db.transaction(writeDecision).immediate();
  }
}

export function linkToolCallToOpportunity(db: Database, input: NativeToolIdentity & {
  toolCallRowid: number;
  outcome: string;
  toolName?: string;
  paramsJson?: string;
  evidenceAt?: string;
}): { status: 'linked' | 'orphan' | 'incomplete' | 'conflict'; opportunityId?: string } {
  const identity = opportunityTuple(input, true);
  if (identity.identityKey === null) {
    recordCoverageDiagnostic(db, {
      hostKind: input.hostKind,
      sessionId: input.sessionId ?? null,
      eventKind: 'after_tool_call',
      diagnosticKind: 'post_identity_incomplete',
      reason: identity.reason ?? 'host identity incomplete',
      sourceEventIdentity: input,
    });
    return { status: 'incomplete' };
  }
  const row = db.prepare('SELECT opportunity_id, tool_name, params_json, pd_action, correlation_status, tool_call_rowid FROM observation_opportunities WHERE identity_key = ?').get(identity.identityKey) as { opportunity_id: string; tool_name: string; params_json: string | null; pd_action: string; correlation_status: string; tool_call_rowid: number | null } | undefined;
  if (row === undefined) {
    // Idempotence on redelivery (ERR-244 sibling branch): callers of the
    // existing-Post branch already treat redelivery of the same physical call
    // as idempotent (`metadata.duplicate = true`), yet an orphan link left the
    // retry loop free to insert one identical orphan diagnostic per worker
    // cycle (observed live: 41 posts x 162 identical diagnostics at exact 120s
    // cadence). An orphan already durably recorded for THIS tool_calls row is
    // not re-logged, while status:'orphan' is still returned unchanged.
    // Scope is strictly (host_kind, session_id, toolCallRowid): a different
    // physical Post always gets its own diagnostic, conflict/incomplete
    // diagnostics are untouched, and no state is mutated so a later Pre
    // opportunity can still link this row on replay.
    const alreadyDiagnosed = db.prepare(`SELECT 1 FROM observation_coverage_diagnostics
      WHERE diagnostic_kind = 'orphan_post_tool_call' AND host_kind IS ? AND session_id IS ?
        AND json_extract(source_event_identity_json, '$.toolCallRowid') = ? LIMIT 1`)
      .get(input.hostKind ?? null, input.sessionId ?? null, input.toolCallRowid);
    if (alreadyDiagnosed !== undefined) {
      return { status: 'orphan' };
    }
    recordCoverageDiagnostic(db, {
      hostKind: input.hostKind,
      sessionId: input.sessionId ?? null,
      eventKind: 'after_tool_call',
      diagnosticKind: 'orphan_post_tool_call',
      reason: 'no exact pre-decision opportunity exists for verified native identity',
      sourceEventIdentity: input,
    });
    return { status: 'orphan' };
  }
  const rejectConflict = (diagnosticKind: string, reason: string): { status: 'conflict'; opportunityId: string } => {
    // Derived exact-link fields are a cache over raw tool_calls evidence. Once
    // same-key evidence is contradictory or sibling rows exist, any previously
    // created exact link is no longer trustworthy. Quarantine the derived link
    // instead of leaving a stale executed/success label; raw evidence rows are
    // never deleted. A PD deny remains not-executed because that decision fact
    // is independent of later contradictory Post evidence.
    if (row.pd_action !== 'deny') {
      db.prepare(`UPDATE observation_opportunities SET
        execution_state = CASE WHEN tool_call_rowid IS NULL THEN execution_state ELSE 'unknown' END,
        execution_result = CASE WHEN tool_call_rowid IS NULL THEN execution_result ELSE 'unknown' END,
        tool_call_rowid = NULL,
        correlation_status = 'ambiguous',
        invalid_reason = ?,
        conflict_count = conflict_count + 1,
        updated_at = ? WHERE opportunity_id = ?`).run(diagnosticKind, new Date().toISOString(), row.opportunity_id);
    } else {
      db.prepare('UPDATE observation_opportunities SET conflict_count = conflict_count + 1, updated_at = ? WHERE opportunity_id = ?').run(new Date().toISOString(), row.opportunity_id);
    }
    recordCoverageDiagnostic(db, {
      hostKind: input.hostKind,
      sessionId: input.sessionId ?? null,
      eventKind: 'after_tool_call',
      diagnosticKind,
      reason,
      sourceEventIdentity: { ...input, opportunityId: row.opportunity_id },
    });
    return { status: 'conflict', opportunityId: row.opportunity_id };
  };
  if (row.correlation_status === 'evidence_withdrawn' || row.correlation_status === 'ambiguous') {
    const diagnosticKind = row.correlation_status === 'evidence_withdrawn' ? 'relink_after_withdrawal_blocked' : 'relink_after_conflict_blocked';
    recordCoverageDiagnostic(db, {
      hostKind: input.hostKind,
      sessionId: input.sessionId ?? null,
      eventKind: 'after_tool_call',
      diagnosticKind,
      reason: 'withdrawn or contradictory exact evidence cannot be resurrected by Post redelivery',
      sourceEventIdentity: { ...input, opportunityId: row.opportunity_id },
    });
    return { status: 'conflict', opportunityId: row.opportunity_id };
  }
  if (row.pd_action === 'deny') {
    return rejectConflict('post_for_pd_denied_opportunity', 'a Post row claims execution for an opportunity PD denied; evidence is contradictory and remains unlinked');
  }
  const evidenceRow: unknown = db.prepare(`SELECT rowid, host_kind, session_id, turn_id, tool_use_id, tool_name, outcome, params_json FROM tool_calls WHERE rowid = ?`)
    .get(input.toolCallRowid);
  const evidence = isRecordRow(evidenceRow) ? evidenceRow : undefined;
  if (evidence === undefined) {
    return rejectConflict('execution_evidence_missing', 'the claimed exact execution evidence row does not exist');
  }
  const storedTurnId = typeof evidence.turn_id === 'string' ? evidence.turn_id : null;
  const evidenceParamsJson = typeof evidence.params_json === 'string' ? evidence.params_json : null;
  if (evidence.host_kind !== input.hostKind
    || evidence.session_id !== input.sessionId
    || evidence.tool_use_id !== input.toolCallId
    || storedTurnId !== (input.turnId ?? null)
    || evidence.tool_name !== row.tool_name
    || evidence.outcome !== input.outcome
    || (input.paramsJson !== undefined && evidenceParamsJson !== null && !jsonEvidenceTextEquivalent(input.paramsJson, evidenceParamsJson))
    || (row.params_json !== null && evidenceParamsJson !== null && !jsonEvidenceTextEquivalent(evidenceParamsJson, row.params_json))) {
    return rejectConflict('execution_evidence_contradiction', 'the durable tool_calls row does not corroborate the claimed exact outcome/input/turn evidence');
  }
  if ((input.toolName !== undefined && input.toolName !== row.tool_name)
    || (evidenceParamsJson !== null && row.params_json !== null && !jsonEvidenceTextEquivalent(evidenceParamsJson, row.params_json))) {
    return rejectConflict('conflicting_same_key_post', 'Post tool/input evidence contradicts the first Pre opportunity for the same native key');
  }
  if (input.hostKind !== undefined && input.sessionId !== undefined && input.turnId !== undefined && input.toolCallId !== undefined) {
    const siblingCount = db.prepare(`SELECT COUNT(*) AS n FROM tool_calls
      WHERE host_kind = ? AND session_id = ? AND tool_use_id = ? AND (turn_id = ? OR turn_id IS NULL) AND rowid != ?`)
      .get(input.hostKind, input.sessionId, input.toolCallId, input.turnId, input.toolCallRowid) as { n: number };
    if (siblingCount.n > 0) {
      return rejectConflict('conflicting_same_key_post', 'multiple tool_calls rows occupy the same exact native key; the affected opportunity is quarantined rather than exact-linked');
    }
  }
  // An exact re-delivery is evidence of the same completed call, not a
  // second chronology. Only reach this no-op after checking raw and sibling
  // evidence above; contradictions still quarantine the exact link.
  if(row.correlation_status==='linked_exact'&&row.tool_call_rowid===input.toolCallRowid){
    return {status:'linked',opportunityId:row.opportunity_id};
  }
  const result = db.prepare(`UPDATE observation_opportunities SET
    execution_state = 'executed', execution_result = ?, tool_call_rowid = ?, execution_evidence_at = ?,
    correlation_status = 'linked_exact', updated_at = ?
    WHERE opportunity_id = ? AND (tool_call_rowid IS NULL OR tool_call_rowid = ?)`).run(
    input.outcome,
    input.toolCallRowid,
    input.evidenceAt ?? new Date().toISOString(),
    new Date().toISOString(),
    row.opportunity_id,
    input.toolCallRowid,
  );
  if (result.changes !== 1) {
    recordCoverageDiagnostic(db, {
      hostKind: input.hostKind,
      sessionId: input.sessionId ?? null,
      eventKind: 'after_tool_call',
      diagnosticKind: 'conflicting_same_key_post',
      reason: 'a different tool_calls row already occupies this exact identity',
      sourceEventIdentity: { ...input, opportunityId: row.opportunity_id },
    });
    return { status: 'conflict', opportunityId: row.opportunity_id };
  }
  return { status: 'linked', opportunityId: row.opportunity_id };
}

export function linkPainToOpportunity(db: Database, input: NativeToolIdentity & { painReference: string; linkedAt?: string }): { status: 'linked' | 'not_linkable' } {
  const identity = opportunityTuple(input, true);
  if (identity.identityKey === null) return { status: 'not_linkable' };
  const ref = typeof input.painReference === 'string' ? input.painReference.trim() : '';
  if (ref.length === 0) return { status: 'not_linkable' };
  const row = db.prepare('SELECT opportunity_id, behavior_classification FROM observation_opportunities WHERE identity_key = ?').get(identity.identityKey) as { opportunity_id: string; behavior_classification: string } | undefined;
  if (row === undefined) return { status: 'not_linkable' };
  const painMatch = /^pain_events:(\d+)$/.exec(ref);
  let painExists: { session_id?: unknown; host_kind?: unknown } | undefined;
  if (painMatch !== null) {
    painExists = db.prepare('SELECT session_id, host_kind FROM pain_events WHERE rowid = ?').get(Number(painMatch[1])) as { session_id?: unknown; host_kind?: unknown } | undefined;
  } else {
    // Fail-closed: canonical_pain_id references must exist in pain_events and
    // belong to the same host and session. Legacy schemas without the column
    // cannot prove ownership and stay not_linkable.
    try {
      painExists = db.prepare('SELECT session_id, host_kind FROM pain_events WHERE canonical_pain_id = ?').get(ref) as { session_id?: unknown; host_kind?: unknown } | undefined;
    } catch {
      return { status: 'not_linkable' };
    }
  }
  if (painExists === undefined) return { status: 'not_linkable' };
  if ((typeof painExists.session_id === 'string' && painExists.session_id !== input.sessionId)
    || (typeof painExists.host_kind === 'string' && painExists.host_kind !== input.hostKind)) {
    return { status: 'not_linkable' };
  }
  db.prepare(`UPDATE observation_opportunities SET pain_state = 'pain_linked_exact', pain_reference = ?,
    behavior_classification = CASE
      WHEN behavior_classification = 'INVALIDATED' THEN 'INVALIDATED'
      WHEN behavior_classification IN ('NO_PAIN_SIGNAL','NON_PAIN_CONFIRMED') THEN 'INVALIDATED'
      ELSE 'PAIN_CANDIDATE' END,
    invalid_reason = CASE WHEN behavior_classification IN ('NO_PAIN_SIGNAL','NON_PAIN_CONFIRMED') THEN 'late_exact_pain_invalidates_prior_no_pain' ELSE invalid_reason END,
    updated_at = ? WHERE opportunity_id = ?`).run(ref, input.linkedAt ?? new Date().toISOString(), row.opportunity_id);
  return { status: 'linked' };
}

export function closeObservationOpportunity(db: Database, input: NativeToolIdentity & {
  closeEvidenceKind: 'codex_stop_candidate' | 'workbuddy_stop_exact' | 'openclaw_stop_candidate' | 'host_close_exact';
  closedAt?: string;
  /** Fixture workspace whose valid synthetic authorization may approve a close rule. */
  workspaceDir?: string;
  /** Rule id inside that authorization; never a caller-supplied approval boolean. */
  closeRuleId?: string;
  /** Bind settlement to the grant inspected at the host write boundary. */
  authorizationGeneration?: string;
}): { status: 'closed' | 'indeterminate' | 'not_closable' | 'not_found' } {
  const identity = opportunityTuple(input, true);
  if (identity.identityKey === null) return { status: 'not_closable' };
  const row = db.prepare('SELECT opportunity_id, pain_state, close_state FROM observation_opportunities WHERE identity_key = ?').get(identity.identityKey) as { opportunity_id: string; pain_state: string; close_state: string } | undefined;
  if (row === undefined) return { status: 'not_found' };
  const at = input.closedAt ?? new Date().toISOString();
  const isCandidateClose = input.closeEvidenceKind === 'codex_stop_candidate' || input.closeEvidenceKind === 'openclaw_stop_candidate';
  const approvedExactClose = !isCandidateClose
    && input.workspaceDir !== undefined
    && input.closeRuleId !== undefined
    && forwardObservationCloseRuleApproved({ workspaceDir: input.workspaceDir, ruleId: input.closeRuleId, closeEvidenceKind: input.closeEvidenceKind, hostKind: input.hostKind, expectedGeneration: input.authorizationGeneration });
  const sameSessionPainExists = input.sessionId !== undefined && input.sessionId !== null
    && db.prepare('SELECT 1 AS ok FROM pain_events WHERE host_kind = ? AND session_id = ? LIMIT 1').get(input.hostKind, input.sessionId) !== undefined;
  if (approvedExactClose && row.pain_state !== 'ambiguous') {
    // The approval authority is the validated synthetic-fixture authorization,
    // not caller flags. The approved close boundary settles the Pain channel by
    // rule; an already linked Pain remains Pain evidence, while an unlinked
    // window may only become NO_PAIN_SIGNAL — never NON_PAIN_CONFIRMED.
    db.prepare(`UPDATE observation_opportunities SET
      close_state = 'CLOSED',
      close_evidence_kind = ?,
      close_reason = ?,
      closed_at = COALESCE(closed_at, ?),
      behavior_classification = CASE
        WHEN pain_state = 'none_observed' AND ? = 0 AND behavior_classification IN ('UNEVALUATED', 'NO_PAIN_SIGNAL') THEN 'NO_PAIN_SIGNAL'
        ELSE behavior_classification END,
      updated_at = ?
      WHERE opportunity_id = ? AND close_state != 'CLOSED'`).run(
      input.closeEvidenceKind,
      `approved_close_rule:${input.closeRuleId}`,
      at,
      sameSessionPainExists ? 1 : 0,
      at,
      row.opportunity_id,
    );
    return { status: 'closed' };
  }
  const reason = row.pain_state === 'ambiguous'
    ? 'pain_channel_unsettled'
    : isCandidateClose
      ? 'candidate_close_not_reliable'
      : 'no_owner_approved_close_rule';
  db.prepare(`UPDATE observation_opportunities SET close_state = 'INDETERMINATE', close_evidence_kind = ?, close_reason = ?, updated_at = ?
    WHERE opportunity_id = ? AND close_state != 'CLOSED' AND (close_evidence_kind IS NOT ? OR close_reason IS NOT ?)`).run(
    input.closeEvidenceKind,
    reason,
    at,
    row.opportunity_id,
    input.closeEvidenceKind,
    reason,
  );
  return { status: 'indeterminate' };
}

export type OpportunityCompleteness = 'candidate_signal' | 'linked_incomplete_event' | 'complete_analyzable_event' | 'non_analyzable_event';

export function classifyOpportunityCompleteness(row: Record<string, unknown>): OpportunityCompleteness {
  if (row.behavior_classification === 'INVALIDATED' || row.invalid_reason === 'retention_deleted_provenance_anchor') return 'non_analyzable_event';
  if (row.identity_status !== 'complete' || row.correlation_status !== 'linked_exact') return 'non_analyzable_event';
  if (row.close_state !== 'CLOSED' || row.pain_state === 'ambiguous') return 'candidate_signal';
  if (row.execution_state === 'unknown' || row.execution_result === 'unknown') return 'linked_incomplete_event';
  // E0 deliberately has no approved positive adjudication rubric, so this is
  // structural completeness only. It is not a behavior-deviation conclusion.
  return 'complete_analyzable_event';
}

/** Retention/withdrawal coherence: evidence loss invalidates derived readiness. */
export function recomputeOpportunityAfterEvidenceLoss(db: Database, opportunityId: string, reason: string): void {
  db.prepare(`UPDATE observation_opportunities SET
    behavior_classification = CASE WHEN behavior_classification IN ('NO_PAIN_SIGNAL','NON_PAIN_CONFIRMED') THEN 'INVALIDATED' ELSE behavior_classification END,
    invalid_reason = ?, correlation_status = CASE WHEN tool_call_rowid IS NULL THEN correlation_status ELSE 'evidence_withdrawn' END,
    tool_call_rowid = NULL, close_state = CASE WHEN close_state = 'CLOSED' THEN 'INDETERMINATE' ELSE close_state END,
    updated_at = ? WHERE opportunity_id = ?`).run(reason, new Date().toISOString(), opportunityId);
}

/** Provenance-anchor loss withdraws dependent conclusions but not still-valid exact tool evidence. */
export function invalidateOpportunityAfterProvenanceAnchorLoss(db: Database, opportunityId: string, reason = 'retention_deleted_provenance_anchor'): void {
  db.prepare(`UPDATE observation_opportunities SET
    behavior_classification = CASE WHEN behavior_classification IN ('NO_PAIN_SIGNAL','NON_PAIN_CONFIRMED') THEN 'INVALIDATED' ELSE behavior_classification END,
    invalid_reason = ?, close_state = CASE WHEN close_state = 'CLOSED' THEN 'INDETERMINATE' ELSE close_state END,
    updated_at = ? WHERE opportunity_id = ?`).run(reason, new Date().toISOString(), opportunityId);
}

/**
 * Conservative late-Pain coherence for production writers. Pain rows in E0 do
 * not carry exact tool-call identity, so a newly durable Pain cannot prove a
 * precise exact-link window. It can, however, falsify any cached positive
 * no-pain adjudication in the same host session. Invalidate those labels
 * rather than leaving stale NO_PAIN_SIGNAL/NON_PAIN_CONFIRMED evidence alive.
 */
export function invalidateSessionNoPainLabelsAfterPain(db: Database, input: {
  hostKind: string;
  sessionId: string;
  reason?: string;
  observedAt?: string;
}): { invalidated: number } {
  if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'observation_opportunities'").get() === undefined) return { invalidated: 0 };
  const result = db.prepare(`UPDATE observation_opportunities SET
    behavior_classification = 'INVALIDATED',
    invalid_reason = ?,
    close_state = CASE WHEN close_state = 'CLOSED' THEN 'INDETERMINATE' ELSE close_state END,
    updated_at = ?
    WHERE host_kind = ? AND host_session_id = ?
      AND behavior_classification IN ('NO_PAIN_SIGNAL', 'NON_PAIN_CONFIRMED')`).run(
    input.reason ?? 'late_pain_invalidates_session_no_pain_label',
    input.observedAt ?? new Date().toISOString(),
    input.hostKind,
    input.sessionId,
  );
  return { invalidated: Number(result.changes) };
}

export function provenanceFirstEvidenceMissing(db: Database, hostKind: string, sessionId: string): boolean {
  const row = db.prepare('SELECT first_evidence_table, first_evidence_rowid FROM evidence_write_provenance WHERE host_kind = ? AND session_id = ?').get(hostKind, sessionId) as { first_evidence_table: string; first_evidence_rowid: number } | undefined;
  if (row === undefined) return true;
  switch (row.first_evidence_table) {
    case 'observation_opportunities': return db.prepare('SELECT 1 FROM observation_opportunities WHERE rowid = ?').get(row.first_evidence_rowid) === undefined;
    case 'tool_calls': return db.prepare('SELECT 1 FROM tool_calls WHERE rowid = ?').get(row.first_evidence_rowid) === undefined;
    case 'environment_snapshots': return db.prepare('SELECT 1 FROM environment_snapshots WHERE rowid = ?').get(row.first_evidence_rowid) === undefined;
    case 'pain_events': return db.prepare('SELECT 1 FROM pain_events WHERE rowid = ?').get(row.first_evidence_rowid) === undefined;
    case 'user_turns': return db.prepare('SELECT 1 FROM user_turns WHERE rowid = ?').get(row.first_evidence_rowid) === undefined;
    case 'assistant_turns': return db.prepare('SELECT 1 FROM assistant_turns WHERE rowid = ?').get(row.first_evidence_rowid) === undefined;
    default: return true;
  }
}

/** Record a host turn boundary. An explicitly authorized exact WorkBuddy Stop may settle each native opportunity via the existing close primitive; a candidate Stop alone never proves Non-Pain. */
export function markTurnCloseObserved(db: Database, input: {
  hostKind: string;
  sessionId: string;
  turnId: string;
  closeEvidenceKind: 'codex_stop_candidate' | 'workbuddy_stop_exact' | 'openclaw_stop_candidate';
  observedAt?: string;
  /** Optional settlement input; the grant and exact identity are validated in Core. */
  settlement?: { workspaceDir: string; authorizationGeneration: string; closeRuleId?: string };
}): { observed: number } {
  const rows = db.prepare(`SELECT opportunity_id, close_state, native_tool_call_id FROM observation_opportunities
    WHERE host_kind = ? AND host_session_id = ? AND turn_id = ? AND identity_status = 'complete'`).all(input.hostKind, input.sessionId, input.turnId) as { opportunity_id: string; close_state: string; native_tool_call_id: string | null }[];
  const at = input.observedAt ?? new Date().toISOString();
  const { settlement } = input;
  const closeRule = settlement && input.hostKind === 'workbuddy' && input.closeEvidenceKind === 'workbuddy_stop_exact'
    ? resolveApprovedForwardObservationCloseRule({
      workspaceDir: settlement.workspaceDir, hostKind: input.hostKind, closeEvidenceKind: input.closeEvidenceKind,
      ruleId: settlement.closeRuleId, expectedGeneration: settlement.authorizationGeneration,
    }) : undefined;
  let observed = 0;
  for (const row of rows) {
    if (settlement && closeRule !== undefined && row.native_tool_call_id !== null && row.close_state !== 'CLOSED') {
      closeObservationOpportunity(db, {
        hostKind: input.hostKind, sessionId: input.sessionId, turnId: input.turnId,
        toolCallId: row.native_tool_call_id, closeEvidenceKind: input.closeEvidenceKind, closedAt: at,
        workspaceDir: settlement.workspaceDir, closeRuleId: closeRule, authorizationGeneration: settlement.authorizationGeneration,
      });
    }
    // Duplicate Stop is naturally idempotent: an already annotated row is not
    // rewritten. The close is only candidate evidence because Pain-channel
    // settlement is a separate authorized lifecycle input in E0.
    // Idempotence is semantic, not merely final-value-equivalent: once the
    // candidate close annotation exists (or a stronger close state/evidence
    // already exists), a duplicate Stop must not even rewrite updated_at.
    const result = db.prepare(`UPDATE observation_opportunities SET
      close_state = CASE WHEN close_state = 'OPEN' THEN 'INDETERMINATE' ELSE close_state END,
      close_evidence_kind = COALESCE(close_evidence_kind, ?),
      close_reason = COALESCE(close_reason, 'turn_close_observed_pain_settlement_unproven'),
      updated_at = ? WHERE opportunity_id = ? AND (close_state = 'OPEN' OR close_evidence_kind IS NULL)`).run(input.closeEvidenceKind, at, row.opportunity_id);
    observed += Number(result.changes);
  }
  return { observed };
}
