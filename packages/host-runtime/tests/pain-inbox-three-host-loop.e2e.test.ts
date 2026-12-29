import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  ActivationDispatcher, ApprovalCompletionService, PiAiRuntimeAdapter, PrincipleTreeLedgerAdapter,
  PromptWriter, RuntimeStateManager, SqliteActivationStateStore, SqliteApprovalQueueStore, SqliteConnection,
} from '@principles/core/runtime';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST } from '../src/conversation-ingestion/disclosure.js';
import { ingestGovernanceObservations } from '../src/governance-observation-store.js';
import { detectAndAdmitTrajectoryStall } from '../src/trajectory-stall-detector.js';
import { recordIdleAuditTurnCompleted, runIdleTurnAuditCycle } from '../src/idle-turn-audit.js';
import {
  admitOwnerApprovedInboxCandidate, dismissPainInboxCandidate, executeQueuedDiagnosisWithInboxRecovery,
  expireStalePainInboxItems, listPainInboxItems,
} from '../src/pain-inbox.js';
import { runPendingDiagnosticianOnce } from '../src/diagnostician-auto-run.js';
import { dispatchRolloutActivation } from '../src/internalization-consumer-governance.js';
import { buildActivePrinciplePromptContext } from '../src/active-principle-prompt.js';
import {
  MOCK_DISTILLER_OUTPUTS, MOCK_ROOT_CAUSE_OUTPUTS, MOCK_ROUTER_OUTPUTS,
} from '../../principles-core/src/runtime/adapter/split-pipeline-fixtures.js';
import { createGoldenPainWorkspace } from './helpers/golden-pain-workspace.js';

const now = new Date('2026-12-04T10:17:00.000Z');
const observed = '2026-12-04T10:05:00.000Z';
const hosts = ['openclaw', 'codex', 'workbuddy'] as const;
type World = ReturnType<typeof createGoldenPainWorkspace>;

function seedToolStreak(world: World, hostKind: typeof hosts[number]) {
  const { workspaceDir, withTrajectory } = world;
  const rootSessionId = `golden-${hostKind}`;
  const rolloutIdentity = `rollout-${hostKind}`;
  expect(recordConversationIngestionConsent(workspaceDir, hostKind, {
    decision: 'granted', decidedVia: 'pd_console',
    disclosureVersion: CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST[hostKind],
  }).ok).toBe(true);
  for (const ordinal of [1, 2, 3]) {
    const toolUseId = `tu-${hostKind}-${ordinal}`;
    const hostTurnId = `turn-${ordinal}`;
    withTrajectory((db) => db.prepare(
      'INSERT INTO tool_calls (session_id, turn_id, tool_name, outcome, error_type, error_message, params_json, created_at, host_kind, tool_use_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(rootSessionId, hostTurnId, 'edit_file', 'failure', 'patch_failed', 'hunk failed',
      JSON.stringify({ file_path: 'src/golden.ts' }), observed, hostKind, toolUseId));
    if (hostKind !== 'openclaw') {
      expect(ingestGovernanceObservations({
        workspaceDir, now, rollout: { hostKind, rolloutIdentity, rootSessionId },
        observations: [{
          hostKind, rolloutIdentity, rootSessionId, hostTurnId, kind: 'tool_call',
          logicalObservationKey: `${hostKind}|${rolloutIdentity}|${hostTurnId}|tool`,
          recordOrdinal: ordinal, recordByteStart: ordinal * 100, toolUseId, source: 'transcript', completeness: 'complete', observedAt: observed,
        }],
      })).toMatchObject({ ok: true, inserted: 1 });
    }
  }
  const attempt = () => detectAndAdmitTrajectoryStall({ workspaceDir, hostKind, sessionId: rootSessionId, now });
  expect(attempt(), hostKind).toMatchObject({ ok: true, disposition: 'inbox_candidate' });
  expect(attempt()).toMatchObject({ ok: true, disposition: 'already_exists' });
}

