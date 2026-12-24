/**
 * The durable handoff after a successful diagnosis belongs to every worker.
 * Only the interruption boundary is seeded; all candidate post-processing
 * and the host cycle below run with their real SQLite and ledger stores.
 */
import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  createRuntimeStateHandle, getDefaultPdConfig, PrincipleTreeLedgerAdapter, SqliteConnection,
} from '@principles/core/runtime';
import { evaluatePainIngress } from '../../principles-core/src/runtime/pain-ingress.js';
import { buildDiagnosticJson } from '../../principles-core/src/runtime/pain-signal-ingress-helpers.js';
import { SqliteDiagnosticianCommitter } from '../../principles-core/src/runtime/store/commit/diagnostician-committer.js';
import { runOpenClawWorkspaceWorkerCycle } from '../../openclaw-plugin/src/openclaw-worker.js';
import { runWorkbuddyWorkspaceWorkerCycle } from '../../workbuddy-adapter/src/worker/workspace-worker.js';
import { runCodexWorkspaceWorkerCycle } from '../../codex-adapter/src/worker/workspace-worker.js';
import { createGoldenPainWorkspace } from './helpers/golden-pain-workspace.js';

const PAIN = 'pain_router_interrupted';
const PARENT = 'diagnosis_' + PAIN;
const ROUTER = 'diag_router-' + PARENT;
const RUN = 'fixture-router-run';
const additionalIds = (suffix: string) => {
  const painId = `${PAIN}-${suffix}`;
  const parent = `diagnosis_${painId}`;
  return { painId, parent, router: `diag_router-${parent}`, run: `${RUN}-${suffix}` };
};
const baseIds = { painId: PAIN, parent: PARENT, router: ROUTER, run: RUN };
const output = {
  schemaVersion: 'diagnostician-output-v2', valid: true, diagnosisId: 'diag-router-real',
  summary: 'router summary', rootCause: 'router root cause', violatedPrinciples: [],
  evidence: [{ sourceRef: 'trace-router-1', note: 'router evidence' }],
  recommendations: [{
    kind: 'principle', description: 'Confirm the public contract before renaming it',
    abstractedPrinciple: 'Confirm the public contract before renaming it', recommendationRef: 'principle-1',
  }],
  confidence: 0.9,
} as const;
type Host = 'openclaw' | 'workbuddy' | 'codex';
type World = ReturnType<typeof createGoldenPainWorkspace>;
let world: World | undefined;

afterEach(async () => {
  try { await world?.close(); }
  finally { world = undefined; vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); }
});

async function seed(host: Host, options: { siblings?: boolean; automatic?: boolean } = {}) {
  const setup = createGoldenPainWorkspace(host);
  world = setup;
  const { workspaceDir, root } = setup;
  const isolatedHome = path.join(root, 'runtime-home');
  fs.mkdirSync(isolatedHome, { recursive: true });
  for (const name of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'WORKBUDDY_CONFIG_DIR', 'CODEBUDDY_CONFIG_DIR', 'OPENCLAW_HOME', 'OPENCLAW_STATE_DIR']) {
    vi.stubEnv(name, isolatedHome);
  }
  vi.stubEnv('PD_GOLDEN_TEST_KEY', 'local-placeholder');
  const fetch = vi.fn(() => { throw new Error('this fixture cannot call a provider'); });
  vi.stubGlobal('fetch', fetch);
  const config = getDefaultPdConfig();
  config.features['host.codex'].enabled = true;
  config.features['host.workbuddy'].enabled = true;
  config.features['openclaw_diagnostician_consumer'].enabled = true;
  config.features.automatic_pain_submission = { category: 'quiet', enabled: false };
  config.runtimeProfiles['pd.default'] = {
    type: 'pi-ai', provider: 'test-provider', model: 'synthetic', apiKeyEnv: 'PD_GOLDEN_TEST_KEY', baseUrl: 'http://127.0.0.1:9/v1',
  };
  config.internalAgents.defaultRuntime = 'pd.default';
  for (const key of Object.keys(config.internalAgents.agents) as Array<keyof typeof config.internalAgents.agents>) {
    config.internalAgents.agents[key] = { enabled: key === 'diagnostician', runtimeProfile: 'pd.default' };
  }
  config.internalAgents.agents.diagnostician = { enabled: true, runtimeProfile: 'pd.default' };
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
  await commitInterruptedDiagnosis(workspaceDir, baseIds, options);
  return { workspaceDir, isolatedHome, fetch, config };
}

