/**
 * Production-entry regression for source-rule evidence.
 *
 * The ordinary pain path and the stall inbox must expose a numeric
 * `tool_call:<id>` together with one host source. The scripted model cites
 * only identifiers the diagnosis prompt supplied. Nothing writes
 * `tool_call:<id>` into the diagnosis before the model runs.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import {
  PiAiRuntimeAdapter,
  L2AgentLoopAdapter,
  RuntimeStateManager,
  SqliteConnection,
  getDefaultPdConfig,
  disposePainSignalBridgesForWorkspace,
} from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { MOCK_DISTILLER_OUTPUTS } from '../../principles-core/src/runtime/adapter/split-pipeline-fixtures.js';
import { createProductionHostRuntime } from '../src/index.js';
import { saveHostToolDeclaration } from '../src/host-tool-declaration.js';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST } from '../src/conversation-ingestion/disclosure.js';
import { ingestGovernanceObservations } from '../src/governance-observation-store.js';
import { admitGovernanceSignals } from '../src/governance-signal-admission.js';
import { ensureGovernanceContinuation } from '../src/governance-continuation.js';
import { detectAndAdmitTrajectoryStall } from '../src/trajectory-stall-detector.js';
import { admitOwnerApprovedInboxCandidate, listPainInboxItems } from '../src/pain-inbox.js';
import { runPendingDiagnosticianOnce } from '../src/diagnostician-auto-run.js';
import { runSucceededDiagnosisPostProcessing } from '../src/diagnosis-post-processing.js';
import { runInternalizationConsumerCycle } from '../src/internalization-consumer-cycle.js';
import { loadPdConfigForPlugin } from '../src/pd-config.js';
import { createConsentLedgerSourceMaterialAuthorization } from '../src/source-material-authorization.js';
import { createGoldenPainWorkspace } from './helpers/golden-pain-workspace.js';

const TEXT = 'Investigate impact before editing a second distinct file in the session.';

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function refsInPrompt(payload: unknown): string[] {
  const out = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, nested] of Object.entries(value)) {
        if ((key === 'sourceRef' || key === 'sourceRefs') && typeof nested === 'string') out.add(nested);
        if (key === 'sourceRefs' && Array.isArray(nested)) {
          nested.forEach((ref) => { if (typeof ref === 'string') out.add(ref); });
        }
        walk(nested);
      }
    }
  };
  walk(payload);
  return [...out];
}

function draftPolicy() {
  const test = (id: string, origin: string, count: number, expected: string) => ({
    id, origin, description: id, facts: { 'session.writeTargets': count }, expect: expected,
  });
  return {
    kind: 'policy',
    rationale: 'Investigate multiple targets first.',
    policy: {
      version: 2,
      principleId: 'model-cannot-set-id',
      appliesTo: ['write'],
      trigger: { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 2 } },
      obligation: { label: 'Investigate impact', acts: ['investigate'], customChecks: [], freshAfter: 'session', scope: { enforce: false }, requireEvidenceCrossCheck: false },
      suggestedEnforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
      extraExemptPrefixes: [],
      messages: { why: TEXT },
      tests: [
        test('source', 'source', 2, 'trigger'),
        test('yes-1', 'positive', 2, 'trigger'),
        test('yes-2', 'positive', 3, 'trigger'),
        test('no-1', 'negative', 1, 'no_trigger'),
        test('no-2', 'negative', 0, 'no_trigger'),
      ],
    },
  };
}

function installFaithfulModel(cite: (exposed: string[]) => string[]) {
  const runTask = new Map<string, string>();
  const runInput = new Map<string, string>();
  let n = 0;
  let rootTask = '';
  let stageAEvidence: { sourceRef: string; note: string }[] = [];
  const exposedByStage: string[][] = [];
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'getCapabilities').mockResolvedValue({
    supportsStructuredJsonOutput: true, supportsToolUse: false, supportsWorkingDirectory: false,
    supportsModelSelection: false, supportsLongRunningSessions: false, supportsCancellation: true,
    supportsArtifactWriteBack: false, supportsConcurrentRuns: false, supportsStreaming: false,
  });
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'healthCheck').mockResolvedValue({
    healthy: true, degraded: false, warnings: [], lastCheckedAt: new Date().toISOString(),
  });
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'startRun').mockImplementation(async (input) => {
    n += 1;
    const runId = 'rule-evidence-run-' + n;
    const taskId = input.taskRef?.taskId ?? '';
    runTask.set(runId, taskId);
    runInput.set(runId, String(input.inputPayload ?? ''));
    return {
      runId, runtimeKind: 'pi-ai', startedAt: new Date().toISOString(),
      systemPromptDigest: createHash('sha256').update(input.systemPrompt ?? '', 'utf8').digest('hex'),
    };
  });
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'pollRun').mockImplementation(async (runId) => ({
    runId, status: 'succeeded', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
  }));
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'fetchArtifacts').mockResolvedValue([]);
  const capabilities = PiAiRuntimeAdapter.prototype;
  vi.spyOn(L2AgentLoopAdapter.prototype, 'getCapabilities').mockImplementation(() => capabilities.getCapabilities.call(undefined as never));
  vi.spyOn(L2AgentLoopAdapter.prototype, 'healthCheck').mockImplementation(() => capabilities.healthCheck.call(undefined as never));
  vi.spyOn(L2AgentLoopAdapter.prototype, 'startRun').mockImplementation((input) => capabilities.startRun.call(undefined as never, input));
  vi.spyOn(L2AgentLoopAdapter.prototype, 'pollRun').mockImplementation((runId) => capabilities.pollRun.call(undefined as never, runId));
  vi.spyOn(L2AgentLoopAdapter.prototype, 'fetchOutput').mockImplementation((runId) => capabilities.fetchOutput.call(undefined as never, runId));
  vi.spyOn(L2AgentLoopAdapter.prototype, 'fetchArtifacts').mockImplementation((runId) => capabilities.fetchArtifacts.call(undefined as never, runId));
  vi.spyOn(L2AgentLoopAdapter.prototype, 'cancelRun').mockResolvedValue(undefined);
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'fetchOutput').mockImplementation(async (runId) => {
    const taskId = runTask.get(runId) ?? '';
    const raw = runInput.get(runId) ?? '';
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(raw) as Record<string, unknown>; } catch { payload = {}; }
    const now = new Date().toISOString();
    if (taskId.includes('diag_rootcause') || (!taskId.includes('diag_') && rootTask === '')) {
      rootTask = taskId;
      const exposed = refsInPrompt(payload);
      exposedByStage.push(exposed);
      stageAEvidence = cite(exposed).map((sourceRef) => ({ sourceRef, note: 'Recorded interaction for this pain.' }));
      return {
        runId,
        payload: {
          valid: true, diagnosisId: 'diag-' + taskId, taskId,
          summary: 'A second file was edited without investigating impact.',
          causalChain: [{ why: 1, statement: 'Second file edited without investigation.', evidenceRefs: [stageAEvidence[0]!.sourceRef] }],
          rootCause: 'Design: no gate requires impact investigation before a second file edit.',
          rootCauseCategory: 'Design',
          evidence: stageAEvidence, confidence: 0.9, ambiguityNotes: [],
        },
      };
    }
    if (taskId.includes('diag_distiller')) {
      return {
        runId,
        payload: {
          ...MOCK_DISTILLER_OUTPUTS.R6, taskId, abstractedPrinciple: TEXT,
          sourceRootCauseArtifactId: `pi-art-${rootTask}-run_${rootTask}_1`,
        },
      };
    }
    if (taskId.includes('diag_router')) {
      const refs = stageAEvidence.map((entry) => entry.sourceRef);
      return {
        runId,
        payload: {
          schemaVersion: 'diagnostician-output-v2', valid: true, diagnosisId: 'diag-' + taskId,
          summary: TEXT, rootCause: 'Design: no gate requires impact investigation before a second file edit.',
          violatedPrinciples: [], evidence: stageAEvidence, confidence: 0.9,
          recommendations: [
            { kind: 'principle', recommendationRef: 'principle-1', description: TEXT, abstractedPrinciple: TEXT, triggerPattern: 'kw:edit,second,file,investigate' },
            {
              kind: 'rule', recommendationRef: 'rule-1', description: TEXT, triggerPattern: 'second distinct file edit',
              action: 'Investigate impact before editing',
              principleAssociation: {
                status: 'linked', relation: 'implements',
                target: { type: 'recommendation_ref', recommendationRef: 'principle-1' },
                rationale: 'Same diagnosis', evidenceRefs: refs,
              },
            },
          ],
        },
      };
    }
    if (taskId.startsWith('dreamer')) {
      return {
        runId,
        payload: {
          candidates: [{
            candidateIndex: 0, badDecision: 'Edited a second file without checking impact.',
            betterDecision: 'Investigate impact before editing a second distinct file.',
            rationale: TEXT, confidence: 0.9, riskLevel: 'low', strategicPerspective: 'Keep multi-file edits reviewable.',
          }],
          contextRefs: [],
        },
      };
    }
    if (taskId.startsWith('philosopher')) {
      const dreamerId = String((payload as { sourceDreamerArtifactId?: unknown }).sourceDreamerArtifactId ?? /pi-art-dreamer[^"\s]*/.exec(raw)?.[0] ?? '');
      return {
        runId,
        payload: {
          taskId, sourceDreamerArtifactId: dreamerId, thesis: TEXT,
          principleCandidate: { title: 'Investigate before second edit', rationale: TEXT, scope: 'File writes', confidence: 0.9 },
          risks: [], generatedAt: now,
        },
      };
    }
    if (taskId.startsWith('scribe')) {
      const philoId = String((payload as { sourcePhilosopherArtifactId?: unknown }).sourcePhilosopherArtifactId ?? /pi-art-philosopher[^"\s]*/.exec(raw)?.[0] ?? '');
      return {
        runId,
        payload: {
          taskId, sourcePhilosopherArtifactId: philoId,
          principleDraft: {
            title: 'Investigate before second edit', statement: TEXT, rationale: TEXT,
            applicability: ['File writes'], antiPatterns: ['Skipping investigation'], confidence: 0.9,
          },
          risks: [], sourceTrace: { philosopherArtifactId: philoId }, generatedAt: now,
          intentContract: {
            ownerIntent: TEXT, targetBehavior: TEXT, forbiddenBehavior: 'Edit several files without investigating.',
            evidenceSource: TEXT, validationExpectation: TEXT,
          },
          executionConditions: { version: 1, requiredFacts: [] },
        },
      };
    }
    if (taskId.startsWith('artificer')) return { runId, payload: draftPolicy() };
    return { runId, payload: {} };
  });
  return { exposedByStage, cited: () => stageAEvidence.map((entry) => entry.sourceRef) };
}