/** The only substituted boundary is the network model, never a DB or worker. */
function scriptDiagnostician(sourceRef: string) {
  const requests = new Map<string, string>();
  let rootCauseTaskId = '';
  const evidence = [{ sourceRef, note: 'Repeated actionable tool failure.' }];
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'getCapabilities').mockResolvedValue({
    supportsStructuredJsonOutput: true, supportsToolUse: false, supportsWorkingDirectory: false,
    supportsModelSelection: false, supportsLongRunningSessions: false, supportsCancellation: true,
    supportsArtifactWriteBack: false, supportsConcurrentRuns: false, supportsStreaming: false,
  });
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'healthCheck').mockResolvedValue({
    healthy: true, degraded: false, warnings: [], lastCheckedAt: now.toISOString(),
  });
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'startRun').mockImplementation(async (input) => {
    const taskId = input.taskRef?.taskId;
    if (!taskId || !/diag_(rootcause|distiller|router)/.test(taskId)) throw Error(`Unexpected model task: ${taskId}`);
    const runId = `golden-model-${requests.size + 1}`;
    requests.set(runId, taskId);
    return { runId, runtimeKind: 'pi-ai', startedAt: now.toISOString(), systemPromptDigest: '0'.repeat(64) };
  });
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'pollRun').mockImplementation(async (runId) => ({
    runId, status: 'succeeded', startedAt: now.toISOString(), endedAt: now.toISOString(),
  }));
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'fetchArtifacts').mockResolvedValue([]);
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'fetchOutput').mockImplementation(async (runId) => {
    const taskId = requests.get(runId);
    if (!taskId) throw Error('Unknown test run');
    if (taskId.includes('diag_distiller')) return { runId, payload: {
      ...MOCK_DISTILLER_OUTPUTS.R6, taskId,
      sourceRootCauseArtifactId: `pi-art-${rootCauseTaskId}-run_${rootCauseTaskId}_1`,
    } };
    if (taskId.includes('diag_router')) return { runId, payload: {
      ...MOCK_ROUTER_OUTPUTS.R6, evidence,
      recommendations: MOCK_ROUTER_OUTPUTS.R6.recommendations.filter((recommendation) => recommendation.kind === 'principle'),
    } };
    rootCauseTaskId = taskId;
    const root = MOCK_ROOT_CAUSE_OUTPUTS.R6;
    return { runId, payload: {
      ...root, taskId, evidence, causalChain: root.causalChain.map((entry) => ({ ...entry, evidenceRefs: [sourceRef] })),
    } };
  });
  return requests;
}