async function commitInterruptedDiagnosis(
  workspaceDir: string,
  ids: typeof baseIds,
  options: { siblings?: boolean; automatic?: boolean; canonical?: 'valid' | 'contradictory'; additionalCount?: number } = {},
): Promise<void> {
  const { painId, parent, router, run } = ids;
  const diagnosisOutput = { ...output, diagnosisId: `diag-${run}`, violatedPrinciples: [], evidence: [...output.evidence], recommendations: [
    ...(run === RUN ? output.recommendations : [{
      kind: 'principle' as const, description: 'Measure the door frame before ordering the replacement',
      abstractedPrinciple: 'Measure the door frame before ordering the replacement', recommendationRef: 'principle-new',
    }]),
    ...(options.siblings === true ? [{ kind: 'principle' as const, description: 'Ask before publishing a draft announcement',
      abstractedPrinciple: 'Ask before publishing a draft announcement', recommendationRef: 'principle-2' }] : []),
    ...Array.from({ length: options.additionalCount ?? 0 }, (_, i) => ({
      kind: 'principle' as const,
      description: `Verify measurement ${i} before ordering the replacement part`,
      abstractedPrinciple: `Verify measurement ${i} before ordering the replacement part`,
      recommendationRef: `additional-principle-${i}`,
    })),
  ] };
  const handle = await createRuntimeStateHandle({ workspaceDir, bootstrapIfMissing: false });
  try {
    const state = handle.stateManager;
    let diagnosticJson = JSON.stringify({
      sourcePainId: painId, reasonSummary: 'synthetic pain', source: options.automatic === true ? 'hook' : 'manual', severity: 'moderate',
      sessionIdHint: null, agentIdHint: null, provenance: options.automatic === true ? 'automatic_hook' : 'owner_reported_no_host_trace', provenanceReason: 'synthetic test',
      evidence: [{ sourceRef: 'trace-1', note: 'original evidence' }], workspaceDir: null,
    });
    if (options.canonical !== undefined) {
      const decision = evaluatePainIngress({
        identity: { kind: 'host_observation', observationId: painId },
        painType: 'user_frustration', source: 'user_correction', reason: 'Synthetic correction', score: 70,
        origin: { kind: 'automatic_hook', source: 'workbuddy:user_prompt_submit' },
        correlation: { status: 'bound', hostKind: 'workbuddy', sessionId: 'fixture-session' },
        evidence: { status: 'available', entries: [{ kind: 'behavior_trace', sourceRef: 'trace-1', note: 'original evidence' }] },
      });
      if (decision.action !== 'submit') throw new Error('expected a valid host report');
      diagnosticJson = buildDiagnosticJson({
        ...decision.legacy,
        // A persisted disagreement still follows the old diagnostic path.
        ...(options.canonical === 'contradictory' ? { evidence: [] } : {}),
      }, workspaceDir);
    }
    await state.createTask({ taskId: parent, taskKind: 'diagnostician', inputRef: painId,
      status: 'succeeded', attemptCount: 1, maxAttempts: 3, diagnosticJson });
    await state.createTask({ taskId: router, taskKind: 'diag_router', inputRef: parent, status: 'succeeded', attemptCount: 1, maxAttempts: 3 });
    const now = new Date().toISOString();
    await state.runStore.createRun({ runId: run, taskId: router, runtimeKind: 'pi-ai', attemptNumber: 1, executionStatus: 'succeeded',
      startedAt: now, endedAt: now, outputPayload: JSON.stringify(diagnosisOutput) });
    const connection = new SqliteConnection(workspaceDir);
    try {
      const commit = await new SqliteDiagnosticianCommitter(connection).commit({
        runId: run, taskId: router, idempotencyKey: `commit-${run}`,
        output: diagnosisOutput,
      });
      expect(commit.candidateCount).toBe(diagnosisOutput.recommendations.length);
    } finally { connection.close(); }
  } finally { await handle.close(); }
}

