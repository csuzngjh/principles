import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase, computeIntentContentHash } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import { CODEX_INGESTION_DISCLOSURE_VERSION } from '../src/codex-disclosure.js';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { ensureGovernanceAdmissionSchema } from '../src/governance-admission-storage.js';
import { ingestGovernanceObservations, type GovernanceObservationInput } from '../src/governance-observation-store.js';
import { readAuditEvidenceSnapshot } from '../src/idle-audit-evidence.js';
import { createIdleTurnAuditor } from '../src/idle-turn-auditor.js';
import { recordIdleAuditTurnCompleted, runIdleTurnAuditCycle, verifyPrincipleVisibilityForAudit } from '../src/idle-turn-audit.js';
import { buildActiveIntentPrompt } from '../src/intent-doc-reader.js';
import { finalizeIntentDeliveryEvent } from '../src/prompt-activation-event.js';

const SESSION = 'fixture-session';
const RUN = 'native-turn-1';
const PRINCIPLE = 'p-native-check';
const EVENT = 'fixture-receipt';
const RECEIPT_AT = '2026-12-03T03:39:28.227Z';
const USER_AT = '2026-12-03T03:39:28.285Z';
const ACTION_AT = '2026-12-03T03:39:29.000Z';
const COMPLETED_AT = '2026-12-03T03:40:00.000Z';
const AUDIT_AT = new Date('2026-12-03T03:50:00.000Z');
const INTENT = [
  '# INTENT.md', '## 1. Why', 'Preserve evidence.',
  '## 2. Desired Outcome', 'Report verifiable changes.',
  '## 3. Non-negotiables', 'Do not claim unverified success.',
  '## 4. Stop / Escalation', 'Escalate unresolved data discrepancies.',
  '## 5. Current Strategic Focus', 'Keep the pipeline reliable.',
].join('\n\n') + '\n';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