it('three host signals meet in one Inbox; a single approved diagnosis reaches the ledger and an Owner-approved prompt', async () => {
  vi.stubEnv('PD_GOLDEN_TEST_KEY', 'fixture-only');
  const world = createGoldenPainWorkspace();
  const { workspaceDir, withTrajectory } = world;
  try {
    hosts.forEach((host) => seedToolStreak(world, host));
    const inbox = () => listPainInboxItems({ workspaceDir, now });
    const before = inbox();
    expect(before).toMatchObject({ ok: true, total: 3, byHost: { openclaw: 1, codex: 1, workbuddy: 1 } });
    if (!before.ok) throw Error('Inbox unreadable');
    expect(before.items.map((item) => item.signalKind)).toEqual(['trajectory_stall', 'trajectory_stall', 'trajectory_stall']);
    expect(withTrajectory((db) => db.prepare('SELECT canonical_pain_id FROM pain_events').all())).toEqual([]);
    const toApprove = before.items.find((item) => item.hostKind === 'codex')!;
    const toDismiss = before.items.find((item) => item.hostKind === 'workbuddy')!;
    const toExpire = before.items.find((item) => item.hostKind === 'openclaw')!;

    const approve = () => admitOwnerApprovedInboxCandidate({ workspaceDir, itemId: toApprove.id, now });
    // A paused workspace must not claim or materialize an automatically
    // sourced candidate, even when the Owner clicks Approve.
    const configPath = path.join(workspaceDir, '.pd', 'config.yaml');
    const config = fs.readFileSync(configPath, 'utf8');
    const flagsOff = JSON.parse(config) as { features: { automatic_pain_submission: { enabled: boolean } } };
    flagsOff.features.automatic_pain_submission.enabled = false;
    const pause = () => fs.writeFileSync(configPath, JSON.stringify(flagsOff));
    const resume = () => fs.writeFileSync(configPath, config);
    pause();
    expect(await approve()).toMatchObject({ ok: false, reason: 'auto_pain_unauthorized' });
    expect(inbox()).toEqual(before);
    expect(withTrajectory((db) => db.prepare('SELECT canonical_pain_id FROM pain_events').all())).toEqual([]);
    resume();

    const race = await Promise.all([approve(), approve()]);
    expect(race.filter((outcome) => outcome.ok && outcome.disposition === 'inbox_approved')).toHaveLength(1);
    expect(race.filter((outcome) => outcome.ok && ['already_in_progress', 'already_approved'].includes(outcome.disposition))).toHaveLength(1);
    const approved = await approve();
    expect(approved).toMatchObject({ ok: true, disposition: 'already_approved', canonicalPainId: expect.any(String), diagnosticianTaskId: expect.any(String) });
    if (!approved.ok || !approved.diagnosticianTaskId) throw Error('Missing diagnosis task');
    expect(withTrajectory((db) => db.prepare('SELECT canonical_pain_id, host_kind FROM pain_events').all())).toEqual([
      { canonical_pain_id: approved.canonicalPainId, host_kind: 'codex' },
    ]);
    const sm = new RuntimeStateManager({ workspaceDir });
    try {
      await sm.initialize();
      expect((await sm.listTasks()).filter((task) => task.taskKind === 'diagnostician')).toEqual([
        expect.objectContaining({ taskId: approved.diagnosticianTaskId, inputRef: approved.canonicalPainId, status: 'pending' }),
      ]);
    } finally { await sm.close(); }

    const source = withTrajectory((db) => db.prepare(
      "SELECT id FROM tool_calls WHERE host_kind = 'codex' ORDER BY id DESC LIMIT 1",
    ).get() as { id: number });
    const requests = scriptDiagnostician(`tool_call:${source.id}`);
    pause();
    expect(await runPendingDiagnosticianOnce({ workspaceDir, serviceStarted: true })).toMatchObject({
      served: false, reason: 'auto_pain_unauthorized', taskId: approved.diagnosticianTaskId,
    });
    expect(requests.size).toBe(0);
    resume();
    const diagnostic = await runPendingDiagnosticianOnce({ workspaceDir, serviceStarted: true });
    expect(diagnostic, JSON.stringify(diagnostic)).toMatchObject({
      served: true, taskId: approved.diagnosticianTaskId,
    });
    expect(requests.size).toBe(3);
    const afterDiagnosis = new RuntimeStateManager({ workspaceDir });
    try {
      await afterDiagnosis.initialize();
      expect(await afterDiagnosis.getTask(approved.diagnosticianTaskId)).toMatchObject({ status: 'succeeded' });
      const candidates = await afterDiagnosis.getCandidatesByTaskId(approved.diagnosticianTaskId);
      expect(candidates).toEqual([expect.objectContaining({ candidateId: expect.any(String), rawRecommendationKind: 'principle' })]);
      const ledger = new PrincipleTreeLedgerAdapter({ stateDir: path.join(workspaceDir, '.state') });
      const candidate = candidates[0];
      if (!candidate) throw Error('Missing principle proposal');
      const entry = ledger.existsForCandidate(candidate.candidateId);
      expect(entry).toMatchObject({ id: expect.any(String) });
      if (!entry) throw Error('Proposal did not reach the ledger');

      // Explicit downstream boundary: seed the evaluator's validated artifact
      // for the real proposal/ledger identity. Do not pretend to run the
      // Scribe/Evaluator model stages, or write an activation row directly.
      const artifactId = `verified-${candidate.candidateId}`;
      await afterDiagnosis.piArtifactStore.upsertArtifact({
        artifactId, artifactKind: 'principle', sourceTaskId: 'golden-evaluator-boundary',
        sourcePrincipleId: entry.id, lineageArtifactIds: [candidate.artifactId],
        validationStatus: 'validated', createdAt: now.toISOString(), updatedAt: now.toISOString(),
        contentJson: JSON.stringify({ principleId: entry.id, text: candidate.description }),
      });
      expect(await buildActivePrinciplePromptContext({ workspaceDir })).toMatchObject({ principleIds: [] });
      const queued = await dispatchRolloutActivation(workspaceDir, {
        artifactId, channel: 'prompt', rolloutTaskId: 'golden-rollout-boundary', confidence: 0.9,
      });
      expect(queued).toMatchObject({ decision: 'queued_for_approval', reason: expect.any(String) });
      if (!queued.reason) throw Error('Missing activation approval');
      const approvalId = queued.reason;
      const connection = new SqliteConnection(workspaceDir);
      try {
        const activations = new SqliteActivationStateStore(connection);
        const approvals = new SqliteApprovalQueueStore(connection);
        const dispatcher = new ActivationDispatcher(afterDiagnosis.piArtifactStore, activations, {
          writers: [new PromptWriter()], approvalQueueStore: approvals,
          ledgerIdentity: { ledger, getArtifactById: (id) => afterDiagnosis.piArtifactStore.getArtifactById(id) },
        });
        const finish = new ApprovalCompletionService(approvals, dispatcher, activations);
        const complete = () => finish.completeApproval({
          approvalId, now: now.toISOString(), actor: { kind: 'human', userId: 'golden-owner' },
        });
        expect(await complete()).toMatchObject({ ok: false, error: 'not_approved' });
        expect(await buildActivePrinciplePromptContext({ workspaceDir })).toMatchObject({ principleIds: [] });
        expect(await approvals.approve(approvalId, 'golden-owner', 'Approve the test principle')).toMatchObject({ ok: true });
        expect(await complete()).toMatchObject({ ok: true, decision: { decision: 'activated' } });
        expect(await buildActivePrinciplePromptContext({ workspaceDir })).toMatchObject({
          principleIds: [entry.id], artifactIds: [artifactId], additionalContext: expect.stringContaining(candidate.description),
        });
      } finally { connection.close(); }
      expect(await afterDiagnosis.getTask(approved.diagnosticianTaskId)).toMatchObject({ inputRef: approved.canonicalPainId });
    } finally { await afterDiagnosis.close(); }

    const dismiss = () => dismissPainInboxCandidate({ workspaceDir, itemId: toDismiss.id, now });
    expect(dismiss()).toMatchObject({ disposition: 'inbox_dismissed' });
    expect(dismiss()).toMatchObject({ disposition: 'already_resolved' });
    expect(inbox()).toMatchObject({ total: 1, items: [expect.objectContaining({ id: toExpire.id })] });

    const later = new Date(now.getTime() + 8 * 86_400_000);
    expect(await admitOwnerApprovedInboxCandidate({ workspaceDir, itemId: toExpire.id, now: later })).toMatchObject({ disposition: 'expired' });
    expireStalePainInboxItems({ workspaceDir, now: later });
    expect(listPainInboxItems({ workspaceDir, now: later })).toMatchObject({ total: 0 });
    expect(withTrajectory((db) => db.prepare('SELECT canonical_pain_id FROM pain_events').all())).toHaveLength(1);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await world.close();
  }
}, 30_000);