async function read(workspaceDir: string, { parent, router } = baseIds) {
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const state = handle.stateManager;
    const candidates = await state.getCandidatesByTaskId(parent);
    const [candidate] = candidates;
    if (candidates.length !== 1 || candidate === undefined) throw new Error('expected one fixture candidate');
    const admission = await state.getAdmissionDocument(candidate.candidateId);
    if (!admission.ok) throw new Error('expected readable admission');
    const ledger = new PrincipleTreeLedgerAdapter({ stateDir: path.join(workspaceDir, '.state') });
    return {
      id: candidate.candidateId,
      status: candidate.status,
      processing: admission.document?.processing ?? null,
      ledgerId: ledger.existsForCandidate(candidate.candidateId)?.id ?? null,
      dreamers: (await state.listTasks({ taskKind: 'dreamer' })).map(row => row.taskId),
      diagnosisRuns: [...await state.getRunsByTask(parent), ...await state.getRunsByTask(router)].map(run => run.runId),
      backlog: (await state.listDiagnosisPostProcessingBacklog({ limit: 10 })).eligible.map(row => row.candidateId),
    };
  } finally { await handle.close(); }
}

async function cycle(host: Host, fixture: { workspaceDir: string; isolatedHome: string }) {
  const opts = { workspaceDir: fixture.workspaceDir, idleTurnAuditor: null, now: new Date() };
  if (host === 'openclaw') {
    return runOpenClawWorkspaceWorkerCycle({
      ...opts, openclawAgentDbs: [],
      ownership: () => ({ status: 'service_host_owned', generation: 2, record: {
        state: 'service_host_owned', effectiveOwner: 'service_host', generation: 2, operationId: null,
        previousOwner: null, targetOwner: null, updatedAt: opts.now.toISOString(),
      } }),
    });
  }
  if (host === 'workbuddy') return runWorkbuddyWorkspaceWorkerCycle({ ...opts, stage2Classifier: null });
  return runCodexWorkspaceWorkerCycle({ ...opts, stage2Classifier: null, env: { CODEX_HOME: fixture.isolatedHome } });
}

it.each(['openclaw', 'workbuddy', 'codex'] as const)('%s resumes one interrupted succeeded diagnosis without running it again', async (host) => {
  const fixture = await seed(host);
  const before = await read(fixture.workspaceDir);
  expect(before).toMatchObject({ status: 'pending', ledgerId: null, dreamers: [], diagnosisRuns: [RUN], backlog: [before.id] });
  const resumed = await cycle(host, fixture);
  expect(resumed.mode).toBe('ready');
  expect(resumed.report?.postProcessing).toMatchObject({ resumedTaskIds: [PARENT], processedCount: 1, remainingCount: 0 });
  const completed = await read(fixture.workspaceDir);
  expect(completed).toMatchObject({ id: before.id, status: 'consumed', processing: { state: 'complete' },
    ledgerId: expect.any(String), dreamers: [expect.any(String)], diagnosisRuns: [RUN], backlog: [] });
  expect((await cycle(host, fixture)).report?.postProcessing).toMatchObject({ resumedTaskIds: [], processedCount: 0 });
  expect(await read(fixture.workspaceDir)).toEqual(completed);
  expect(fixture.fetch).not.toHaveBeenCalled();
});

