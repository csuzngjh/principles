import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const forwardFixtureNonce = process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE ?? 'pri1333-e0-fixture-nonce-012345';
process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE = forwardFixtureNonce;
import { applyTrajectorySchemaBase } from '../trajectory-schema.js';
import {
  claimFirstWriterProvenance,
  classifyOpportunityCompleteness,
  invalidateOpportunityAfterProvenanceAnchorLoss,
  invalidateSessionNoPainLabelsAfterPain,
  closeObservationOpportunity,
  deriveOpportunityIdentity,
  linkPainToOpportunity,
  linkToolCallToOpportunity,
  markTurnCloseObserved,
  provenanceFirstEvidenceMissing,
  recomputeOpportunityAfterEvidenceLoss,
  recordObservationOpportunity,
  recordOpportunityGateDecision,
} from '../forward-evidence.js';
import { formatForwardObservationAuthorizationFixture, formatForwardObservationAuthorizationWithCloseRules } from '../forward-observation-scope.js';

function db(): Database.Database {
  const database = new Database(':memory:');
  applyTrajectorySchemaBase(database);
  return database;
}

const complete = {
  hostKind: 'codex',
  sessionId: 's1',
  turnId: 't1',
  toolCallId: 'call-1',
};

function opportunity(database: Database.Database, overrides: Record<string, unknown> = {}) {
  return recordObservationOpportunity(database, {
    ...complete,
    toolName: 'Read',
    params: { file_path: 'a.ts' },
    preReceivedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
}

function row(database: Database.Database, opportunityId: string): Record<string, unknown> {
  return database.prepare('SELECT * FROM observation_opportunities WHERE opportunity_id = ?').get(opportunityId) as Record<string, unknown>;
}

function exactToolCallRow(database: Database.Database, overrides: { outcome?: string; toolCallId?: string; turnId?: string; paramsJson?: string; toolName?: string } = {}): number {
  const info = database.prepare(`INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,tool_use_id,host_kind,turn_id)
    VALUES('s1',?, ?, ?, '2026-01-01T00:00:01Z', ?, 'codex', ?)`).run(
    overrides.toolName ?? 'Read',
    overrides.outcome ?? 'success',
    overrides.paramsJson ?? '{"file_path":"a.ts"}',
    overrides.toolCallId ?? 'call-1',
    overrides.turnId ?? 't1',
  );
  return Number(info.lastInsertRowid);
}

describe('PRI-1333 forward opportunity identity and lifecycle', () => {
  it('derives exact identity for Codex/WorkBuddy and refuses to project unproven OpenClaw Pre identity', () => {
    expect(deriveOpportunityIdentity(complete).status).toBe('complete');
    expect(deriveOpportunityIdentity({ ...complete, hostKind: 'workbuddy' }).status).toBe('complete');
    const openclaw = deriveOpportunityIdentity({ ...complete, hostKind: 'openclaw' });
    expect(openclaw.status).toBe('incomplete');
    expect(openclaw.reason).toMatch(/host_pre_identity_unproven/);
  });

  it('creates one opportunity, redelivers exactly idempotently, and first-writer provenance is first-write-wins', () => {
    const database = db();
    const first = opportunity(database);
    const second = opportunity(database);
    expect(first.inserted).toBe(true);
    expect(second).toMatchObject({ inserted: false, duplicate: true, conflict: false, opportunityId: first.opportunityId });
    expect(database.prepare('SELECT COUNT(*) AS n FROM observation_opportunities').get()).toEqual({ n: 1 });
    const provenance = database.prepare('SELECT * FROM evidence_write_provenance').all();
    expect(provenance).toHaveLength(1);
    expect((provenance[0] as Record<string, unknown>).first_writer_kind).toBe('opportunity_writer');
    database.close();
  });

  it('same native identity with changed input preserves first evidence and records a conflict diagnostic', () => {
    const database = db();
    const first = opportunity(database);
    const conflict = opportunity(database, { params: { file_path: 'different.ts' } });
    expect(conflict).toMatchObject({ inserted: false, duplicate: false, conflict: true });
    const current = row(database, first.opportunityId);
    expect(current.params_json).toContain('a.ts');
    expect(current.conflict_count).toBe(1);
    expect(database.prepare("SELECT COUNT(*) AS n FROM observation_coverage_diagnostics WHERE diagnostic_kind='opportunity_identity_conflict'").get()).toEqual({ n: 1 });
    database.close();
  });

  it('same-event redelivery cannot overwrite the first gate verdict, even when input evidence conflicts', () => {
    const database = db();
    const created = opportunity(database);
    recordOpportunityGateDecision(database, created.opportunityId, { action: 'deny', reason: 'first block', decidedAt: '2026-01-01T00:00:01.000Z' });
    const replay = opportunity(database, { params: { file_path: 'changed.txt' } });
    expect(replay.conflict).toBe(true);
    recordOpportunityGateDecision(database, created.opportunityId, { action: 'allow', reason: 'later allow', decidedAt: '2026-01-01T00:00:02.000Z' });
    expect(row(database, created.opportunityId)).toMatchObject({ pd_action: 'deny', pd_action_reason: 'first block', execution_state: 'not_executed_pd_blocked' });
    expect(database.prepare("SELECT COUNT(*) AS n FROM observation_coverage_diagnostics WHERE diagnostic_kind='gate_decision_conflict'").get()).toEqual({ n: 1 });
    database.close();
  });

  it('missing identity stays incomplete, uses only a PD-local id, and is never exact-linkable', () => {
    const database = db();
    const missing = opportunity(database, { turnId: null, toolCallId: null });
    expect(missing.identityStatus).toBe('incomplete');
    expect(missing.opportunityId).toMatch(/^pd-opp-v1:local:/);
    const linked = linkToolCallToOpportunity(database, { ...complete, turnId: null, toolCallId: null, toolCallRowid: 1, outcome: 'success' });
    expect(linked.status).toBe('incomplete');
    database.close();
  });

  it('multiple calls in one session create independent opportunities', () => {
    const database = db();
    opportunity(database);
    opportunity(database, { toolCallId: 'call-2', params: { file_path: 'b.ts' } });
    expect(database.prepare('SELECT COUNT(*) AS n FROM observation_opportunities').get()).toEqual({ n: 2 });
    database.close();
  });

  it('PD deny retains the opportunity as not_executed_pd_blocked without fabricating execution result', () => {
    const database = db();
    const created = opportunity(database);
    recordOpportunityGateDecision(database, created.opportunityId, { action: 'deny', reason: 'blocked', decidedAt: '2026-01-01T00:00:01.000Z' });
    expect(row(database, created.opportunityId)).toMatchObject({ pd_action: 'deny', execution_state: 'not_executed_pd_blocked', execution_result: 'unknown' });
    database.close();
  });

  it.each(['success', 'failure'])('exact PostToolUse %s links without inferring behavioral correctness', (outcome) => {
    const database = db();
    const created = opportunity(database);
    const evidenceRowid = exactToolCallRow(database, { outcome });
    const linked = linkToolCallToOpportunity(database, { ...complete, toolCallRowid: evidenceRowid, outcome });
    expect(linked).toMatchObject({ status: 'linked', opportunityId: created.opportunityId });
    expect(row(database, created.opportunityId)).toMatchObject({ execution_state: 'executed', execution_result: outcome, correlation_status: 'linked_exact', behavior_classification: 'UNEVALUATED' });
    database.close();
  });

  it('orphan and conflicting same-key Post evidence remain diagnostics, never guessed links', () => {
    const database = db();
    const created = opportunity(database);
    expect(linkToolCallToOpportunity(database, { ...complete, toolCallId: 'other', toolCallRowid: 1, outcome: 'success' }).status).toBe('orphan');
    const firstRowid = exactToolCallRow(database);
    expect(linkToolCallToOpportunity(database, { ...complete, toolCallRowid: firstRowid, outcome: 'success' }).status).toBe('linked');
    const secondRowid = exactToolCallRow(database);
    expect(linkToolCallToOpportunity(database, { ...complete, toolCallRowid: secondRowid, outcome: 'success' }).status).toBe('conflict');
    expect(row(database, created.opportunityId).tool_call_rowid).toBe(null);
    expect(database.prepare("SELECT COUNT(*) AS n FROM observation_coverage_diagnostics WHERE diagnostic_kind IN ('orphan_post_tool_call','conflicting_same_key_post')").get()).toEqual({ n: 2 });
    database.close();
  });

  it('even exact host close evidence cannot yield NO_PAIN_SIGNAL in E0 without an Owner-approved close rule', () => {
    const database = db();
    const created = opportunity(database);
    const closed = closeObservationOpportunity(database, { ...complete, closeEvidenceKind: 'host_close_exact' });
    expect(closed.status).toBe('indeterminate');
    expect(row(database, created.opportunityId)).toMatchObject({ close_state: 'INDETERMINATE', close_reason: 'no_owner_approved_close_rule', behavior_classification: 'UNEVALUATED' });
    database.close();
  });



  it('a PD requireApproval verdict is gate evidence only and never becomes approval-pending by itself', () => {
    const database = db();
    const created = opportunity(database);
    recordOpportunityGateDecision(database, created.opportunityId, { action: 'requireApproval', reason: 'owner approval required', ruleId: 'r-approval', decidedAt: '2026-01-01T00:00:01.000Z' });
    const saved = row(database, created.opportunityId);
    expect(saved).toMatchObject({ pd_action: 'requireApproval', execution_state: 'unknown' });
    expect(Object.keys(saved).filter((key) => key.includes('approval_pending') || key === 'approval_state')).toEqual([]);
    database.close();
  });

  it('an authorization-bound approved exact close yields only NO_PAIN_SIGNAL and remains idempotent', () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-forward-close-rule-'));
    try {
      fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
      fs.writeFileSync(
        path.join(workspaceDir, '.state', 'forward-observation-authorization.json'),
        formatForwardObservationAuthorizationWithCloseRules({
          workspaceDir,
          nonce: forwardFixtureNonce,
          expiresAt: '2099-01-01T00:00:00.000Z',
          closeRules: [{ ruleId: 'synthetic-close-rule.v1', closeEvidenceKinds: ['host_close_exact'], painSettlement: 'close_boundary' }],
        }),
      );
      const database = db();
      const created = opportunity(database);
      const closed = closeObservationOpportunity(database, {
        ...complete,
        closeEvidenceKind: 'host_close_exact',
        workspaceDir,
        closeRuleId: 'synthetic-close-rule.v1',
        closedAt: '2026-01-01T00:00:10.000Z',
      });
      expect(closed.status).toBe('closed');
      expect(row(database, created.opportunityId)).toMatchObject({
        close_state: 'CLOSED',
        close_evidence_kind: 'host_close_exact',
        close_reason: 'approved_close_rule:synthetic-close-rule.v1',
        behavior_classification: 'NO_PAIN_SIGNAL',
        closed_at: '2026-01-01T00:00:10.000Z',
      });
      expect(row(database, created.opportunityId).behavior_classification).not.toBe('NON_PAIN_CONFIRMED');
      closeObservationOpportunity(database, {
        ...complete,
        closeEvidenceKind: 'host_close_exact',
        workspaceDir,
        closeRuleId: 'synthetic-close-rule.v1',
        closedAt: '2026-01-01T00:00:11.000Z',
      });
      expect(row(database, created.opportunityId).closed_at).toBe('2026-01-01T00:00:10.000Z');

      const candidate = opportunity(database, { toolCallId: 'call-candidate-close' });
      expect(closeObservationOpportunity(database, {
        ...complete,
        toolCallId: 'call-candidate-close',
        closeEvidenceKind: 'codex_stop_candidate',
        workspaceDir,
        closeRuleId: 'synthetic-close-rule.v1',
      }).status).toBe('indeterminate');
      expect(row(database, candidate.opportunityId)).toMatchObject({ close_state: 'INDETERMINATE', behavior_classification: 'UNEVALUATED' });
      database.close();
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('an unapproved or wrong-workspace close rule cannot emit NO_PAIN_SIGNAL', () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-forward-close-rule-negative-'));
    try {
      fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
      fs.writeFileSync(
        path.join(workspaceDir, '.state', 'forward-observation-authorization.json'),
        formatForwardObservationAuthorizationFixture(workspaceDir, forwardFixtureNonce, '2099-01-01T00:00:00.000Z'),
      );
      const database = db();
      const created = opportunity(database);
      expect(closeObservationOpportunity(database, {
        ...complete,
        closeEvidenceKind: 'host_close_exact',
        workspaceDir,
        closeRuleId: 'synthetic-close-rule.v1',
      }).status).toBe('indeterminate');
      expect(row(database, created.opportunityId)).toMatchObject({ close_state: 'INDETERMINATE', behavior_classification: 'UNEVALUATED' });
      database.close();
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('a close-rule authorization valid in its bound workspace is rejected when copied to another workspace', () => {
    const boundWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-forward-close-bound-'));
    const copiedWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-forward-close-copied-'));
    try {
      fs.mkdirSync(path.join(boundWorkspace, '.state'), { recursive: true });
      fs.mkdirSync(path.join(copiedWorkspace, '.state'), { recursive: true });
      const authorization = formatForwardObservationAuthorizationWithCloseRules({
        workspaceDir: boundWorkspace,
        nonce: forwardFixtureNonce,
        expiresAt: '2099-01-01T00:00:00.000Z',
        closeRules: [{ ruleId: 'synthetic-close-rule.v1', closeEvidenceKinds: ['host_close_exact'], painSettlement: 'close_boundary' }],
      });
      fs.writeFileSync(path.join(boundWorkspace, '.state', 'forward-observation-authorization.json'), authorization);
      fs.writeFileSync(path.join(copiedWorkspace, '.state', 'forward-observation-authorization.json'), authorization);

      const database = db();
      const bound = opportunity(database);
      expect(closeObservationOpportunity(database, {
        ...complete,
        closeEvidenceKind: 'host_close_exact',
        workspaceDir: boundWorkspace,
        closeRuleId: 'synthetic-close-rule.v1',
      }).status).toBe('closed');
      expect(row(database, bound.opportunityId)).toMatchObject({ close_state: 'CLOSED', behavior_classification: 'NO_PAIN_SIGNAL' });

      const copied = opportunity(database, { toolCallId: 'call-copied-authorization' });
      expect(closeObservationOpportunity(database, {
        ...complete,
        toolCallId: 'call-copied-authorization',
        closeEvidenceKind: 'host_close_exact',
        workspaceDir: copiedWorkspace,
        closeRuleId: 'synthetic-close-rule.v1',
      }).status).toBe('indeterminate');
      expect(row(database, copied.opportunityId)).toMatchObject({ close_state: 'INDETERMINATE', behavior_classification: 'UNEVALUATED' });
      database.close();
    } finally {
      fs.rmSync(boundWorkspace, { recursive: true, force: true });
      fs.rmSync(copiedWorkspace, { recursive: true, force: true });
    }
  });

  it('unbound close or unsettled Pain channel remains INDETERMINATE', () => {
    const database = db();
    const a = opportunity(database);
    expect(closeObservationOpportunity(database, { ...complete, closeEvidenceKind: 'codex_stop_candidate' }).status).toBe('indeterminate');
    expect(row(database, a.opportunityId).close_state).toBe('INDETERMINATE');
    const b = opportunity(database, { toolCallId: 'call-2' });
    expect(closeObservationOpportunity(database, { ...complete, toolCallId: 'call-2', closeEvidenceKind: 'host_close_exact' }).status).toBe('indeterminate');
    expect(row(database, b.opportunityId).close_reason).toBe('no_owner_approved_close_rule');
    database.close();
  });

  it('candidate or unapproved close evidence cannot emit NO_PAIN_SIGNAL even with exact-binding flags', () => {
    const database = db();
    const created = opportunity(database);
    expect(closeObservationOpportunity(database, { ...complete, closeEvidenceKind: 'codex_stop_candidate' }).status).toBe('indeterminate');
    expect(row(database, created.opportunityId)).toMatchObject({ close_state: 'INDETERMINATE', close_reason: 'candidate_close_not_reliable', behavior_classification: 'UNEVALUATED' });
    database.close();
  });

  it('contradictory or withdrawn Post evidence cannot become linked_exact', () => {
    const database = db();
    const created = opportunity(database);
    const wrongToolRowid = exactToolCallRow(database);
    const wrongTool = linkToolCallToOpportunity(database, { ...complete, toolCallRowid: wrongToolRowid, outcome: 'success', toolName: 'different_tool' });
    expect(wrongTool.status).toBe('conflict');
    expect(row(database, created.opportunityId)).toMatchObject({ execution_state: 'unknown', correlation_status: 'ambiguous', tool_call_rowid: null });
    const replayedOriginal = linkToolCallToOpportunity(database, { ...complete, toolCallRowid: wrongToolRowid, outcome: 'success' });
    expect(replayedOriginal.status).toBe('conflict');
    expect(row(database, created.opportunityId)).toMatchObject({ correlation_status: 'ambiguous', tool_call_rowid: null });

    const denied = opportunity(database, { toolCallId: 'call-denied' });
    recordOpportunityGateDecision(database, denied.opportunityId, { action: 'deny', reason: 'blocked', decidedAt: '2026-01-01T00:00:01.000Z' });
    const deniedRowid = exactToolCallRow(database, { toolCallId: 'call-denied' });
    const deniedPost = linkToolCallToOpportunity(database, { ...complete, toolCallId: 'call-denied', toolCallRowid: deniedRowid, outcome: 'success' });
    expect(deniedPost.status).toBe('conflict');
    expect(row(database, denied.opportunityId)).toMatchObject({ execution_state: 'not_executed_pd_blocked', correlation_status: 'unmatched', tool_call_rowid: null });

    const withdrawn = opportunity(database, { toolCallId: 'call-withdrawn' });
    const linkedRowid = exactToolCallRow(database, { toolCallId: 'call-withdrawn' });
    const linked = linkToolCallToOpportunity(database, { ...complete, toolCallId: 'call-withdrawn', toolCallRowid: linkedRowid, outcome: 'success' });
    expect(linked.status).toBe('linked');
    recomputeOpportunityAfterEvidenceLoss(database, withdrawn.opportunityId, 'test_withdrawal');
    const relinked = linkToolCallToOpportunity(database, { ...complete, toolCallId: 'call-withdrawn', toolCallRowid: linkedRowid, outcome: 'success' });
    expect(relinked.status).toBe('conflict');
    expect(row(database, withdrawn.opportunityId)).toMatchObject({ correlation_status: 'evidence_withdrawn', invalid_reason: 'test_withdrawal', tool_call_rowid: null });
    database.close();
  });




  it('prior same-session evidence prevents a later first-writer claim from masquerading as inception coverage', () => {
    const database = db();
    database.prepare("INSERT INTO sessions(session_id,started_at,updated_at) VALUES('s1','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')").run();
    const prior = database.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,host_kind) VALUES('s1','write_file','success','{}','2026-01-01T00:00:00Z','codex')").run();
    const later = database.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,host_kind) VALUES('s1','write_file','success','{}','2026-01-01T00:01:00Z','codex')").run();
    expect(claimFirstWriterProvenance(database, {
      hostKind: 'codex', sessionId: 's1', writerKind: 'verified_outcome_ingestion', evidenceTable: 'tool_calls', evidenceRowid: Number(later.lastInsertRowid), inceptionStatus: 'OBSERVED_FROM_INCEPTION', writeTime: '2026-01-01T00:01:00.000Z',
    })).toBe('claimed');
    const provenance = database.prepare('SELECT * FROM evidence_write_provenance').get() as Record<string, unknown>;
    expect(provenance).toMatchObject({
      first_evidence_rowid: Number(later.lastInsertRowid),
      inception_status: 'UNKNOWN',
    });
    expect(Number(provenance.first_evidence_rowid)).not.toBe(Number(prior.lastInsertRowid));
    database.close();
  });


  it('resumed, mid-session, and first-write-failure-then-success cases keep inception UNKNOWN while preserving earliest observed write', () => {
    const database = db();
    database.prepare("INSERT INTO sessions(session_id,started_at,updated_at) VALUES('s-resumed','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')").run();
    const first = database.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,host_kind) VALUES('s-resumed','write_file','success','{}','2026-01-01T00:00:00Z','codex')").run();
    expect(claimFirstWriterProvenance(database, {
      hostKind: 'codex', sessionId: 's-resumed', writerKind: 'live_tool_call', evidenceTable: 'tool_calls', evidenceRowid: Number(first.lastInsertRowid), inceptionStatus: 'OBSERVED_FROM_INCEPTION', writeTime: '2026-01-01T00:00:00.000Z',
    })).toBe('claimed');
    expect(database.prepare('SELECT inception_status, earliest_observed_write FROM evidence_write_provenance WHERE session_id = ?').get('s-resumed')).toEqual({
      inception_status: 'UNKNOWN', earliest_observed_write: '2026-01-01T00:00:00.000Z',
    });

    const failing = db();
    failing.prepare("CREATE TRIGGER fail_first_provenance BEFORE INSERT ON evidence_write_provenance BEGIN SELECT RAISE(ABORT, 'injected first write failure'); END").run();
    expect(() => claimFirstWriterProvenance(failing, {
      hostKind: 'codex', sessionId: 's-failure', writerKind: 'live_tool_call', evidenceTable: 'tool_calls', evidenceRowid: 1, writeTime: '2026-01-01T00:00:00.000Z',
    })).toThrow('injected first write failure');
    failing.prepare('DROP TRIGGER fail_first_provenance').run();
    expect(claimFirstWriterProvenance(failing, {
      hostKind: 'codex', sessionId: 's-failure', writerKind: 'live_tool_call', evidenceTable: 'tool_calls', evidenceRowid: 1, writeTime: '2026-01-01T00:00:02.000Z',
    })).toBe('claimed');
    expect(failing.prepare('SELECT inception_status, earliest_observed_write FROM evidence_write_provenance WHERE session_id = ?').get('s-failure')).toEqual({
      inception_status: 'UNKNOWN', earliest_observed_write: '2026-01-01T00:00:02.000Z',
    });
    database.close();
    failing.close();
  });

  it('two SQLite writers racing for first-writer provenance serialize to exactly one durable claim', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-forward-race-'));
    try {
      const file = path.join(dir, 'trajectory.db');
      const setup = new Database(file);
      applyTrajectorySchemaBase(setup);
      setup.prepare("INSERT INTO sessions(session_id,started_at,updated_at) VALUES('s1','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')").run();
      const firstEvidence = setup.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at) VALUES('s1','write_file','success','{}','2026-01-01T00:00:00Z')").run();
      const secondEvidence = setup.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at) VALUES('s1','write_file','success','{}','2026-01-01T00:00:01Z')").run();
      setup.close();
      const first = new Database(file);
      const second = new Database(file);
      second.pragma('busy_timeout = 0');
      try {
        first.exec('BEGIN IMMEDIATE');
        expect(claimFirstWriterProvenance(first, {
          hostKind: 'codex', sessionId: 's1', writerKind: 'live_tool_call', evidenceTable: 'tool_calls', evidenceRowid: Number(firstEvidence.lastInsertRowid), writeTime: '2026-01-01T00:00:00.000Z',
        })).toBe('claimed');
        expect(() => second.exec('BEGIN IMMEDIATE')).toThrow();
        first.exec('COMMIT');
        expect(claimFirstWriterProvenance(second, {
          hostKind: 'codex', sessionId: 's1', writerKind: 'verified_outcome_ingestion', evidenceTable: 'tool_calls', evidenceRowid: Number(secondEvidence.lastInsertRowid), writeTime: '2026-01-01T00:00:01.000Z',
        })).toBe('existing');
        const rows = second.prepare('SELECT * FROM evidence_write_provenance').all() as Record<string, unknown>[];
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ first_writer_kind: 'live_tool_call', first_evidence_rowid: Number(firstEvidence.lastInsertRowid) });
      } finally {
        try { if (first.inTransaction) first.exec('ROLLBACK'); } catch { /* cleanup */ }
        first.close(); second.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a later same-key sibling invalidates an already-created exact link instead of leaving stale execution evidence', () => {
    const database = db();
    const created = opportunity(database, { toolName: 'write_file', params: {} });
    database.prepare("INSERT INTO sessions(session_id,started_at,updated_at) VALUES('s1','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')").run();
    const first = database.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,tool_use_id,host_kind,turn_id) VALUES('s1','write_file','success','{}','2026-01-01T00:00:01Z','call-1','codex','t1')").run();
    expect(linkToolCallToOpportunity(database, { ...complete, toolCallRowid: Number(first.lastInsertRowid), outcome: 'success' }).status).toBe('linked');
    expect(row(database, created.opportunityId)).toMatchObject({ correlation_status: 'linked_exact', execution_state: 'executed' });

    const sibling = database.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,tool_use_id,host_kind,turn_id) VALUES('s1','write_file','failure','{}','2026-01-01T00:00:02Z','call-1','codex','t1')").run();
    expect(linkToolCallToOpportunity(database, { ...complete, toolCallRowid: Number(sibling.lastInsertRowid), outcome: 'failure' }).status).toBe('conflict');
    expect(row(database, created.opportunityId)).toMatchObject({
      correlation_status: 'ambiguous',
      execution_state: 'unknown',
      execution_result: 'unknown',
      tool_call_rowid: null,
      invalid_reason: 'conflicting_same_key_post',
    });
    database.close();
  });

  it('late exact Pain invalidates an earlier no-pain signal; duplicate Stop observation is idempotent', () => {
    const database = db();
    const created = opportunity(database);
    database.prepare("UPDATE observation_opportunities SET behavior_classification='NO_PAIN_SIGNAL', close_state='CLOSED' WHERE opportunity_id=?").run(created.opportunityId);
    database.prepare("INSERT INTO sessions(session_id,started_at,updated_at) VALUES('s1','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')").run();
    database.prepare("INSERT INTO pain_events(session_id,source,score,created_at) VALUES('s1','test',1,'2026-01-01T00:00:01Z')").run();
    expect(linkPainToOpportunity(database, { ...complete, painReference: 'pain_events:1' }).status).toBe('linked');
    expect(row(database, created.opportunityId)).toMatchObject({ behavior_classification: 'INVALIDATED', invalid_reason: 'late_exact_pain_invalidates_prior_no_pain' });
    const stopOpportunity = opportunity(database, { toolCallId: 'call-stop' });
    const first = markTurnCloseObserved(database, { hostKind: 'codex', sessionId: 's1', turnId: 't1', closeEvidenceKind: 'codex_stop_candidate', observedAt: '2026-01-01T00:00:02.000Z' });
    const firstUpdatedAt = row(database, stopOpportunity.opportunityId).updated_at;
    const second = markTurnCloseObserved(database, { hostKind: 'codex', sessionId: 's1', turnId: 't1', closeEvidenceKind: 'codex_stop_candidate', observedAt: '2026-01-01T00:00:03.000Z' });
    expect(first.observed).toBeGreaterThanOrEqual(1);
    expect(second.observed).toBe(0);
    expect(row(database, stopOpportunity.opportunityId).updated_at).toBe(firstUpdatedAt);
    database.close();
  });

  it('completeness classes distinguish non-analyzable, candidate, linked incomplete, and structurally complete evidence', () => {
    const database = db();
    const created = opportunity(database);
    expect(classifyOpportunityCompleteness(row(database, created.opportunityId))).toBe('non_analyzable_event');
    linkToolCallToOpportunity(database, { ...complete, toolCallRowid: exactToolCallRow(database), outcome: 'success' });
    expect(classifyOpportunityCompleteness(row(database, created.opportunityId))).toBe('candidate_signal');
    closeObservationOpportunity(database, { ...complete, closeEvidenceKind: 'host_close_exact' });
    expect(classifyOpportunityCompleteness(row(database, created.opportunityId))).toBe('candidate_signal');
    database.close();
  });

  it('first-writer provenance cannot be overwritten and detects loss of referenced evidence', () => {
    const database = db();
    database.prepare("INSERT INTO sessions(session_id,started_at,updated_at) VALUES('s1','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')").run();
    const info = database.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at) VALUES('s1','Read','success','{}','2026-01-01T00:00:00Z')").run();
    expect(claimFirstWriterProvenance(database, { hostKind: 'codex', sessionId: 's1', writerKind: 'live_tool_call', evidenceTable: 'tool_calls', evidenceRowid: Number(info.lastInsertRowid) })).toBe('claimed');
    expect(claimFirstWriterProvenance(database, { hostKind: 'codex', sessionId: 's1', writerKind: 'verified_outcome_ingestion', evidenceTable: 'tool_calls', evidenceRowid: Number(info.lastInsertRowid) })).toBe('existing');
    expect(database.prepare('SELECT first_writer_kind FROM evidence_write_provenance').get()).toEqual({ first_writer_kind: 'live_tool_call' });
    expect(provenanceFirstEvidenceMissing(database, 'codex', 's1')).toBe(false);
    database.prepare('DELETE FROM tool_calls WHERE id = ?').run(Number(info.lastInsertRowid));
    expect(provenanceFirstEvidenceMissing(database, 'codex', 's1')).toBe(true);
    database.close();
  });

  it('production late-Pain invalidation clears cached no-pain labels in the same host session', () => {
    const database = db();
    const created = opportunity(database);
    linkToolCallToOpportunity(database, { ...complete, toolCallRowid: exactToolCallRow(database), outcome: 'success' });
    database.prepare("UPDATE observation_opportunities SET behavior_classification='NO_PAIN_SIGNAL', close_state='CLOSED' WHERE opportunity_id=?").run(created.opportunityId);
    expect(invalidateSessionNoPainLabelsAfterPain(database, { hostKind: 'codex', sessionId: 's1' })).toEqual({ invalidated: 1 });
    expect(row(database, created.opportunityId)).toMatchObject({ behavior_classification: 'INVALIDATED', invalid_reason: 'late_pain_invalidates_session_no_pain_label', close_state: 'INDETERMINATE' });
    expect(invalidateSessionNoPainLabelsAfterPain(database, { hostKind: 'codex', sessionId: 's1' })).toEqual({ invalidated: 0 });
    database.close();
  });

  it('opportunity evidence and its first-writer claim roll back atomically when the claim write fails', () => {
    const database = db();
    database.exec("CREATE TRIGGER fail_forward_provenance BEFORE INSERT ON evidence_write_provenance BEGIN SELECT raise(abort,'forced provenance failure'); END");
    expect(() => opportunity(database)).toThrow('forced provenance failure');
    expect(database.prepare('SELECT COUNT(*) AS n FROM observation_opportunities').get()).toEqual({ n: 0 });
    expect(database.prepare('SELECT COUNT(*) AS n FROM evidence_write_provenance').get()).toEqual({ n: 0 });
    database.exec('DROP TRIGGER fail_forward_provenance');
    const retried = opportunity(database);
    expect(retried.inserted).toBe(true);
    expect(database.prepare('SELECT COUNT(*) AS n FROM observation_opportunities').get()).toEqual({ n: 1 });
    expect(database.prepare('SELECT COUNT(*) AS n FROM evidence_write_provenance').get()).toEqual({ n: 1 });
    database.close();
  });

  it('evidence withdrawal invalidates stale no-pain labels and unlinks the opportunity shell', () => {
    const database = db();
    const created = opportunity(database);
    linkToolCallToOpportunity(database, { ...complete, toolCallRowid: exactToolCallRow(database), outcome: 'success' });
    database.prepare("UPDATE observation_opportunities SET behavior_classification='NO_PAIN_SIGNAL', close_state='CLOSED' WHERE opportunity_id=?").run(created.opportunityId);
    recomputeOpportunityAfterEvidenceLoss(database, created.opportunityId, 'retention_deleted_linked_tool_call');
    expect(row(database, created.opportunityId)).toMatchObject({ behavior_classification: 'INVALIDATED', invalid_reason: 'retention_deleted_linked_tool_call', correlation_status: 'evidence_withdrawn', tool_call_rowid: null, close_state: 'INDETERMINATE' });
    database.close();
  });

  it('same logical params with different object key order redeliver as duplicates rather than conflicts', () => {
    const database = db();
    const first = opportunity(database, { params: { alpha: 1, beta: { x: 1, y: 2 } } });
    const second = opportunity(database, { params: { beta: { y: 2, x: 1 }, alpha: 1 } });
    expect(second).toMatchObject({ inserted: false, duplicate: true, conflict: false, opportunityId: first.opportunityId });
    expect(row(database, first.opportunityId).conflict_count).toBe(0);
    database.close();
  });

  it('cross-session or cross-host Pain references are not exact-linkable to an opportunity', () => {
    const database = db();
    const created = opportunity(database);
    database.prepare("INSERT INTO pain_events(session_id,source,score,host_kind,created_at) VALUES('s2','test',1,'codex','2026-01-01T00:00:01Z')").run();
    const painRow: unknown = database.prepare('SELECT id FROM pain_events').get();
    const painId = Number(typeof painRow === 'object' && painRow !== null ? Object.getOwnPropertyDescriptor(painRow, 'id')?.value : undefined);
    expect(linkPainToOpportunity(database, { ...complete, painReference: `pain_events:${painId}` }).status).toBe('not_linkable');
    expect(row(database, created.opportunityId).pain_state).toBe('none_observed');
    database.close();
  });

  it('a durable same-session Pain prevents an approved close from emitting NO_PAIN_SIGNAL', () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-forward-close-pain-first-'));
    try {
      fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
      fs.writeFileSync(
        path.join(workspaceDir, '.state', 'forward-observation-authorization.json'),
        formatForwardObservationAuthorizationWithCloseRules({
          workspaceDir,
          nonce: forwardFixtureNonce,
          expiresAt: '2099-01-01T00:00:00.000Z',
          closeRules: [{ ruleId: 'synthetic-close-rule.v1', closeEvidenceKinds: ['host_close_exact'], painSettlement: 'close_boundary' }],
        }),
      );
      const database = db();
      const created = opportunity(database);
      database.prepare("INSERT INTO pain_events(session_id,source,score,host_kind,created_at) VALUES('s1','test',1,'codex','2026-01-01T00:00:01Z')").run();
      expect(closeObservationOpportunity(database, {
        ...complete,
        closeEvidenceKind: 'host_close_exact',
        workspaceDir,
        closeRuleId: 'synthetic-close-rule.v1',
      }).status).toBe('closed');
      expect(row(database, created.opportunityId)).toMatchObject({ close_state: 'CLOSED', behavior_classification: 'UNEVALUATED' });
      database.close();
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('invalidated or provenance-anchor-withdrawn rows are not analyzable even if exact evidence remains', () => {
    const database = db();
    const created = opportunity(database);
    const toolRowid = exactToolCallRow(database);
    expect(linkToolCallToOpportunity(database, { ...complete, toolCallRowid: toolRowid, outcome: 'success' }).status).toBe('linked');
    invalidateOpportunityAfterProvenanceAnchorLoss(database, created.opportunityId);
    expect(row(database, created.opportunityId)).toMatchObject({
      invalid_reason: 'retention_deleted_provenance_anchor',
      correlation_status: 'linked_exact',
      tool_call_rowid: toolRowid,
    });
    expect(classifyOpportunityCompleteness(row(database, created.opportunityId))).toBe('non_analyzable_event');
    database.prepare("UPDATE observation_opportunities SET behavior_classification='INVALIDATED', invalid_reason='late_pain_invalidates_session_no_pain_label' WHERE opportunity_id=?").run(created.opportunityId);
    expect(classifyOpportunityCompleteness(row(database, created.opportunityId))).toBe('non_analyzable_event');
    database.close();
  });
});