it('an idle audit reaches the same Inbox only with persisted activation and injection evidence', async () => {
  const world = createGoldenPainWorkspace();
  const { workspaceDir, withTrajectory } = world;
  try {
    const hostKind = 'openclaw';
    const sessionId = 'golden-idle';
    expect(recordConversationIngestionConsent(workspaceDir, hostKind, {
      decision: 'granted', decidedVia: 'pd_console', disclosureVersion: CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST[hostKind],
    }).ok).toBe(true);
    withTrajectory((db) => {
      for (const turn of [1, 2, 3, 4, 5]) db.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)').run(sessionId, turn, observed);
    });
    const completedAt = new Date('2026-12-04T10:10:00.000Z');
    expect(recordIdleAuditTurnCompleted({ workspaceDir, hostKind, sessionId, turnEndSource: 'agent_end', completedAt, hasActiveRun: false }).ok).toBe(true);
    const auditor = vi.fn(async () => ({
      judgments: [
        {
          principleId: 'P_GOLDEN_IDLE',
          verdict: 'violated' as const,
          evidenceIndex: 0,
          runId: 'golden-run',
          observedAt: observed,
          confidence: 0.72,
          excerpt: 'Verification omitted',
        },
      ],
    }));
    const stateDir = path.join(workspaceDir, '.state');
    expect(await runIdleTurnAuditCycle({ workspaceDir, now: completedAt, auditor })).toMatchObject({ skippedReason: 'no_eligible_idle_session' });
    expect(auditor).not.toHaveBeenCalled();

    const connection = new SqliteConnection(workspaceDir);
    try {
      const db = connection.getDb();
      db.prepare(`
        INSERT INTO pi_artifacts
          (artifact_id, artifact_kind, source_task_id, validation_status, content_json, created_at, updated_at)
        VALUES ('gold-idle-art', 'principle', 'gold-idle-task', 'validated', ?, ?, ?)
      `).run(JSON.stringify({ principleId: 'P_GOLDEN_IDLE', principleVersion: 'v2' }), observed, observed);
      db.prepare(`
        INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at)
        VALUES ('gold-idle-act','gold-idle-idem','gold-idle-art','prompt','prompt_activate','ledger://P_GOLDEN_IDLE',?)
      `).run('2026-12-04T09:00:00.000Z');
    } finally { connection.close(); }
    fs.mkdirSync(path.join(stateDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'logs', 'events_2026-12-04.jsonl'), JSON.stringify({
      type: 'runtime_v2_prompt_activations_injected', ts: '2026-12-04T10:00:00.000Z', sessionId,
      data: { workspaceDir, sessionId, hostKind, runId: 'golden-run', principleIds: ['P_GOLDEN_IDLE'], activationIds: ['gold-idle-act'], artifactIds: ['gold-idle-art'], eventId: 'gold-idle-injected' },
    }) + '\n');
    const idle = await runIdleTurnAuditCycle({ workspaceDir, now, auditor });
    expect(idle, JSON.stringify(idle)).toMatchObject({ ok: true, admittedInboxCandidates: 1 });
    expect(listPainInboxItems({ workspaceDir, now })).toMatchObject({
      total: 1, items: [expect.objectContaining({ hostKind: 'openclaw', signalKind: 'idle_audit_deviation' })],
    });
    expect(withTrajectory((db) => db.prepare('SELECT canonical_pain_id FROM pain_events').all())).toEqual([]);
  } finally { await world.close(); }
});