it('WorkBuddy honors the saved backoff after temporary Dreamer storage failure, then resumes exactly once', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const fixture = await seed('workbuddy');
  const writer = new SqliteConnection(fixture.workspaceDir);
  try {
    writer.getDb().exec("CREATE TRIGGER fixture_refuse_dreamer BEFORE INSERT ON tasks WHEN NEW.task_kind='dreamer' BEGIN SELECT RAISE(ABORT, 'fixture temporarily unavailable'); END");
    await cycle('workbuddy', fixture);
    const failed = await read(fixture.workspaceDir);
    expect(failed).toMatchObject({
      processing: { state: 'in_progress', attempts: 1, lastFailure: { reason: expect.stringContaining('seed_failed:') } },
      status: 'consumed', ledgerId: expect.any(String), dreamers: [], diagnosisRuns: [RUN],
    });
    const retryAt = failed.processing?.nextRetryAt;
    if (retryAt === undefined) throw new Error('expected persisted retry deadline');
    writer.getDb().exec('DROP TRIGGER fixture_refuse_dreamer');
    expect((await cycle('workbuddy', fixture)).report?.postProcessing?.processedCount).toBe(0);
    expect(await read(fixture.workspaceDir)).toEqual(failed);
    vi.setSystemTime(new Date(retryAt));
    expect((await cycle('workbuddy', fixture)).report?.postProcessing?.resumedTaskIds).toEqual([PARENT]);
    const recovered = await read(fixture.workspaceDir);
    expect(recovered).toMatchObject({ ledgerId: failed.ledgerId, dreamers: [expect.any(String)],
      processing: { state: 'complete' }, diagnosisRuns: [RUN], backlog: [] });
    expect((await cycle('workbuddy', fixture)).report?.postProcessing?.processedCount).toBe(0);
    expect(await read(fixture.workspaceDir)).toEqual(recovered);
    expect(fixture.fetch).not.toHaveBeenCalled();
  } finally { writer.close(); }
});


async function readSiblingState(workspaceDir: string) {
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const state = handle.stateManager;
    const candidates = await state.getCandidatesByTaskId(PARENT);
    const pending = await Promise.all(candidates.map(async (row) => {
      const admission = await state.getAdmissionDocument(row.candidateId);
      if (!admission.ok) throw new Error('expected readable admission');
      return { id: row.candidateId, recommendation: row.sourceRecommendationJson,
        processing: admission.document?.processing ?? null };
    }));
    const a = pending.find(row => row.recommendation?.includes('principle-1'));
    const b = pending.find(row => row.recommendation?.includes('principle-2'));
    if (a === undefined || b === undefined) throw new Error('expected two distinct committed recommendations');
    return { a, b, dreamers: (await state.listTasks({ taskKind: 'dreamer' })).map(row => row.taskId),
      diagnosisRuns: [...await state.getRunsByTask(PARENT), ...await state.getRunsByTask(ROUTER)].map(row => row.runId),
    };
  } finally { await handle.close(); }
}

it('does not spend the same candidate retry twice when both siblings are selected', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const fixture = await seed('workbuddy', { siblings: true });
  const before = await readSiblingState(fixture.workspaceDir);
  const writer = new SqliteConnection(fixture.workspaceDir);
  try {
    writer.getDb().exec(`CREATE TABLE fixture_failed_dreamer (candidate_id TEXT NOT NULL);
      CREATE TRIGGER fixture_refuse_one_dreamer BEFORE INSERT ON tasks
      WHEN NEW.task_kind='dreamer' AND EXISTS (
        SELECT 1 FROM fixture_failed_dreamer WHERE instr(NEW.task_id, candidate_id)>0
      ) BEGIN SELECT RAISE(ABORT, 'single fixture backoff'); END`);
    writer.getDb().prepare('INSERT INTO fixture_failed_dreamer (candidate_id) VALUES (?)').run(before.a.id);
    const batch = await cycle('workbuddy', fixture);
    const first = await readSiblingState(fixture.workspaceDir);
    expect(batch.report?.postProcessing?.resumedTaskIds).toEqual([PARENT]);
    expect(first.b.processing).toMatchObject({ state: 'complete' });
    expect(first.dreamers).toHaveLength(1);
    expect(first.a.processing).toMatchObject({ state: 'in_progress', attempts: 1,
      lastFailure: { reason: expect.stringContaining('seed_failed:') },
      nextRetryAt: new Date(Date.now() + 120_000).toISOString(),
    });
    const retryAt = first.a.processing?.nextRetryAt;
    if (retryAt === undefined) throw new Error('expected persisted retry deadline');
    writer.getDb().exec('DROP TRIGGER fixture_refuse_one_dreamer');
    // Another worker may encounter a still-due sibling under this exact parent
    // (e.g. when the original continuation stopped just before finalizing it).
    // Its earlier parent selection cannot authorize A before A's retry time.
    const handle = await createRuntimeStateHandle({ workspaceDir: fixture.workspaceDir, bootstrapIfMissing: false });
    try {
      await handle.stateManager.updateAdmissionProcessing(first.b.id, { state: 'in_progress', attempts: 0 });
    } finally { await handle.close(); }
    expect((await cycle('workbuddy', fixture)).report?.postProcessing?.resumedTaskIds).toEqual([PARENT]);
    const waiting = await readSiblingState(fixture.workspaceDir);
    expect(waiting.a).toEqual(first.a);
    expect(waiting.b.processing).toMatchObject({ state: 'complete' });
    expect(waiting.dreamers).toEqual(first.dreamers);
    vi.setSystemTime(new Date(retryAt));
    await cycle('workbuddy', fixture);
    const final = await readSiblingState(fixture.workspaceDir);
    expect(final.a.processing).toMatchObject({ state: 'complete' });
    expect(final.b.processing).toMatchObject({ state: 'complete' });
    expect(final.dreamers).toHaveLength(2);
    expect(final.diagnosisRuns).toEqual([RUN]);
    expect((await cycle('workbuddy', fixture)).report?.postProcessing?.processedCount).toBe(0);
    expect(await readSiblingState(fixture.workspaceDir)).toEqual(final);
    expect(fixture.fetch).not.toHaveBeenCalled();
  } finally { writer.close(); }
});


