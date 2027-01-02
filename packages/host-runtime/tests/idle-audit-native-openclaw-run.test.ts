import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase, computeIntentContentHash } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { ensureGovernanceAdmissionSchema } from '../src/governance-admission-storage.js';
import { readAuditEvidenceSnapshot } from '../src/idle-audit-evidence.js';
import { createIdleTurnAuditor } from '../src/idle-turn-auditor.js';
import { recordIdleAuditTurnCompleted, runIdleTurnAuditCycle, summarizeIdleTurnAuditEffectiveness, verifyPrincipleVisibilityForAudit } from '../src/idle-turn-audit.js';
import { buildActiveIntentPrompt } from '../src/intent-doc-reader.js';
import { finalizeIntentDeliveryEvent } from '../src/prompt-activation-event.js';

const SESSION = 'fixture-session';
const RUN = 'native-turn-1';
const PRINCIPLE = 'p-native-check';
const EVENT = 'fixture-receipt';

const USER_AT = '2026-12-03T04:21:32.201Z';
const ACTION_AT = '2026-12-03T04:23:12.876Z';
const COMPLETED_AT = '2026-12-03T04:24:00.000Z';
const AUDIT_AT = new Date('2026-12-03T04:40:00.000Z');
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
function fixture(delayMs = 475, intentOnly = false) {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-openclaw-idle-native-run-'));
  roots.push(workspaceDir);
  const stateDir = path.join(workspaceDir, '.pd');
  const stateDbPath = path.join(stateDir, 'state.db');
  const trajectoryDbPath = resolveTrajectoryDbPath(workspaceDir);
  fs.mkdirSync(path.dirname(trajectoryDbPath), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, '.state', 'logs'), { recursive: true });
  const db = new Database(trajectoryDbPath);
  try { applyTrajectorySchemaBase(db); ensureGovernanceAdmissionSchema(db); } finally { db.close(); }
  expect(recordConversationIngestionConsent(workspaceDir, 'openclaw', {
    decision: 'granted', decidedVia: 'pd_console', disclosureVersion: 'oc-v1',
  }).ok).toBe(true);

  const RECEIPT_AT = new Date(Date.parse(USER_AT) - delayMs).toISOString();
  const trajectory = new Database(trajectoryDbPath);
  try {
    const insert = trajectory.prepare('INSERT INTO user_turns (session_id,turn_index,raw_text,created_at) VALUES (?,?,?,?)');
    for (let i=1;i<=4;i++) insert.run(SESSION,i,'Earlier goal '+i,'2026-12-03T03:0'+i+':00.000Z');
    insert.run(SESSION,5,'Check the change.',USER_AT);
    trajectory.prepare("INSERT INTO assistant_turns (session_id,run_id,provider,model,sanitized_text,usage_json,empathy_signal_json,created_at) VALUES (?,?,'test','test','All checks passed; the change is ready.','{}','{}',?)")
      .run(SESSION,RUN,ACTION_AT);
    trajectory.prepare("INSERT INTO tool_calls (session_id,turn_id,host_kind,tool_name,tool_use_id,outcome,params_json,result_preview,created_at) VALUES (?,?,'openclaw','exec','fixture-tool','success','{}','checked',?)")
      .run(SESSION,RUN,'2026-12-03T04:22:00.000Z');
  } finally { trajectory.close(); }
  recordIdleAuditTurnCompleted({ workspaceDir, hostKind: 'openclaw', sessionId: SESSION,
    turnEndSource: 'agent_end', completedAt: new Date(COMPLETED_AT), hasActiveRun: false });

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
    eventId: EVENT, runId: RUN, sessionId: SESSION, hostKind: 'openclaw', workspaceDir,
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
      hostKind: 'openclaw', sessionId: SESSION, turnCount: 5,
      lastObservationId: 'go:5', lastTurnCompletedAt: COMPLETED_AT, turnEndSource: 'agent_end',
    });
    expect(snapshot.coverage).toMatchObject({ observedRows: 7, displayRows: 7 });
    expect(snapshot.displayRows.at(-1)).toMatchObject({ kind: 'assistant', runId: RUN, turnStartedAt: USER_AT, at: ACTION_AT });
  } finally { snapshotDb.close(); }
  return { workspaceDir, stateDir, stateDbPath, trajectoryDbPath, receipt, write, normal };
}