it('a paused automatic ingress does not claim a native OpenClaw confirmation or write a bridge marker', async () => {
  const world = createGoldenPainWorkspace();
  const { workspaceDir, withTrajectory } = world;
  try {
    withTrajectory((db) => db.prepare(`
      INSERT INTO signal_confirmations
        (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json,
         suggested_type, status, resolution, created_at)
      VALUES ('oc-gold', 'gold-oc-session', 1, 'gold-occurrence', 'Needs review',
              '[]', 'correction', 'pending', 'inbox_candidate', ?)
    `).run(observed));
    const configPath = path.join(workspaceDir, '.pd', 'config.yaml');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { features: { automatic_pain_submission: { enabled: boolean } } };
    config.features.automatic_pain_submission.enabled = false;
    fs.writeFileSync(configPath, JSON.stringify(config));

    expect(await admitOwnerApprovedInboxCandidate({ workspaceDir, itemId: 'oc:oc-gold', now })).toMatchObject({
      ok: false, reason: 'auto_pain_unauthorized',
    });
    expect(withTrajectory((db) => db.prepare("SELECT status, resolution FROM signal_confirmations WHERE id = 'oc-gold'").get())).toEqual({
      status: 'pending', resolution: 'inbox_candidate',
    });
    expect(withTrajectory((db) => db.prepare('SELECT logical_observation_key FROM governance_signal_admissions').all())).toEqual([]);
    expect(withTrajectory((db) => db.prepare('SELECT canonical_pain_id FROM pain_events').all())).toEqual([]);
  } finally { await world.close(); }
});