it('keeps the existing automatic pain authority when workers alternate in the same workspace', async () => {
  const fixture = await seed('openclaw', { automatic: true });
  const original = await read(fixture.workspaceDir);
  for (const host of ['openclaw', 'workbuddy', 'codex'] as const) {
    const result = await cycle(host, fixture);
    expect(result.report?.postProcessing).toMatchObject({ resumedTaskIds: [],
      blocked: [{ candidateId: original.id, reason: 'auto_pain_unauthorized' }],
    });
    expect(await read(fixture.workspaceDir)).toEqual(original);
  }
  expect(fixture.fetch).not.toHaveBeenCalled();
});

it.each(['openclaw', 'workbuddy', 'codex'] as const)(
  '%s continues an eligible Owner diagnosis behind two paused automatic diagnoses across cycles',
  async (host) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const fixture = await seed(host, { automatic: true });
    const { workspaceDir } = fixture;
    const secondIds = additionalIds('second-auto');
    const ownerIds = additionalIds('owner');
    vi.setSystemTime(Date.now() + 1_000);
    await commitInterruptedDiagnosis(workspaceDir, secondIds, { canonical: 'valid' });
    vi.setSystemTime(Date.now() + 1_000);
    await commitInterruptedDiagnosis(workspaceDir, ownerIds);
    const first = await read(workspaceDir);
    const second = await read(workspaceDir, secondIds);
    const owner = await read(workspaceDir, ownerIds);
    expect(owner).toMatchObject({ status: 'pending', ledgerId: null, dreamers: [],
      diagnosisRuns: [ownerIds.run], backlog: [first.id, second.id, owner.id] });

    const expectedPaused = [first.id, second.id].map((candidateId) => ({ candidateId, reason: 'auto_pain_unauthorized' }));
    const result = await cycle(host, fixture);
    expect(result.mode).toBe('ready');
    expect(result.report?.postProcessing).toMatchObject({
      resumedTaskIds: [ownerIds.parent], processedCount: 1, remainingCount: 0, blocked: expectedPaused,
    });
    const completed = await read(workspaceDir, ownerIds);
    expect(completed).toMatchObject({ status: 'consumed', processing: { state: 'complete' },
      ledgerId: expect.any(String), dreamers: [expect.any(String)], diagnosisRuns: [ownerIds.run] });
    vi.setSystemTime(Date.now() + 65_000);
    expect((await cycle(host, fixture)).report?.postProcessing).toMatchObject({
      resumedTaskIds: [], processedCount: 0, remainingCount: 0, blocked: expectedPaused,
    });
    expect(await read(workspaceDir, ownerIds)).toEqual(completed);
    for (const [actual, original] of [[await read(workspaceDir), first], [await read(workspaceDir, secondIds), second]]) {
      expect(actual).toMatchObject({ id: original.id, status: 'pending', processing: null,
        ledgerId: null, diagnosisRuns: original.diagnosisRuns });
    }
    expect(fixture.fetch).not.toHaveBeenCalled();
  },
);