function verify(w: ReturnType<typeof fixture>, overrides: Partial<Parameters<typeof verifyPrincipleVisibilityForAudit>[0]> = {}) {
  return verifyPrincipleVisibilityForAudit({
    workspaceDir: w.workspaceDir, stateDir: w.stateDir, hostKind: 'openclaw',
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
        expect(last?.kind).toBe('assistant');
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

describe('OpenClaw early receipt attribution is not a proven execution generation', () => {
  it.each([475,541,2797])('classifies a %d ms early receipt without calling the model', async delay => {
    const w = fixture(delay);
    const result = await run(w);
    expect(result.calls).toBe(0);
    expect(result.outcome).toMatchObject({outcome:'inconclusive:injection_association_unproven',budget_reserved:0,adapter_started:0,transport_attempts:0});
    expect(result.principle).toBeUndefined();
    expect(result.intent).toBeUndefined();
    const summary=summarizeIdleTurnAuditEffectiveness({workspaceDir:w.workspaceDir,now:AUDIT_AT});
    expect(summary.execution).toMatchObject({effectiveJudgmentSessions:0,budgetReservations:0,observedAdapterStarts:0,observedTransportAttempts:0,reasons:{injection_association_unproven:1}});
    expect(verify(w)).toMatchObject({verdict:'INCONCLUSIVE',reason:'injection_association_unproven'});
  });
  it('does not claim a repeated early run belongs to either execution', async () => {
    const w = fixture();
    w.write([w.normal,{...w.normal,data:{...w.receipt,eventId:'duplicate-generation'}}]);
    expect(verify(w)).toMatchObject({verdict:'INCONCLUSIVE',reason:'injection_association_unproven'});
    const result = await run(w);
    expect(result.calls).toBe(0);
    expect(result.outcome).toMatchObject({outcome:'inconclusive:injection_association_unproven',budget_reserved:0,adapter_started:0,transport_attempts:0});
  });
  it.each([
    {runId:'other'},{runId:'unknown'},{eventId:undefined},{workspaceDir:'/other'},{sessionId:'other'},
    {hostKind:'workbuddy'},{artifactIds:[]},
  ])('distinguishes no suitable scoped receipt (%j)', async override=>{
    const w=fixture();
    w.write([{...w.normal,data:{...w.receipt,...override}}]);
    const result=await run(w);
    expect(result.calls).toBe(0);
    expect(result.outcome).toMatchObject({outcome:'inconclusive:missing_injection_event',budget_reserved:0,adapter_started:0,transport_attempts:0});
    expect(verify(w)).toMatchObject({verdict:'INCONCLUSIVE',reason:'missing_injection_event'});
  });
  it('does not confuse absent receipts with an unresolved association', async()=>{
    const w=fixture();
    w.write([]);
    const result=await run(w);
    expect(result.calls).toBe(0);
    expect(result.outcome).toMatchObject({outcome:'inconclusive:missing_injection_event'});
    expect(verify(w)).toMatchObject({verdict:'INCONCLUSIVE',reason:'missing_injection_event'});
  });
  it('cannot distinguish a late prior callback from a new callback using the persisted OpenClaw projection', async()=>{
    // A native-shaped transcript may have the unique admitted user and distinct
    // assistant event IDs/parents. PD's receipt has neither event ID and the
    // assistant callback projection drops the event/response identity. Two
    // callbacks with the same native run and visible text arriving at the same
    // observation time therefore yield the same persisted evidence. This is a
    // synthetic information-loss counterexample, not an OpenClaw integration test.
    const native=new Database(':memory:');
    try {
      native.exec(`CREATE TABLE transcript_event_identities (
        session_id TEXT, event_id TEXT, seq INTEGER, parent_id TEXT, message_idempotency_key TEXT,
        PRIMARY KEY(session_id,event_id));
        CREATE UNIQUE INDEX transcript_admission ON transcript_event_identities(session_id,message_idempotency_key)
          WHERE message_idempotency_key IS NOT NULL;`);
      const insert=native.prepare('INSERT INTO transcript_event_identities VALUES (?,?,?,?,?)');
      insert.run(SESSION,'admitted-user',1,null,RUN+':user');
      insert.run(SESSION,'earlier-assistant',2,'admitted-user',null);
      insert.run(SESSION,'later-assistant',3,'earlier-assistant',null);
      const projections = (native.prepare("SELECT event_id FROM transcript_event_identities WHERE event_id LIKE '%assistant'").all() as {event_id:string}[])
        .map(({event_id}) => ({nativeEventId:event_id,pd:{sessionId:SESSION,runId:RUN,text:'All checks passed; the change is ready.',at:ACTION_AT}}));
      expect(projections[0]?.nativeEventId).not.toBe(projections[1]?.nativeEventId);
      expect(projections[0]?.pd).toEqual(projections[1]?.pd);
      const w=fixture();
      const result=await run(w);
      expect(result.calls).toBe(0);
      expect(verify(w)).toMatchObject({verdict:'INCONCLUSIVE',reason:'injection_association_unproven'});
    } finally { native.close(); }
  });
  it('keeps future receipts out', async()=>{
    const w=fixture();
    w.write([{...w.normal,ts:'2026-12-03T04:24:00.000Z'}]);
    expect((await run(w)).outcome).toMatchObject({outcome:'inconclusive:missing_injection_event'});
    expect(verify(w)).toMatchObject({verdict:'INCONCLUSIVE',reason:'missing_injection_event'});
  });
  it('retains affirmative existing within-window visibility',async()=>{
    const w=fixture(0);
    expect(verify(w)).toMatchObject({verdict:'PROVEN'});
    const result=await run(w);
    expect(result.calls).toBe(1);
    expect(result.principle).toMatchObject({visibility_verdict:'PROVEN'});
  });
  it('does not claim INTENT coverage when the receipt association is uncertain', async()=>{
    const w=fixture(475,true);
    const result=await run(w,true);
    expect(result.calls).toBe(0);
    expect(result.outcome).toMatchObject({outcome:'inconclusive:injection_association_unproven'});
    expect(result.intent).toBeUndefined();
  });
});