async function runWorker(workspaceDir: string): Promise<void> {
  const cfg = loadPdConfigForPlugin(workspaceDir);
  await runSucceededDiagnosisPostProcessing({
    workspaceDir, owner: 'rule-evidence', effectiveConfig: cfg.effective,
    sourceMaterialAuthorization: createConsentLedgerSourceMaterialAuthorization(workspaceDir),
    emitEvent: () => undefined,
  });
  for (let i = 0; i < 12; i++) {
    const out = await runInternalizationConsumerCycle(workspaceDir, {
      owner: 'rule-evidence', logLabel: 'RULE',
      logger: { warn: () => undefined, error: () => undefined, info: () => undefined },
      emitEvent: () => undefined, hostKinds: ['codex'],
    });
    if (!out.ran && i > 3) break;
  }
}

it('ordinary pain diagnosis cites the unique native tool_call id from the prompt', async () => {
  vi.stubEnv('PD_GOLDEN_TEST_KEY', 'fixture-only');
  const world = createGoldenPainWorkspace('codex');
  const { workspaceDir, root } = world;
  const isolatedHome = path.join(root, 'home');
  fs.mkdirSync(isolatedHome, { recursive: true });
  for (const name of ['HOME', 'USERPROFILE', 'CODEX_HOME']) vi.stubEnv(name, isolatedHome);
  try {
    const config = getDefaultPdConfig();
    config.features['host.codex'].enabled = true;
    config.features.automatic_pain_submission = { category: 'quiet', enabled: true };
    config.runtimeProfiles['pd.default'] = {
      type: 'pi-ai', provider: 'p', model: 'm', apiKeyEnv: 'PD_GOLDEN_TEST_KEY', baseUrl: 'http://127.0.0.1:9/v1',
    };
    config.internalAgents.defaultRuntime = 'pd.default';
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
    expect(recordConversationIngestionConsent(workspaceDir, 'codex', {
      decision: 'granted', decidedVia: 'pd_console',
      disclosureVersion: CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST.codex,
    }).ok).toBe(true);
    expect(saveHostToolDeclaration(workspaceDir, {
      version: 1, hostKind: 'codex', declaredAt: new Date().toISOString(),
      mappings: [{ rawToolName: 'apply_patch', canonicalKind: 'write' }],
    }).ok).toBe(true);

    const session = 'inv-session';
    const rollout = 'inv-rollout';
    const runtime = createProductionHostRuntime({ hostKind: 'codex', projectDir: workspaceDir });
    const observed: string[] = [];
    for (const [index, file] of ['a.ts', 'b.ts'].entries()) {
      const turnId = 'turn-tool-' + (index + 1);
      const toolCallId = 'call-' + (index + 1);
      const context = { workspaceDir, sessionId: session, turnId, toolCallId, toolName: 'apply_patch', toolInput: { file_path: file } };
      await runtime.dispatch({ kind: 'before_tool_call', context, rawPayload: { fixture: true }, source: 'codex:before_tool_call' });
      await runtime.dispatch({
        kind: 'after_tool_call',
        context: { ...context, toolOutput: { result: { exitCode: 0 }, durationMs: 1 } },
        rawPayload: { fixture: true },
        source: 'codex:after_tool_call',
      });
      observed.push(new Date().toISOString());
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const base = {
      hostKind: 'codex' as const, rolloutIdentity: rollout, rootSessionId: session,
      source: 'transcript' as const, completeness: 'complete' as const,
    };
    ingestGovernanceObservations({
      workspaceDir,
      rollout: { hostKind: 'codex', rolloutIdentity: rollout, rootSessionId: session },
      observations: [
        { ...base, hostTurnId: 'turn-tool-1', kind: 'user_turn', logicalObservationKey: `codex|${rollout}|turn-tool-1|user`, visibleText: 'Please update the config loader.', recordOrdinal: 1, recordByteStart: 100, observedAt: observed[0]! },
        { ...base, hostTurnId: 'turn-tool-1', kind: 'tool_call', logicalObservationKey: `codex|${rollout}|turn-tool-1|tool|call-1`, toolUseId: 'call-1', toolFacts: { toolName: 'apply_patch', params: { file_path: 'a.ts' }, result: 'ok' }, recordOrdinal: 2, recordByteStart: 200, observedAt: observed[0]! },
        { ...base, hostTurnId: 'turn-tool-2', kind: 'tool_call', logicalObservationKey: `codex|${rollout}|turn-tool-2|tool|call-2`, toolUseId: 'call-2', toolFacts: { toolName: 'apply_patch', params: { file_path: 'b.ts' }, result: 'ok' }, recordOrdinal: 3, recordByteStart: 300, observedAt: observed[1]! },
        { ...base, hostTurnId: 'turn-tool-2', kind: 'assistant_turn', logicalObservationKey: `codex|${rollout}|turn-tool-2|assistant`, visibleText: 'Updated both files.', recordOrdinal: 4, recordByteStart: 400, observedAt: observed[1]! },
        { ...base, hostTurnId: 'turn-owner', kind: 'user_turn', logicalObservationKey: `codex|${rollout}|turn-owner|user`, visibleText: 'PD记录痛苦：改第二个文件前没有先调查影响', recordOrdinal: 5, recordByteStart: 500, observedAt: new Date().toISOString() },
      ],
    });
    const key = `codex|${rollout}|turn-owner|user`;
    const admitted = admitGovernanceSignals({
      workspaceDir,
      candidates: [{
        kind: 'user_correction', hostKind: 'codex', logicalObservationKey: key,
        rolloutIdentity: rollout, rootSessionId: session, hostTurnId: 'turn-owner',
        text: '改第二个文件前没有先调查影响', observedAt: new Date().toISOString(),
        explicitOwnerStatement: true, explicitChannel: 'codex_explicit_prefix',
      }],
    });
    const outcome = admitted.ok ? admitted.outcomes[0] : undefined;
    if (!outcome || !('canonicalPainId' in outcome)) throw new Error('pain was not admitted');
    await ensureGovernanceContinuation({
      workspaceDir, logicalObservationKey: key, canonicalPainId: outcome.canonicalPainId,
      codexConversationIngestionEnabled: true, conversationIngestionEnabled: true,
    });

    const read = new Database(resolveTrajectoryDbPath(workspaceDir), { readonly: true });
    const secondId = read.prepare('SELECT id FROM tool_calls WHERE tool_use_id = ? AND host_kind = ? AND session_id = ?')
      .pluck().get('call-2', 'codex', session);
    read.close();
    if (typeof secondId !== 'number') throw new Error('native tool row missing');
    const hostRef = `governance_observation:${key}`;
    const toolRef = `tool_call:${secondId}`;
    const model = installFaithfulModel((exposed) => {
      expect(exposed).toContain(hostRef);
      expect(exposed).toContain(toolRef);
      expect(exposed.some((ref) => /^tool_call:\d{4}-/.test(ref))).toBe(false);
      return [hostRef, toolRef];
    });

    const diagnosis = await runPendingDiagnosticianOnce({ workspaceDir, serviceStarted: true });
    expect(diagnosis, JSON.stringify(diagnosis)).toMatchObject({ served: true });
    expect(model.cited()).toEqual([hostRef, toolRef]);

    const state = new SqliteConnection(workspaceDir);
    try {
      const rows = state.getDb().prepare("SELECT content_json FROM artifacts WHERE artifact_kind = 'diagnostician_output'").all() as { content_json: string }[];
      const receipt = rows.map((row) => JSON.parse(row.content_json) as { trustedContextReceipt?: { evidenceRefs?: string[] } })
        .find((body) => Array.isArray(body.trustedContextReceipt?.evidenceRefs));
      expect(receipt?.trustedContextReceipt?.evidenceRefs).toEqual(expect.arrayContaining([hostRef, toolRef]));
      expect(receipt?.trustedContextReceipt?.evidenceRefs?.filter((ref) => /^tool_call:[1-9]\d*$/.test(ref))).toEqual([toolRef]);
    } finally {
      state.close();
    }

    await runWorker(workspaceDir);
    const manager = new RuntimeStateManager({ workspaceDir });
    await manager.initialize();
    try {
      const scribe = (await manager.listTasks()).find((task) => task.taskKind === 'scribe' && task.channel !== 'prompt');
      expect(scribe, 'code-rule scribe missing').toBeTruthy();
      expect(String(scribe?.diagnosticJson ?? '')).not.toContain('source_rule_waiting_for_evidence');
    } finally {
      await manager.close();
    }
  } finally {
    await disposePainSignalBridgesForWorkspace(workspaceDir).catch(() => undefined);
    await world.close();
  }
}, 180_000);

it('stall inbox keeps the host source beside the numeric tool call', async () => {
  vi.stubEnv('PD_GOLDEN_TEST_KEY', 'fixture-only');
  const world = createGoldenPainWorkspace();
  const { workspaceDir } = world;
  try {
    const host = 'codex' as const;
    const session = 'stall-session';
    const rollout = 'stall-rollout';
    recordConversationIngestionConsent(workspaceDir, host, {
      decision: 'granted', decidedVia: 'pd_console',
      disclosureVersion: CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST[host],
    });
    const now = new Date();
    world.withTrajectory((db) => {
      for (const ordinal of [1, 2, 3]) {
        db.prepare('INSERT INTO tool_calls (session_id, turn_id, tool_name, outcome, error_type, error_message, params_json, created_at, host_kind, tool_use_id, project_dir) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(session, 'turn-' + ordinal, 'apply_patch', 'failure', 'patch_failed', 'hunk failed', JSON.stringify({ file_path: 'a.ts' }), now.toISOString(), host, 'tu-' + ordinal, workspaceDir);
      }
    });
    ingestGovernanceObservations({
      workspaceDir, now,
      rollout: { hostKind: host, rolloutIdentity: rollout, rootSessionId: session },
      observations: [1, 2, 3].map((ordinal) => ({
        hostKind: host, rolloutIdentity: rollout, rootSessionId: session, hostTurnId: 'turn-' + ordinal,
        kind: 'tool_call' as const, logicalObservationKey: `${host}|${rollout}|turn-${ordinal}|tool`,
        recordOrdinal: ordinal, recordByteStart: ordinal * 100, toolUseId: 'tu-' + ordinal,
        source: 'transcript' as const, completeness: 'complete' as const, observedAt: now.toISOString(),
      })),
    });
    expect(detectAndAdmitTrajectoryStall({ workspaceDir, hostKind: host, sessionId: session, now })).toMatchObject({ ok: true, disposition: 'inbox_candidate' });
    const inbox = listPainInboxItems({ workspaceDir, now });
    if (!inbox.ok || !inbox.items[0]) throw new Error('no inbox item');
    const approved = await admitOwnerApprovedInboxCandidate({ workspaceDir, itemId: inbox.items[0].id, now });
    expect(approved).toMatchObject({ ok: true, disposition: 'inbox_approved' });

    const latest = world.withTrajectory((db) => db.prepare(
      "SELECT id, tool_use_id FROM tool_calls WHERE host_kind = 'codex' ORDER BY id DESC LIMIT 1",
    ).get() as { id: number; tool_use_id: string });
    const hostRef = `governance_observation:codex|${rollout}|turn-3|tool`;
    const toolRef = `tool_call:${latest.id}`;
    expect(latest.tool_use_id).toBe('tu-3');

    const manager = new RuntimeStateManager({ workspaceDir });
    await manager.initialize();
    try {
      const task = (await manager.listTasks()).find((item) => item.taskKind === 'diagnostician');
      const diagnostic = JSON.parse(String(task?.diagnosticJson ?? '{}')) as { evidence?: Array<{ sourceRef?: string }> };
      expect(diagnostic.evidence?.map((entry) => entry.sourceRef)).toEqual([hostRef, toolRef]);
    } finally {
      await manager.close();
    }
  } finally {
    await world.close();
  }
}, 60_000);