it('keeps a fully paused queue untouched, then resumes the original entries after authorization returns', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const fixture = await seed('workbuddy', { automatic: true });
  const { workspaceDir } = fixture;
  const secondIds = additionalIds('second-auto');
  vi.setSystemTime(Date.now() + 1_000);
  await commitInterruptedDiagnosis(workspaceDir, secondIds, { automatic: true });
  const first = await read(workspaceDir);
  const second = await read(workspaceDir, secondIds);
  const paused = [first.id, second.id].map((candidateId) => ({ candidateId, reason: 'auto_pain_unauthorized' }));
  expect((await cycle('workbuddy', fixture)).report?.postProcessing).toMatchObject({
    resumedTaskIds: [], processedCount: 0, remainingCount: 0, blocked: paused,
  });
  expect(await read(workspaceDir)).toEqual(first);
  expect(await read(workspaceDir, secondIds)).toEqual(second);

  fixture.config.features.automatic_pain_submission = { category: 'quiet', enabled: true };
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(fixture.config));
  expect((await cycle('workbuddy', fixture)).report?.postProcessing).toMatchObject({
    resumedTaskIds: [PARENT, secondIds.parent], processedCount: 2, remainingCount: 0,
  });
  const resumedFirst = await read(workspaceDir);
  const resumedSecond = await read(workspaceDir, secondIds);
  expect(resumedFirst).toMatchObject({ id: first.id, diagnosisRuns: first.diagnosisRuns,
    processing: { state: 'complete' }, status: 'consumed', ledgerId: expect.any(String), backlog: [] });
  expect(resumedSecond).toMatchObject({ id: second.id, diagnosisRuns: second.diagnosisRuns,
    processing: { state: 'complete' }, status: 'consumed', ledgerId: expect.any(String), backlog: [] });
  expect(resumedFirst.dreamers).toHaveLength(2);
  expect((await cycle('workbuddy', fixture)).report?.postProcessing?.processedCount).toBe(0);
  expect(await read(workspaceDir)).toEqual(resumedFirst);
  expect(await read(workspaceDir, secondIds)).toEqual(resumedSecond);
  expect(fixture.fetch).not.toHaveBeenCalled();
});

it('filters before the report page and preserves the existing invalid-claim diagnostic path', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const fixture = await seed('workbuddy', { automatic: true });
  const { workspaceDir } = fixture;
  const historical = additionalIds('large-paused');
  const invalid = additionalIds('invalid');
  const owner = additionalIds('owner');
  vi.setSystemTime(Date.now() + 1_000);
  await commitInterruptedDiagnosis(workspaceDir, historical, { canonical: 'valid', additionalCount: 200 });
  vi.setSystemTime(Date.now() + 1_000);
  await commitInterruptedDiagnosis(workspaceDir, invalid, { canonical: 'contradictory' });
  vi.setSystemTime(Date.now() + 1_000);
  await commitInterruptedDiagnosis(workspaceDir, owner);
  const invalidBefore = await read(workspaceDir, invalid);
  const result = await cycle('workbuddy', fixture);
  expect(result.report?.postProcessing).toMatchObject({ processedCount: 2, remainingCount: 0, resumedTaskIds: [owner.parent] });
  expect(result.report?.postProcessing?.blocked).toContainEqual({
    candidateId: invalidBefore.id, reason: 'ingress_payload_mismatch:evidence_count',
  });
  expect(await read(workspaceDir, invalid)).toMatchObject({
    id: invalidBefore.id, status: 'pending', ledgerId: null,
    processing: { state: 'exhausted' }, diagnosisRuns: [invalid.run],
  });
  expect(await read(workspaceDir, owner)).toMatchObject({
    status: 'consumed', processing: { state: 'complete' }, ledgerId: expect.any(String),
    dreamers: [expect.any(String)], diagnosisRuns: [owner.run],
  });
  expect(fixture.fetch).not.toHaveBeenCalled();
});