it.each(['openclaw', 'native-openclaw', 'codex', 'workbuddy'] as const)('recovers a queued legacy %s Inbox diagnosis without bypassing host and workspace gates', async (source) => {
  const host = source === 'native-openclaw' ? 'openclaw' : source;
  vi.stubEnv('PD_GOLDEN_TEST_KEY', 'fixture-only');
  const world = createGoldenPainWorkspace();
  const { workspaceDir, withTrajectory } = world;
  const sm = new RuntimeStateManager({ workspaceDir });
  try {
    if (source === 'native-openclaw') {
      withTrajectory((db) => db.prepare(`
        INSERT INTO signal_confirmations
          (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json,
           suggested_type, status, resolution, created_at)
        VALUES ('legacy-oc', 'legacy-oc-session', 1, 'legacy-occurrence', 'Needs review',
                '[]', 'correction', 'pending', 'inbox_candidate', ?)
      `).run(observed));
    } else {
      seedToolStreak(world, host);
    }
    const inbox = listPainInboxItems({ workspaceDir, now });
    if (!inbox.ok || !inbox.items[0]) throw Error('Missing legacy Inbox fixture');
    const approved = await admitOwnerApprovedInboxCandidate({ workspaceDir, itemId: inbox.items[0].id, now });
    if (!approved.ok || !approved.diagnosticianTaskId) throw Error('Missing legacy diagnosis task');
    const taskId = approved.diagnosticianTaskId;
    await sm.initialize();
    const before = await sm.getTask(taskId);
    if (!before?.diagnosticJson) throw Error('Missing persisted diagnosis');
    const corrected = JSON.parse(before.diagnosticJson) as {
      provenance: string;
      evidence: { sourceRef: string }[];
    };
    expect(corrected.provenance).toBe('automatic_hook');
    const legacy = {
      ...corrected,
      provenance: 'host_context_bound',
      provenanceReason: 'Pain reported from an authenticated host session with a bound host context',
    };
    const tick = () => runPendingDiagnosticianOnce({ workspaceDir });
    const [evidence] = corrected.evidence;
    if (!evidence) throw Error('Missing original Inbox evidence');
    const requests = scriptDiagnostician(evidence.sourceRef);

    // Same provenance contradiction, wrong session: still fails before the model.
    const foreign = JSON.stringify({ ...legacy, sessionIdHint: 'other-workspace-session' });
    await sm.updateTask(taskId, { diagnosticJson: foreign });
    expect(await tick()).toMatchObject({
      served: false, reason: 'execution_failed', message: 'ingress_payload_mismatch:provenance',
    });
    // New visibility contract (incident 2026-12-07): a deterministic-invalid
    // payload transitions to needs_human_review with the failure recorded —
    // it must NOT silently stay pending for an infinite invisible spin.
    const afterMismatch = await sm.getTask(taskId);
    expect(afterMismatch).toMatchObject({ status: 'needs_human_review', lastError: 'input_invalid', attemptCount: before.attemptCount });
    expect(afterMismatch?.diagnosticJson).toContain('validationFailure');
    expect(afterMismatch?.diagnosticJson).toContain('ingress_payload_mismatch:provenance');
    expect(requests.size).toBe(0);
    // The following gate scenarios exercise one task through several states;
    // simulate the external repair + requeue cycle that the terminal state
    // exists to enable (the recovery authority reopens repaired tasks).
    // SPEC-002: the simulated external repair + requeue IS the owner_retry
    // edge (needs_human_review → pending) — declare it as the production path would.
    await sm.updateTask(taskId, { diagnosticJson: foreign, status: 'pending', lastError: null }, { transitionAuthority: 'owner_retry' });

    // Exact legacy payload with opt-in removed: no mutation or model call.
    const legacyJson = JSON.stringify(legacy);
    await sm.updateTask(taskId, { diagnosticJson: legacyJson });
    const configPath = path.join(workspaceDir, '.pd', 'config.yaml');
    const config = fs.readFileSync(configPath, 'utf8');
    const flagsOff = JSON.parse(config) as { features: { automatic_pain_submission: { enabled: boolean } } };
    flagsOff.features.automatic_pain_submission.enabled = false;
    fs.writeFileSync(configPath, JSON.stringify(flagsOff));
    expect(await tick()).toMatchObject({ served: false, reason: 'auto_pain_unauthorized', taskId });
    expect(await sm.getTask(taskId)).toMatchObject({ diagnosticJson: legacyJson, attemptCount: before.attemptCount });
    expect(requests.size).toBe(0);
    fs.writeFileSync(configPath, config);

    const decide = (decision: 'revoked' | 'granted') => recordConversationIngestionConsent(workspaceDir, host, {
      decision, decidedVia: 'pd_console', disclosureVersion: CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST[host],
    });
    expect(decide('revoked')).toMatchObject({ ok: true });
    expect(await tick()).toMatchObject({ served: false, reason: 'source_authorization_blocked', taskId });
    expect(await sm.getTask(taskId)).toMatchObject({ diagnosticJson: legacyJson, attemptCount: before.attemptCount });
    expect(requests.size).toBe(0);
    expect(decide('granted')).toMatchObject({ ok: true });

    // Retry the original task with its original evidence; no new Pain/task.
    if (host === 'openclaw') {
      // These fixture rows prove the Inbox/confirmation boundary, not an actual
      // OpenClaw diagnosis transcript. Inspect the bytes at the runner handoff.
      const task = await sm.getTask(taskId);
      if (!task) throw Error('No task before repair');
      const execute = vi.fn(async () => {
        expect(await sm.getTask(taskId)).toMatchObject({ diagnosticJson: before.diagnosticJson, status: 'pending' });
        return { status: 'skipped' as const, taskId, painId: task.inputRef ?? '', candidateIds: [], ledgerEntryIds: [] };
      });
      const attempt = () => executeQueuedDiagnosisWithInboxRecovery({ workspaceDir, task, stateManager: sm, execute });
      expect((await Promise.all([attempt(), attempt()])).map((outcome) => outcome.message))
        .toEqual([undefined, 'candidate_changed']);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(requests.size).toBe(0);
    } else {
      expect(await tick()).toMatchObject({ served: true, taskId });
      expect(await sm.getTask(taskId)).toMatchObject({ status: 'succeeded' });
      expect(requests.size).toBe(3);
    }
    expect(JSON.parse((await sm.getTask(taskId))?.diagnosticJson ?? '{}')).toEqual(corrected);
    expect((await sm.listTasks()).filter((task) => task.taskKind === 'diagnostician').map((task) => task.taskId)).toEqual([taskId]);
    expect(withTrajectory((db) => db.prepare('SELECT canonical_pain_id FROM pain_events').all())).toEqual([
      { canonical_pain_id: approved.canonicalPainId },
    ]);
  } finally {
    await sm.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await world.close();
  }
});