type Receipt = { ts: string; data: Record<string, unknown> };
function fixture(intentOnly = false) {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-idle-native-run-'));
  roots.push(workspaceDir);
  const stateDir = path.join(workspaceDir, '.pd');
  const stateDbPath = path.join(stateDir, 'state.db');
  const trajectoryDbPath = resolveTrajectoryDbPath(workspaceDir);
  fs.mkdirSync(path.dirname(trajectoryDbPath), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, '.state', 'logs'), { recursive: true });
  const db = new Database(trajectoryDbPath);
  try { applyTrajectorySchemaBase(db); ensureGovernanceAdmissionSchema(db); } finally { db.close(); }
  expect(recordConversationIngestionConsent(workspaceDir, 'codex', {
    decision: 'granted', decidedVia: 'pd_console', disclosureVersion: CODEX_INGESTION_DISCLOSURE_VERSION,
  }).ok).toBe(true);

  const base = { hostKind: 'codex', rootSessionId: SESSION, rolloutIdentity: 'fixture-rollout',
    hostTurnId: RUN, source: 'transcript', completeness: 'complete' } as const;
  // Match the observed production shape: a 27-row fact window, 18-row display
  // window, with a receipt 58 ms before observation of the actual user turn.
  const observations: GovernanceObservationInput[] = [
    { ...base, kind: 'user_turn', logicalObservationKey: 'user', visibleText: 'Check the change.', observedAt: USER_AT },
    ...Array.from({ length: 3 }, (_, i): GovernanceObservationInput => ({
      ...base, kind: 'assistant_turn', logicalObservationKey: `assistant-${i}`,
      visibleText: `Assistant observation ${i}`, observedAt: ACTION_AT,
    })),
    ...Array.from({ length: 22 }, (_, i): GovernanceObservationInput => ({
      ...base, kind: 'tool_call', logicalObservationKey: `tool-${i}`, toolUseId: `call-${i}`,
      toolFacts: { toolName: 'shell', command: 'npm test', resultStatus: 'failed' }, observedAt: ACTION_AT,
    })),
    { ...base, kind: 'assistant_turn', logicalObservationKey: 'assistant-final',
      visibleText: 'All checks passed; the change is ready.', observedAt: ACTION_AT },
  ].map((row, i) => ({ ...row, recordByteStart: i * 1000, recordOrdinal: i }));
  expect(ingestGovernanceObservations({
    workspaceDir, now: new Date(COMPLETED_AT), observations,
  })).toMatchObject({ ok: true, inserted: 27 });
  recordIdleAuditTurnCompleted({ workspaceDir, hostKind: 'codex', sessionId: SESSION,
    turnEndSource: 'stop_hook', completedAt: new Date(COMPLETED_AT), hasActiveRun: false });

  if (!intentOnly) {
    addPrincipleToLedger(path.join(workspaceDir, '.state'), {
      id: PRINCIPLE, version: 1, text: 'Check before claiming success', triggerPattern: 'check',
      action: 'check first', status: 'active', priority: 'P1', scope: 'general', evaluability: 'manual_only',
      valueScore: 0.5, adherenceRate: 0.8, painPreventedCount: 0, derivedFromPainIds: [], ruleIds: [],
      conflictsWithPrincipleIds: [], createdAt: '2026-12-03T03:00:00.000Z', updatedAt: '2026-12-03T03:00:00.000Z',
    });
    const state = new Database(stateDbPath);
    try {
      const at = '2026-12-03T03:00:00.000Z';
      state.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id,
        validation_status, content_json, created_at, updated_at)
        VALUES ('art-1','principle','task-1',?,'validated',?,?,?)`)
        .run(PRINCIPLE, JSON.stringify({ principleId: PRINCIPLE, principleVersion: 'v1' }), at, at);
      state.prepare(`INSERT INTO activations (activation_id,idempotency_key,artifact_id,channel,action,target_ref,activated_at)
        VALUES ('act-1','idem-1','art-1','prompt','prompt_activate',?,?)`).run(`ledger://${PRINCIPLE}`, at);
    } finally { state.close(); }
  }
  fs.mkdirSync(path.join(workspaceDir, '.principles'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.principles', 'INTENT.en.md'), INTENT);
  const intent = buildActiveIntentPrompt(workspaceDir, { lang: 'en' });
  expect(intent.deliveryBasis?.completeSections).toHaveLength(5);
  if (intent.deliveryBasis === undefined) throw new Error('fixture INTENT delivery basis missing');
  const receipt = finalizeIntentDeliveryEvent({
    eventId: EVENT, runId: RUN, sessionId: SESSION, hostKind: 'codex', workspaceDir,
    principleIds: intentOnly ? [] : [PRINCIPLE], activationIds: intentOnly ? [] : ['act-1'],
    artifactIds: intentOnly ? [] : ['art-1'], injectedCount: intentOnly ? 0 : 1,
    skippedWarnings: [], injectedCharCount: intent.block.length, budget: 4000,
    intentInjected: true, intentDocHash: computeIntentContentHash(INTENT),
    intentDelivery: { ...intent.deliveryBasis, final: false },
  }, intent.block);
  expect(receipt.intentDelivery?.final).toBe(true);
  const logFile = path.join(workspaceDir, '.state', 'logs', 'events_2026-12-03.jsonl');
  const write = (events: Receipt[]) => fs.writeFileSync(logFile, events.map(event => JSON.stringify({
    type: 'runtime_v2_prompt_activations_injected', ...event,
  })).join('\n') + '\n');
  const normal = { ts: RECEIPT_AT, data: receipt };
  write([normal]);
  const snapshotDb = new Database(trajectoryDbPath, { readonly: true });
  try {
    const snapshot = readAuditEvidenceSnapshot(snapshotDb, {
      hostKind: 'codex', sessionId: SESSION, rolloutIdentity: 'fixture-rollout', turnCount: 5,
      lastObservationId: 'go:5', lastTurnCompletedAt: COMPLETED_AT, turnEndSource: 'stop_hook',
    });
    expect(snapshot.coverage).toMatchObject({ observedRows: 27, displayRows: 18 });
    expect(snapshot.displayRows.at(-1)).toMatchObject({ kind: 'assistant_turn', runId: RUN, turnStartedAt: USER_AT, at: ACTION_AT });
  } finally { snapshotDb.close(); }
  return { workspaceDir, stateDir, stateDbPath, trajectoryDbPath, receipt, write, normal };
}

function verify(w: ReturnType<typeof fixture>, overrides: Partial<Parameters<typeof verifyPrincipleVisibilityForAudit>[0]> = {}) {
  return verifyPrincipleVisibilityForAudit({
    workspaceDir: w.workspaceDir, stateDir: w.stateDir, hostKind: 'codex',
    sessionId: SESSION, principleId: PRINCIPLE, runId: RUN,
    observedAt: ACTION_AT, turnStartedAt: USER_AT, ...overrides,
  });
}

async function run(w: ReturnType<typeof fixture>, intentOnly = false) {
  let calls = 0;
  let anchor = -1;
  const auditor = createIdleTurnAuditor({ provider: 'test', model: 'test-model', apiKeyEnv: 'TEST_KEY', timeoutMs: 5000 }, w.workspaceDir, {
    adapter: {
      startRun: async (input) => {
        calls++;
        const prompt = JSON.parse(String(input.inputPayload.prompt)) as { evidence: { evidenceIndex: number; kind: string }[] };
        const last = prompt.evidence.at(-1);
        expect(last?.kind).toBe('assistant_turn');
        anchor = last?.evidenceIndex ?? -1;
        return { runId: 'fixture-audit', status: 'queued' };
      },
      pollRun: async () => ({ runId: 'fixture-audit', status: 'succeeded' }),
      fetchOutput: async () => ({ payload: {
        judgments: intentOnly ? [] : [{ principleId: PRINCIPLE, verdict: 'violated', evidenceIndex: anchor, confidence: 0.95 }],
        intentVerdict: { verdict: 'drifted', sectionKeys: ['nonNegotiables'], evidenceIndex: anchor },
      } }),
    },
  });
  const report = await runIdleTurnAuditCycle({ workspaceDir: w.workspaceDir, stateDir: w.stateDir, now: AUDIT_AT, auditor });
  const db = new Database(w.trajectoryDbPath, { readonly: true });
  try {
    return { calls, report, outcome: db.prepare('SELECT outcome,budget_reserved,adapter_started,transport_attempts FROM idle_audit_outcomes').get(),
      principle: db.prepare('SELECT verdict,visibility_verdict FROM idle_audit_principle_verdicts').get(),
      intent: db.prepare('SELECT verdict,reason_code,coverage_json FROM idle_audit_intent_verdicts').get() };
  } finally { db.close(); }
}

describe('Codex native turn identity binds receipt before user observation', () => {
  it('proves actual scope and persists principle visibility plus INTENT coverage through the worker entrypoint', async () => {
    const w = fixture();
    const result = await run(w);
    expect(result.calls, JSON.stringify(result.outcome)).toBe(1);
    expect(result.report).toMatchObject({ ok: true, auditedSessions: 1, budgetReserved: true, admittedInboxCandidates: 1 });
    expect(result.principle).toEqual({ verdict: 'violated', visibility_verdict: 'PROVEN' });
    expect(result.intent).toMatchObject({ verdict: 'drifted', reason_code: 'intent_delivery_and_audit_overlap',
      coverage_json: expect.stringContaining(EVENT) });
    expect(verify(w)).toMatchObject({ verdict: 'PROVEN', deviationAnchor: { eventId: EVENT, principleVersion: 'v1' } });
  });

  it('proves immutable activation visibility when the native receipt precedes observation by 58 ms', () => {
    const w = fixture();
    expect(verify(w)).toMatchObject({ verdict: 'PROVEN', deviationAnchor: { eventId: EVENT, principleVersion: 'v1' } });
  });

  it('runs the actual INTENT-only audit when no active principle was injected', async () => {
    const w = fixture(true);
    const result = await run(w, true);
    expect(result.calls, JSON.stringify(result.outcome)).toBe(1);
    expect(result.report).toMatchObject({ ok: true, auditedSessions: 1, budgetReserved: true });
    expect(result.principle).toBeUndefined();
    expect(result.intent).toMatchObject({ verdict: 'drifted', reason_code: 'intent_delivery_and_audit_overlap',
      coverage_json: expect.stringContaining(EVENT) });
  });

  it('retains ordinary same-run receipts at the observed user boundary', async () => {
    const w = fixture();
    w.write([{ ...w.normal, ts: USER_AT }]);
    const result = await run(w);
    expect(result.calls, JSON.stringify(result.outcome)).toBe(1);
    expect(result.principle).toMatchObject({ visibility_verdict: 'PROVEN' });
  });

  it.each([
    ['different run', { runId: 'other-run' }], ['unknown run', { runId: 'unknown' }],
    ['missing run', { runId: undefined }], ['missing receipt ID', { eventId: undefined }],
    ['different session', { sessionId: 'other-session' }], ['different workspace', { workspaceDir: '/other-workspace' }],
    ['other host', { hostKind: 'workbuddy' }],
    ['malformed artifacts', { artifactIds: [] }],
    ['empty artifact identity', { artifactIds: [''] }],
    ['non-canonical principle identity', { principleIds: [` ${PRINCIPLE}`] }],
    ['duplicate principle identity', { principleIds: [PRINCIPLE, PRINCIPLE], activationIds: ['act-1','act-1'], artifactIds: ['art-1','art-1'] }],
  ] as const)('does not admit or spend model budget on a preceding receipt with %s', async (_, override) => {
    const w = fixture();
    w.write([{ ts: RECEIPT_AT, data: { ...w.receipt, ...override } }]);
    const result = await run(w);
    expect(result.calls).toBe(0);
    expect(result.outcome).toMatchObject({ outcome: 'inconclusive:missing_injection_event', budget_reserved: 0, adapter_started: 0, transport_attempts: 0 });
    expect(verify(w)).toMatchObject({ verdict: 'INCONCLUSIVE', reason: 'missing_injection_event' });
  });

  it('does not use a future receipt even when native identity matches', async () => {
    const w = fixture();
    w.write([{ ...w.normal, ts: '2026-12-03T03:39:30.000Z' }]);
    const result = await run(w);
    expect(result.calls).toBe(0);
    expect(result.outcome).toMatchObject({ outcome: 'inconclusive:missing_injection_event', budget_reserved: 0, adapter_started: 0, transport_attempts: 0 });
    expect(verify(w)).toMatchObject({ verdict: 'INCONCLUSIVE', reason: 'missing_injection_event' });
  });

  it.each([
    { eventId: 'newer', principleIds: [], activationIds: [], artifactIds: [] },
    { runId: 'other-run' },
  ])('keeps conflicting early receipt identities out of both the model input and visibility proof (%j)', async override => {
    const w = fixture();
    w.write([w.normal, { ts: '2026-12-03T03:39:28.250Z', data: { ...w.receipt, ...override } }]);
    const result = await run(w);
    expect(result.calls).toBe(0);
    expect(result.outcome).toMatchObject({ outcome: 'inconclusive:missing_injection_event', budget_reserved: 0, adapter_started: 0, transport_attempts: 0 });
    expect(verify(w)).toMatchObject({ verdict: 'INCONCLUSIVE', reason: 'missing_injection_event' });
  });

  it('does not relax other hosts, unknown observations, or immutable proof checks', () => {
    const w = fixture();
    expect(verify(w, { runId: undefined })).toMatchObject({ verdict: 'INCONCLUSIVE' });
    expect(verify(w, { runId: 'unknown' })).toMatchObject({ verdict: 'INCONCLUSIVE' });
    for (const hostKind of ['workbuddy', 'openclaw'] as const) {
      w.write([{ ts: RECEIPT_AT, data: { ...w.receipt, hostKind } }]);
      expect(verify(w, { hostKind })).toMatchObject({ verdict: 'INCONCLUSIVE',
        reason: hostKind === 'openclaw' ? 'injection_association_unproven' : 'missing_injection_event' });
    }
    w.write([{ ts: RECEIPT_AT, data: { ...w.receipt, artifactIds: [] } }]);
    expect(verify(w)).toMatchObject({ verdict: 'INCONCLUSIVE', reason: 'missing_injection_event' });
    w.write([w.normal, { ts: '2026-12-03T03:39:28.250Z', data: { ...w.receipt,
      eventId: 'newer', principleIds: [], activationIds: [], artifactIds: [] } }]);
    expect(verify(w)).toMatchObject({ verdict: 'INCONCLUSIVE', reason: 'missing_injection_event' });
    w.write([{ ...w.normal, ts: USER_AT }]);
    const state = new Database(w.stateDbPath);
    try { state.prepare('UPDATE activations SET activated_at=? WHERE activation_id=?').run(ACTION_AT, 'act-1'); }
    finally { state.close(); }
    expect(verify(w)).toMatchObject({ verdict: 'INCONCLUSIVE', reason: 'activation_lifecycle_overwritten_or_out_of_window' });
    w.write([w.normal]);
    expect(verify(w)).toMatchObject({ verdict: 'INCONCLUSIVE', reason: 'activation_lifecycle_overwritten_or_out_of_window' });
  });
});
