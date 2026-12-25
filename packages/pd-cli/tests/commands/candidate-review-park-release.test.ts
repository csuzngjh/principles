/**
 * Phase 7.2 B2 — Owner release of a persisted reuse park, through the REAL
 * `pd candidate review` handler (cli-7 wiring).
 *
 * Contract under test (LEDGER_WRITE_SAFETY_SPEC §4.2 / §4.4):
 *   - `pd candidate intake` (automatic path, real handler, gate NOT
 *     configured) REPLAYS a persisted park instead of creating — the park
 *     outlives both the gate configuration and the process that produced it;
 *   - `--decide reuse` releases the park with a durable audit (admission
 *     evaluation record carrying the VERIFIED Owner identity, reason, time
 *     and released-park context), clears processing, resolves via the
 *     existing reuseEvidence mechanism;
 *   - `--decide create` releases the park with the same audit and then
 *     creates the Principle (the Owner's explicit override);
 *   - re-running a completed decision is idempotent (single release record);
 *   - an unreadable admission document cannot smuggle a decision through:
 *     the write-gate pre-check refuses before anything is written.
 *
 * The park fixture is persisted DIRECTLY (updateAdmissionProcessing) — the
 * service-side park creation is covered by the principles-core
 * candidate-intake-park-persistence suite; no LLM is involved anywhere here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { join } from 'path';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';

const { mockResolveOwnerIdentity } = vi.hoisted(() => ({
  mockResolveOwnerIdentity: vi.fn(),
}));

vi.mock('@principles/core/runtime', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveOwnerIdentity: mockResolveOwnerIdentity,
}));

import { handleCandidateReview, handleCandidateIntake } from '../../src/commands/candidate.js';
import { RuntimeStateManager, CandidateIntakeService, ADMISSION_POLICY_VERSION, fingerprintAdmissionMaterial } from '@principles/core/runtime';
import type { AdmissionEvaluationRecord } from '@principles/core/runtime';
import { runSucceededDiagnosisPostProcessing, createConsentLedgerSourceMaterialAuthorization } from '@principles/host-runtime';
import { loadPdConfig } from '../../src/services/pd-config-loader.js';
import { addPrincipleToLedger, loadLedger, updatePrinciple } from '@principles/core/principle-tree-ledger';
import type { LedgerPrinciple } from '@principles/core/principle-tree-ledger';
import { REUSE_PARK_RELEASE_POLICY_VERSION } from '../../src/services/reuse-park-release.js';

let workspaceDir: string;
let stateManager: RuntimeStateManager;
let consoleLogSpy: ReturnType<typeof vi.spyOn>;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
let exitSpy: ReturnType<typeof vi.spyOn>;

const CANDIDATE_TEXT = '任何结论必须由可观察证据背书，无查验则显式降级为推断。';

async function resumeHostBacklog() {
  const config = loadPdConfig(workspaceDir);
  const effective = config.ok ? config.effective : config.defaults;
  vi.stubEnv('PD_TAIL_TEST_KEY', 'not-a-real-key');
  const effectiveConfig = { ...effective, config: { ...effective.config,
    internalAgents: { ...effective.config.internalAgents,
      agents: { ...effective.config.internalAgents.agents, diagnostician: { enabled: true, runtimeProfile: 'tail-test' } } },
    runtimeProfiles: { ...effective.config.runtimeProfiles, 'tail-test': {
      type: 'pi-ai' as const, provider: 'openai', model: 'stub', apiKeyEnv: 'PD_TAIL_TEST_KEY', baseUrl: 'http://127.0.0.1:1/v1' } } } };
  return runSucceededDiagnosisPostProcessing({ workspaceDir,
    effectiveConfig, owner: 'integration-worker',
    sourceMaterialAuthorization: createConsentLedgerSourceMaterialAuthorization(workspaceDir), emitEvent: () => {} });
}

function makePrinciple(overrides: Partial<LedgerPrinciple> = {}): LedgerPrinciple {
  return {
    id: randomUUID(),
    version: 1,
    text: `${CANDIDATE_TEXT}（既有表述 ${randomUUID().slice(0, 8)}）`,
    triggerPattern: '在没有外部证据就做出确定性结论时',
    action: '先核验可观察状态再断言',
    status: 'active',
    priority: 'P1',
    scope: 'general',
    evaluability: 'manual_only',
    valueScore: 0.5,
    adherenceRate: 0.8,
    painPreventedCount: 0,
    derivedFromPainIds: [],
    ruleIds: [],
    conflictsWithPrincipleIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

async function seedPrincipleCandidate(): Promise<string> {
  const candidateId = randomUUID();
  const artifactId = randomUUID();
  const taskId = randomUUID();
  const now = new Date().toISOString();
  const recommendation = {
    kind: 'principle' as const,
    recommendationRef: 'principle-1',
    description: CANDIDATE_TEXT,
    triggerPattern: '在没有外部证据就做出确定性结论时',
    action: '先核验可观察状态再断言',
  };
  const v2Output = {
    schemaVersion: 'diagnostician-output-v2' as const,
    valid: true,
    diagnosisId: `diag-${candidateId}`,
    summary: 'seeded diagnosis',
    rootCause: 'People: seeded',
    violatedPrinciples: [],
    evidence: [{ sourceRef: 'seed:trace-1', note: 'seeded output evidence' }],
    recommendations: [recommendation],
    confidence: 0.9,
  };
  await stateManager.taskStore.createTask({
    taskId,
    taskKind: 'diagnostician',
    status: 'succeeded',
    attemptCount: 1,
    maxAttempts: 3,
    leaseOwner: undefined,
    leaseExpiresAt: undefined,
    lastError: undefined,
    inputRef: `pain-seed-${candidateId}`,
    resultRef: '',
    diagnosticJson: JSON.stringify({
      sourcePainId: `pain-seed-${candidateId}`,
      reasonSummary: 'seeded',
      source: 'manual',
      severity: 'moderate',
      sessionIdHint: null,
      agentIdHint: null,
      provenance: 'owner_reported_no_host_trace',
      provenanceReason: 'seeded fixture',
      evidence: [{ sourceRef: 'seed:trace-1', note: 'seeded evidence entry' }],
      workspaceDir: null,
    }),
  });
  const runId = randomUUID();
  await stateManager.runStore.createRun({
    runId,
    taskId,
    runtimeKind: 'openclaw',
    attemptNumber: 1,
    executionStatus: 'succeeded',
    startedAt: now,
    endedAt: now,
    outputPayload: JSON.stringify(v2Output),
  });
  await stateManager.recordPainDiagnosis({
    painId: `pain-${candidateId}`,
    taskId,
    diagnosisId: `diag-${candidateId}`,
    category: 'People',
    rootCause: 'People: seeded diagnosis for reuse evidence',
    evidence: [],
    confidence: 0.9,
    artifactId,
  });
  const db = new Database(join(workspaceDir, '.pd', 'state.db'));
  try {
    db.prepare('INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(artifactId, runId, taskId, 'diagnostician_output', JSON.stringify({ ...v2Output, trustedContextReceipt: { schemaVersion: 'router-context-v2' } }), now);
    db.prepare(`INSERT INTO principle_candidates
      (candidate_id, artifact_id, task_id, source_run_id, title, description, confidence,
       source_recommendation_json, idempotency_key, status, created_at, recommendation_kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 'principle')`)
      .run(candidateId, artifactId, taskId, runId, '测试候选', CANDIDATE_TEXT, 0.9, JSON.stringify(recommendation), `${artifactId}::prompt`, now);
    db.prepare('INSERT INTO commits (commit_id, task_id, run_id, artifact_id, idempotency_key, status, created_at) VALUES (?, ?, ?, ?, ?, \'committed\', ?)')
      .run(randomUUID(), taskId, runId, artifactId, `seed-${artifactId}`, now);
  } finally {
    db.close();
  }
  return candidateId;
}

/**
 * Persist a production-shaped reuse park: an ADMITTED full-gate evaluation
 * (what the bridge writes before intake — the CLI write gate re-checks it)
 * followed by the awaiting_owner / reuse_pending_owner processing record.
 */
async function parkCandidate(candidateId: string): Promise<void> {
  const materialFingerprint = fingerprintAdmissionMaterial([candidateId, 'park-fixture']);
  const gateEvaluation: AdmissionEvaluationRecord = {
    evaluationId: `ae_${fingerprintAdmissionMaterial([candidateId, materialFingerprint, ADMISSION_POLICY_VERSION]).slice(0, 16)}`,
    decision: 'admitted',
    reason: 'fixture: full admission gate admitted this candidate',
    nextAction: 'none',
    evaluatedAt: '2026-11-16T00:00:00.000Z',
    policyVersion: ADMISSION_POLICY_VERSION,
    provenance: 'fixture',
    inputEvidenceCount: 1,
    ownerStatementPresent: false,
    recommendationKind: 'principle',
    confidence: 0.9,
    materialFingerprint,
    materialSummary: { inputEvidenceCount: 1, outputEvidenceCount: 1, ownerStatementPresent: false },
  };
  const appended = await stateManager.appendAdmissionEvaluation(candidateId, gateEvaluation);
  if (appended.status === 'refused') throw new Error(`gate evaluation fixture failed: ${appended.reason}`);
  const ok = await stateManager.updateAdmissionProcessing(candidateId, {
    state: 'awaiting_owner',
    attempts: 0,
    blockedReason: 'reuse_pending_owner',
  });
  if (!ok) throw new Error('park fixture failed');
}

async function admissionOf(candidateId: string) {
  const doc = await stateManager.getAdmissionDocument(candidateId);
  if (!doc.ok) throw new Error(`admission document unreadable: ${doc.reason}`);
  return doc.document;
}

function printedStdout(): string {
  return consoleLogSpy.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
}

function printedJson(): unknown {
  return JSON.parse(printedStdout());
}

function candidateStatus(candidateId: string): string | null {
  const db = new Database(join(workspaceDir, '.pd', 'state.db'));
  try {
    const row = db.prepare('SELECT status FROM principle_candidates WHERE candidate_id = ?').get(candidateId) as { status: string } | undefined;
    return row?.status ?? null;
  } finally {
    db.close();
  }
}

describe('Phase 7.2 B2 — persisted reuse park: automatic replay + Owner release', () => {
  beforeEach(async () => {
    workspaceDir = join(process.env.TEMP ?? '.', `pd-park-release-${randomUUID()}`);
    mkdirSync(join(workspaceDir, '.pd'), { recursive: true });
    stateManager = new RuntimeStateManager({ workspaceDir });
    await stateManager.initialize();
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as () => never);
    mockResolveOwnerIdentity.mockReturnValue({ ownerId: 'owner-1', credentialId: 'cred-1', source: 'file' });
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
    try { stateManager.close(); } catch { /* best effort */ }
    try { rmSync(workspaceDir, { recursive: true, force: true }); } catch { /* best effort */ }
    mockResolveOwnerIdentity.mockReset();
  });

  it('the REAL intake handler replays a persisted park — no create even with the gate unconfigured', async () => {
    const candidateId = await seedPrincipleCandidate();
    await parkCandidate(candidateId);

    await handleCandidateIntake({ candidateId, workspace: workspaceDir, json: true });

    expect(exitSpy).not.toHaveBeenCalled();
    const parsed = printedJson() as { status: string; reason: string; nextAction: string };
    expect(parsed.status).toBe('review_required');
    expect(parsed.reason).toBe('reuse_review_required');
    expect(parsed.nextAction).toContain('pd candidate review --candidate-id');

    // Nothing was created, nothing consumed, the park survived verbatim.
    expect(candidateStatus(candidateId)).toBe('pending');
    const principles = loadLedger(join(workspaceDir, '.state')).tree.principles;
    expect(Object.keys(principles)).toHaveLength(0);
    expect((await admissionOf(candidateId))?.processing).toMatchObject({
      state: 'awaiting_owner',
      blockedReason: 'reuse_pending_owner',
    });
  });

  it('T-P5a: --decide reuse releases the park with a durable audit and resolves via reuseEvidence', async () => {
    const existing = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const candidateId = await seedPrincipleCandidate();
    await parkCandidate(candidateId);

    await handleCandidateReview({
      candidateId,
      workspace: workspaceDir,
      decide: 'reuse',
      principleId: existing.id,
      reason: 'owner confirms the duplicate mapping',
      json: true,
    });

    expect(exitSpy).not.toHaveBeenCalled();

    // 1. The release audit is durable and identifies the real operator.
    const doc = await admissionOf(candidateId);
    const release = doc?.evaluations.find((e) => e.policyVersion === REUSE_PARK_RELEASE_POLICY_VERSION);
    expect(release).toBeDefined();
    expect(release?.decision).toBe('admitted');
    expect(release?.provenance).toContain('owner=owner-1');
    expect(release?.provenance).toContain('source=file');
    expect(release?.reason).toContain('owner confirms the duplicate mapping');

    // 2. The typed decision is applied and the park is cleared (terminal).
    expect(doc?.ownerDecisions?.[0]).toMatchObject({
      decision: 'reuse',
      selectedPrincipleId: existing.id,
      executionStatus: 'applied',
      ownerId: 'owner-1',
      identitySource: 'file',
    });
    expect(doc?.ownerDecisions?.[0]?.resultingPrincipleId).toBe(existing.id);
    expect(doc?.processing?.state).toBe('complete');

    // 3. The resolution is the standard reuseEvidence mechanism.
    const stored = loadLedger(join(workspaceDir, '.state')).tree.principles[existing.id];
    expect(stored?.reuseEvidence).toHaveLength(1);
    expect(stored?.reuseEvidence?.[0]).toMatchObject({
      candidateId,
      decision: 'reuse',
      actor: { kind: 'owner', id: 'owner-1' },
    });
    expect(candidateStatus(candidateId)).toBe('consumed');
    expect(Object.keys(loadLedger(join(workspaceDir, '.state')).tree.principles)).toHaveLength(1);
  });

  it('reports the exact two completed reuse receipts after their shared principle is retired, without rerunning them', async () => {
    const stateDir = join(workspaceDir, '.state');
    const existing = makePrinciple();
    addPrincipleToLedger(stateDir, existing);
    const first = await seedPrincipleCandidate();
    const second = await seedPrincipleCandidate();
    await parkCandidate(first);
    await parkCandidate(second);
    const decide = (candidateId: string, reason = 'Owner confirms prior recurrence') => handleCandidateReview({
      candidateId, workspace: workspaceDir, decide: 'reuse', principleId: existing.id, reason, json: true,
    });

    await decide(first);
    updatePrinciple(stateDir, existing.id, { version: 2, text: `${existing.text}（二次确认）` });
    await decide(second);
    expect(exitSpy).not.toHaveBeenCalled();
    const firstAdmission = await admissionOf(first);
    const secondAdmission = await admissionOf(second);
    const firstId = firstAdmission?.ownerDecisions?.[0]?.decisionId;
    const secondId = secondAdmission?.ownerDecisions?.[0]?.decisionId;
    expect(firstAdmission?.ownerDecisions?.[0]).toMatchObject({ decisionId: expect.any(String), executionStatus: 'applied' });
    expect(secondAdmission?.ownerDecisions?.[0]).toMatchObject({ decisionId: expect.any(String), executionStatus: 'applied' });
    expect(firstId).not.toBe(secondId);

    updatePrinciple(stateDir, existing.id, { status: 'archived' });
    const retired = loadLedger(stateDir).tree.principles[existing.id];
    expect(retired).toMatchObject({ status: 'archived', version: 2 });
    expect(retired?.reuseEvidence).toHaveLength(2);

    const exit = new Error('synthetic CLI exit');
    exitSpy.mockImplementation(() => { throw exit; });
    for (const [candidateId, decisionId] of [[first, firstId], [second, secondId]] as const) {
      consoleLogSpy.mockClear();
      await decide(candidateId);
      expect(printedJson()).toMatchObject({ candidateId, decisionId, status: 'already_applied', resultingPrincipleId: existing.id });
    }
    expect(exitSpy).not.toHaveBeenCalled();

    consoleLogSpy.mockClear();
    await expect(decide(first, 'a different reason is not the original decision')).rejects.toBe(exit);
    expect(printedJson()).toMatchObject({ status: 'refused', error: expect.stringContaining('not in the current reuse proposal') });

    const pending = await seedPrincipleCandidate();
    await parkCandidate(pending);
    const pendingAdmission = await admissionOf(pending);
    consoleLogSpy.mockClear();
    await expect(decide(pending)).rejects.toBe(exit);
    expect(printedJson()).toMatchObject({ status: 'refused', error: expect.stringContaining('not in the current reuse proposal') });
    expect(await admissionOf(pending)).toEqual(pendingAdmission);
    expect(await admissionOf(first)).toEqual(firstAdmission);
    expect(await admissionOf(second)).toEqual(secondAdmission);
    expect(loadLedger(stateDir).tree.principles[existing.id]).toEqual(retired);
  });

  it('a DIFFERENT Owner cannot claim a completed reuse receipt — refused, nothing written', async () => {
    const stateDir = join(workspaceDir, '.state');
    const existing = makePrinciple();
    addPrincipleToLedger(stateDir, existing);
    const candidateId = await seedPrincipleCandidate();
    await parkCandidate(candidateId);

    await handleCandidateReview({
      candidateId, workspace: workspaceDir, decide: 'reuse', principleId: existing.id,
      reason: 'Owner confirms prior recurrence', json: true,
    });
    expect(exitSpy).not.toHaveBeenCalled();
    const appliedAdmission = await admissionOf(candidateId);
    expect(appliedAdmission?.ownerDecisions?.[0]).toMatchObject({
      decision: 'reuse', ownerId: 'owner-1', executionStatus: 'applied',
    });

    // The fix makes the exact historical receipt reachable for the ORIGINAL
    // Owner even after the principle left the current shortlist. The
    // decisionId binds the Owner identity, so a different identity hashes a
    // DIFFERENT decisionId and the already_applied branch must stay closed
    // for them — they get the ordinary INV-R08 refusal, not the receipt.
    updatePrinciple(stateDir, existing.id, { status: 'archived' });
    const ledgerDuring = loadLedger(stateDir).tree.principles[existing.id];
    mockResolveOwnerIdentity.mockReturnValue({ ownerId: 'owner-2', credentialId: 'cred-2', source: 'env' });
    const exit = new Error('synthetic CLI exit');
    exitSpy.mockImplementation(() => { throw exit; });

    consoleLogSpy.mockClear();
    await expect(handleCandidateReview({
      candidateId, workspace: workspaceDir, decide: 'reuse', principleId: existing.id,
      reason: 'Owner confirms prior recurrence', json: true,
    })).rejects.toBe(exit);
    // Structured refusal with nextAction (cli-1/cli-6), exit stops (cli-2).
    expect(printedJson()).toMatchObject({
      status: 'refused',
      decision: 'reuse',
      error: expect.stringContaining('not in the current reuse proposal'),
      nextAction: expect.stringContaining('pd candidate review'),
    });
    expect(exitSpy).toHaveBeenCalledWith(1);

    // No additional writes: admission document and ledger are unchanged.
    expect(await admissionOf(candidateId)).toEqual(appliedAdmission);
    expect(loadLedger(stateDir).tree.principles[existing.id]).toEqual(ledgerDuring);
    expect(candidateStatus(candidateId)).toBe('consumed');
  });

  it('a mismatched verdict on a completed reuse is refused — the applied receipt stays governing', async () => {
    const stateDir = join(workspaceDir, '.state');
    const existing = makePrinciple();
    addPrincipleToLedger(stateDir, existing);
    const candidateId = await seedPrincipleCandidate();
    await parkCandidate(candidateId);

    await handleCandidateReview({
      candidateId, workspace: workspaceDir, decide: 'reuse', principleId: existing.id,
      reason: 'Owner confirms prior recurrence', json: true,
    });
    expect(exitSpy).not.toHaveBeenCalled();
    const appliedAdmission = await admissionOf(candidateId);
    const appliedId = appliedAdmission?.ownerDecisions?.[0]?.decisionId;
    expect(appliedAdmission?.ownerDecisions?.[0]).toMatchObject({ decision: 'reuse', executionStatus: 'applied' });
    const ledgerDuring = loadLedger(stateDir).tree.principles[existing.id];

    // A DIFFERENT verdict hashes a different decisionId — it can never match
    // the applied receipt. Phase A records the (durable, recoverable) intent,
    // then Phase B refuses it against the applied governing decision.
    const exit = new Error('synthetic CLI exit');
    exitSpy.mockImplementation(() => { throw exit; });
    consoleLogSpy.mockClear();
    await expect(handleCandidateReview({
      candidateId, workspace: workspaceDir, decide: 'create',
      reason: 'Owner confirms prior recurrence', json: true,
    })).rejects.toBe(exit);
    expect(printedJson()).toMatchObject({
      status: 'refused',
      decision: 'create',
      error: expect.stringContaining('owner_decision_conflicts_applied'),
      nextAction: expect.stringContaining('different verdict already governs'),
    });
    expect(exitSpy).toHaveBeenCalledWith(1);

    // The applied reuse receipt is untouched and stays the governing verdict;
    // the refused intent is the ONLY additional record (no release audit, no
    // ledger write, no processing change, no second release record).
    const after = await admissionOf(candidateId);
    const decisions = after?.ownerDecisions ?? [];
    expect(decisions).toHaveLength(2);
    expect(decisions[0]).toMatchObject({ decisionId: appliedId, decision: 'reuse', executionStatus: 'applied' });
    expect(decisions[1]).toMatchObject({ decision: 'create', ownerId: 'owner-1', executionStatus: 'pending' });
    expect(after?.evaluations.filter((e) => e.policyVersion === REUSE_PARK_RELEASE_POLICY_VERSION)).toHaveLength(1);
    expect(after?.processing?.state).toBe('complete');
    expect(candidateStatus(candidateId)).toBe('consumed');
    expect(Object.keys(loadLedger(stateDir).tree.principles)).toHaveLength(1);
    expect(loadLedger(stateDir).tree.principles[existing.id]).toEqual(ledgerDuring);
  });

  it('T-P5b: --decide create releases the park with the same audit and creates the Principle', async () => {
    const candidateId = await seedPrincipleCandidate();
    await parkCandidate(candidateId);

    await handleCandidateReview({
      candidateId,
      workspace: workspaceDir,
      decide: 'create',
      reason: 'owner judges this a distinct principle',
      json: true,
    });

    expect(exitSpy).not.toHaveBeenCalled();

    const doc = await admissionOf(candidateId);
    const release = doc?.evaluations.find((e) => e.policyVersion === REUSE_PARK_RELEASE_POLICY_VERSION);
    expect(release?.decision).toBe('admitted');
    expect(release?.reason).toContain('reuse-park release (create)');
    expect(doc?.processing?.state).toBe('complete');

    const principles = loadLedger(join(workspaceDir, '.state')).tree.principles;
    expect(Object.keys(principles)).toHaveLength(1);
    expect(candidateStatus(candidateId)).toBe('consumed');
  });

  it('re-running a completed create decision is idempotent — exactly ONE release record', async () => {
    const candidateId = await seedPrincipleCandidate();
    await parkCandidate(candidateId);

    await handleCandidateReview({ candidateId, workspace: workspaceDir, decide: 'create', reason: 'owner decision', json: true });
    consoleLogSpy.mockClear();

    await handleCandidateReview({ candidateId, workspace: workspaceDir, decide: 'create', reason: 'owner decision', json: true });

    expect(exitSpy).not.toHaveBeenCalled();
    // Phase A detects the applied decision and reports it WITHOUT re-executing
    // anything (crash-after-Phase-C response-loss shape).
    const parsed = printedJson() as { status: string; decisionId: string };
    expect(parsed.status).toBe('already_applied');
    expect(typeof parsed.decisionId).toBe('string');

    const doc = await admissionOf(candidateId);
    const releases = doc?.evaluations.filter((e) => e.policyVersion === REUSE_PARK_RELEASE_POLICY_VERSION) ?? [];
    expect(releases).toHaveLength(1);
    expect(doc?.processing?.state).toBe('complete');
    const decisions = doc?.ownerDecisions ?? [];
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.executionStatus).toBe('applied');
    const principles = loadLedger(join(workspaceDir, '.state')).tree.principles;
    expect(Object.keys(principles)).toHaveLength(1);
  });

  it('B2.5 interplay: an Owner create on a byte-identical text resolves via the B1 guard and seeds NO independent chain', async () => {
    // The existing principle carries EXACTLY the candidate's text: the Owner
    // says create, but the write layer's exact-duplicate guard resolves the
    // candidate onto the existing principle (durable via reuseEvidence), and
    // the seed helper suppresses the independent Dreamer chain.
    const existing = makePrinciple({ text: CANDIDATE_TEXT });
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const candidateId = await seedPrincipleCandidate();
    await parkCandidate(candidateId);

    await handleCandidateReview({
      candidateId,
      workspace: workspaceDir,
      decide: 'create',
      reason: 'owner attempted an explicit create',
      json: true,
    });

    expect(exitSpy).not.toHaveBeenCalled();

    // The release audit landed and the park is cleared.
    const doc = await admissionOf(candidateId);
    expect(doc?.evaluations.some((e) => e.policyVersion === REUSE_PARK_RELEASE_POLICY_VERSION)).toBe(true);
    expect(doc?.processing?.state).toBe('complete');

    // B1: exactly ONE principle; the resolution is audited on it.
    const principles = loadLedger(join(workspaceDir, '.state')).tree.principles;
    expect(Object.keys(principles)).toHaveLength(1);
    expect(principles[existing.id]?.reuseEvidence?.[0]).toMatchObject({
      candidateId,
      actor: { kind: 'ai_owner', id: 'exact-dedupe-guard' },
    });
    expect(candidateStatus(candidateId)).toBe('consumed');

    // B2.5: no independent Dreamer chain; the suppression is reported.
    const parsed = printedJson() as { status: string; dreamerStatus?: string; dreamerReason?: string };
    expect(parsed.dreamerStatus).toBe('not_seeded');
    expect(parsed.dreamerReason).toContain('dreamer_seed_suppressed');
    const db = new Database(join(workspaceDir, '.pd', 'state.db'));
    try {
      const dreamerCount = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'dreamer'").get() as { n: number };
      expect(dreamerCount.n).toBe(0);
    } finally {
      db.close();
    }
  });

  it.each([
    ['after_decision', 'worker'], ['after_consumption', 'worker'],
    ['after_decision', 'cli'], ['after_consumption', 'cli'],
  ] as const)('recovers create interrupted %s through %s without another intake', async (boundary, recovery) => {
    const candidateId = await seedPrincipleCandidate();
    await parkCandidate(candidateId);
    const opts = { candidateId, workspace: workspaceDir, decide: 'create' as const, reason: 'owner decision', json: true };
    const intake = vi.spyOn(CandidateIntakeService.prototype, 'intake');
    // SQLite interrupts the actual production write: no fabricated admission JSON or synthetic backlog item.
    const db = stateManager.connection.getDb();
    const before = boundary === 'after_decision'
      ? "UPDATE OF status ON principle_candidates WHEN NEW.status = 'consumed'"
      : "INSERT ON tasks WHEN NEW.task_kind = 'dreamer'";
    db.exec(`CREATE TRIGGER interrupt_owner_create BEFORE ${before} BEGIN SELECT RAISE(ABORT, 'injected interruption'); END`);
    try {
      exitSpy.mockImplementation((): never => { throw new Error('CLI stopped'); });
      await expect(handleCandidateReview(opts)).rejects.toThrow();
      expect((await admissionOf(candidateId))?.ownerDecisions?.[0]?.executionStatus).toBe('applied');
      expect(candidateStatus(candidateId)).toBe(boundary === 'after_decision' ? 'pending' : 'consumed');
      expect(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind='dreamer'").get()).toEqual({ n: 0 });
      db.exec('DROP TRIGGER interrupt_owner_create');
      await stateManager.close();
      stateManager = new RuntimeStateManager({ workspaceDir, bootstrapIfMissing: false });
      await stateManager.initialize();
      const queued = await stateManager.listDiagnosisPostProcessingBacklog({ limit: 2 });
      expect(queued.eligible.map(row => row.candidateId)).toContain(candidateId);
      if (recovery === 'worker') {
        const result = await resumeHostBacklog();
        expect(result.resumedTaskIds).toContain(queued.eligible[0]!.taskId);
      } else {
        // Current authorization still matters, even though the original decision is durable.
        mockResolveOwnerIdentity.mockReturnValueOnce({ source: 'none' });
        await expect(handleCandidateReview(opts)).rejects.toThrow('CLI stopped');
        expect(stateManager.connection.getDb().prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind='dreamer'").get()).toEqual({ n: 0 });
        await handleCandidateReview(opts);
      }
      expect(candidateStatus(candidateId)).toBe('consumed');
      expect((await admissionOf(candidateId))?.processing?.state).toBe('complete');
      expect((await stateManager.listDiagnosisPostProcessingBacklog({ limit: 2 })).eligible).toEqual([]);
      consoleLogSpy.mockClear();
      await handleCandidateReview(opts);
      expect(printedJson()).toMatchObject({ status: 'already_applied' });
      expect(intake).toHaveBeenCalledTimes(1);
      expect(stateManager.connection.getDb().prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind='dreamer'").get()).toEqual({ n: 1 });
      expect((await admissionOf(candidateId))?.ownerDecisions).toHaveLength(1);
    } finally {
      intake.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('allows only the authenticated receipt to finish a create after the worker exhausts real transient failures', async () => {
    const candidateId = await seedPrincipleCandidate();
    await parkCandidate(candidateId);
    const opts = { candidateId, workspace: workspaceDir, decide: 'create' as const, reason: 'owner decision', json: true };
    const db = stateManager.connection.getDb();
    const countSeeds = () => db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind='dreamer'").get();
    const intake = vi.spyOn(CandidateIntakeService.prototype, 'intake');
    db.exec("CREATE TRIGGER interrupt_seed BEFORE INSERT ON tasks WHEN NEW.task_kind='dreamer' BEGIN SELECT RAISE(ABORT, 'temporary sqlite failure'); END");
    try {
      exitSpy.mockImplementation((): never => { throw new Error('CLI stopped'); });
      await expect(handleCandidateReview(opts)).rejects.toThrow();
      vi.useFakeTimers({ toFake: ['Date'] });
      for (let attempt = 1; attempt <= 3; attempt++) {
        await resumeHostBacklog();
        const processing = (await admissionOf(candidateId))?.processing;
        expect(processing?.attempts).toBe(attempt);
        if (attempt < 3) {
          expect(processing?.state).toBe('in_progress');
          vi.setSystemTime(new Date(processing!.nextRetryAt!));
        }
      }
      expect((await admissionOf(candidateId))?.processing?.state).toBe('exhausted');
      expect((await stateManager.listDiagnosisPostProcessingBacklog({ limit: 2 })).eligible).toEqual([]);
      db.exec('DROP TRIGGER interrupt_seed');
      await resumeHostBacklog();
      expect(countSeeds()).toEqual({ n: 0 });
      mockResolveOwnerIdentity.mockReturnValueOnce({ source: 'none' });
      await expect(handleCandidateReview(opts)).rejects.toThrow('CLI stopped');
      expect(countSeeds()).toEqual({ n: 0 });
      await handleCandidateReview(opts);
      expect((await admissionOf(candidateId))?.processing?.state).toBe('complete');
      await handleCandidateReview(opts);
      expect(countSeeds()).toEqual({ n: 1 });
      expect(intake).toHaveBeenCalledTimes(1);
      expect((await admissionOf(candidateId))?.ownerDecisions).toHaveLength(1);
    } finally {
      intake.mockRestore();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it('an unreadable admission document cannot smuggle a decision — the write gate refuses first', async () => {
    const candidateId = await seedPrincipleCandidate();
    await parkCandidate(candidateId);
    const db = new Database(join(workspaceDir, '.pd', 'state.db'));
    try {
      db.prepare('UPDATE principle_candidates SET admission_json = ? WHERE candidate_id = ?').run('{corrupt', candidateId);
    } finally {
      db.close();
    }

    await handleCandidateReview({ candidateId, workspace: workspaceDir, decide: 'create', reason: 'owner decision', json: true });

    expect(exitSpy).toHaveBeenCalled();
    expect(candidateStatus(candidateId)).toBe('pending');
    expect(Object.keys(loadLedger(join(workspaceDir, '.state')).tree.principles)).toHaveLength(0);
  });
});

describe('Phase 7.2 P1-01 — Owner decision intent / completion service contract', () => {
  function stubManager(document: unknown, overrides: Record<string, unknown> = {}) {
    return {
      getAdmissionDocument: vi.fn().mockResolvedValue({ ok: true, document }),
      recordOwnerDecision: vi.fn(),
      completeOwnerDecision: vi.fn(),
      ...overrides,
    };
  }
  const probe = {
    findReuseResolutionForCandidate: vi.fn().mockReturnValue(null),
    existsForCandidate: vi.fn().mockReturnValue(null),
  };
  const baseArgs = {
    candidateId: 'c1',
    decide: 'create' as const,
    reason: 'owner reason',
    ownerId: 'owner-1',
    identitySource: 'env',
    rawRecommendationKind: 'principle',
    executionProbe: probe,
  };

  it('P1-R01 shape: the intent is recorded WITHOUT clearing the park — the store does the write', async () => {
    const { recordOwnerDecisionIntent } = await import('../../src/services/reuse-park-release.js');
    const manager = stubManager({
      processing: { state: 'awaiting_owner', blockedReason: 'reuse_pending_owner' },
    }, {
      recordOwnerDecision: vi.fn().mockImplementation(async (_id: string, intent: { decisionId: string }) => ({
        status: 'appended', document: {}, decision: intent,
      })),
    });
    const outcome = await recordOwnerDecisionIntent({ ...baseArgs, stateManager: manager as unknown as RuntimeStateManager });
    expect(outcome.status).toBe('recorded');
    // The service itself never touches processing — Phase C owns the park.
    expect(manager.recordOwnerDecision).toHaveBeenCalledOnce();
  });

  it('unreadable admission document → failed, no intent recorded', async () => {
    const { recordOwnerDecisionIntent } = await import('../../src/services/reuse-park-release.js');
    const manager = stubManager(null, {
      getAdmissionDocument: vi.fn().mockResolvedValue({ ok: false, reason: 'admission_json_unparseable' }),
    });
    const outcome = await recordOwnerDecisionIntent({ ...baseArgs, stateManager: manager as unknown as RuntimeStateManager });
    expect(outcome.status).toBe('failed');
    expect(manager.recordOwnerDecision).not.toHaveBeenCalled();
  });

  it('a reuse decision stripped of its validator at runtime fails loud — INV-R08 cannot be silently skipped', async () => {
    const { recordOwnerDecisionIntent } = await import('../../src/services/reuse-park-release.js');
    const manager = stubManager(null, { recordOwnerDecision: vi.fn() });
    // The exported args union makes omitting validateReuseSelection for a
    // reuse decision a compile error; this call simulates a caller that
    // bypasses the type layer (plain JavaScript / an `as` cast) to prove the
    // service entry guard still refuses (rc-3 fail loud, never a silent skip
    // of the current-proposal check).
    const bypassed = {
      ...baseArgs,
      decide: 'reuse',
      selectedPrincipleId: 'p-1',
      stateManager: manager as unknown as RuntimeStateManager,
    };
    const outcome = await recordOwnerDecisionIntent(
      bypassed as unknown as Parameters<typeof recordOwnerDecisionIntent>[0],
    );
    expect(outcome).toMatchObject({ status: 'failed' });
    expect('reason' in outcome && outcome.reason).toContain('validateReuseSelection');
    expect(manager.recordOwnerDecision).not.toHaveBeenCalled();
  });

  it('a differing verdict may only supersede a PROVABLY unexecuted pending decision', async () => {
    const { recordOwnerDecisionIntent } = await import('../../src/services/reuse-park-release.js');
    const { buildOwnerDecisionIntent } = await import('@principles/core/runtime');
    const pendingReuse = buildOwnerDecisionIntent({
      candidateId: 'c1', decision: 'reuse', selectedPrincipleId: 'p-1',
      ownerId: 'owner-1', identitySource: 'env', reason: 'first verdict',
    });
    const document = { ownerDecisions: [pendingReuse] };

    // (a) The pending reuse already wrote its evidence (probe) → refuse supersede.
    const executedProbe = {
      findReuseResolutionForCandidate: vi.fn().mockReturnValue({ principleId: 'p-1' }),
      existsForCandidate: vi.fn().mockReturnValue(null),
    };
    const managerA = stubManager(document, { recordOwnerDecision: vi.fn() });
    const refused = await recordOwnerDecisionIntent({
      ...baseArgs, stateManager: managerA as unknown as RuntimeStateManager, executionProbe: executedProbe,
    });
    expect(refused).toMatchObject({ status: 'failed' });
    expect('reason' in refused && refused.reason).toContain('conflicting authorities');
    expect(managerA.recordOwnerDecision).not.toHaveBeenCalled();

    // (b) Provably unexecuted → the store's supersede runs.
    const managerB = stubManager(document, {
      recordOwnerDecision: vi.fn().mockImplementation(async (_id: string, intent: { decisionId: string }) => ({
        status: 'superseded', document: {}, decision: intent, supersededDecisionId: pendingReuse.decisionId,
      })),
    });
    const superseded = await recordOwnerDecisionIntent({
      ...baseArgs, stateManager: managerB as unknown as RuntimeStateManager, executionProbe: probe,
    });
    expect(superseded).toMatchObject({ status: 'recorded', supersededPrevious: pendingReuse.decisionId });
  });

  it('Phase C: a park present at completion carries the release audit in the SAME write', async () => {
    const { completeOwnerDecisionExecution } = await import('../../src/services/reuse-park-release.js');
    const { buildOwnerDecisionIntent } = await import('@principles/core/runtime');
    const decision = buildOwnerDecisionIntent({
      candidateId: 'c1', decision: 'create',
      ownerId: 'owner-1', identitySource: 'env', reason: 'owner reason',
    });
    const manager = stubManager({
      processing: { state: 'awaiting_owner', blockedReason: 'reuse_pending_owner', attempts: 1 },
    }, {
      completeOwnerDecision: vi.fn().mockImplementation(async (_id: string, _decisionId: string, input: { releaseEvaluation?: { policyVersion: string } }) => {
        expect(input.releaseEvaluation?.policyVersion).toBe('reuse-park-release@1');
        return { status: 'completed', document: {} };
      }),
    });
    const outcome = await completeOwnerDecisionExecution({
      stateManager: manager as unknown as RuntimeStateManager,
      candidateId: 'c1',
      decision,
      resultingPrincipleId: 'p-new',
      ownerId: 'owner-1',
      identitySource: 'env',
      rawRecommendationKind: 'principle',
    });
    expect(outcome.status).toBe('completed');
    expect(manager.completeOwnerDecision).toHaveBeenCalledOnce();
  });

  it('Phase C refused → failed with resume nextAction; the ledger side stays durable', async () => {
    const { completeOwnerDecisionExecution } = await import('../../src/services/reuse-park-release.js');
    const { buildOwnerDecisionIntent } = await import('@principles/core/runtime');
    const decision = buildOwnerDecisionIntent({
      candidateId: 'c1', decision: 'create',
      ownerId: 'owner-1', identitySource: 'env', reason: 'owner reason',
    });
    const manager = stubManager(null, {
      completeOwnerDecision: vi.fn().mockResolvedValue({ status: 'refused', reason: 'owner_decision_not_found' }),
    });
    const outcome = await completeOwnerDecisionExecution({
      stateManager: manager as unknown as RuntimeStateManager,
      candidateId: 'c1',
      decision,
      resultingPrincipleId: 'p-new',
      ownerId: 'owner-1',
      identitySource: 'env',
      rawRecommendationKind: 'principle',
    });
    expect(outcome).toMatchObject({ status: 'failed' });
  });
});

describe('Phase 7.2 P1-01 — crash-window resume through the REAL CLI', () => {
  beforeEach(async () => {
    workspaceDir = join(process.env.TEMP ?? '.', `pd-owner-decision-cli-${randomUUID()}`);
    mkdirSync(join(workspaceDir, '.pd'), { recursive: true });
    stateManager = new RuntimeStateManager({ workspaceDir });
    await stateManager.initialize();
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as () => never);
    mockResolveOwnerIdentity.mockReturnValue({ ownerId: 'owner-1', credentialId: 'cred-1', source: 'file' });
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
    try { stateManager.close(); } catch { /* best effort */ }
    try { rmSync(workspaceDir, { recursive: true, force: true }); } catch { /* best effort */ }
    mockResolveOwnerIdentity.mockReset();
  });

  it('P1-R01/R03: a pending decision with an UNEXECUTED verdict is resumed by re-running the SAME verdict', async () => {
    const existing = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const candidateId = await seedPrincipleCandidate();
    await parkCandidate(candidateId);

    // Simulate the crash window after Phase A (intent persisted, nothing
    // executed): persist the intent directly through the store.
    const { buildOwnerDecisionIntent } = await import('@principles/core/runtime');
    const intent = buildOwnerDecisionIntent({
      candidateId, decision: 'reuse', selectedPrincipleId: existing.id,
      ownerId: 'owner-1', identitySource: 'file', reason: 'pre-crash verdict',
    });
    const recorded = await stateManager.recordOwnerDecision(candidateId, intent);
    expect(recorded.status).toBe('appended');
    // The park is intact and the automatic path refuses on it (the pending
    // decision does not leak past the park gate).
    await handleCandidateIntake({ candidateId, workspace: workspaceDir, json: true });
    expect(candidateStatus(candidateId)).toBe('pending');

    // Recovery: re-run the SAME verdict — the CLI resumes the recorded
    // decision (no re-ask) and executes Phase B/C exactly once.
    await handleCandidateReview({
      candidateId, workspace: workspaceDir,
      decide: 'reuse', principleId: existing.id,
      reason: 'pre-crash verdict', json: true,
    });
    expect(exitSpy).not.toHaveBeenCalled();
    const doc = await admissionOf(candidateId);
    expect(doc?.processing?.state).toBe('complete');
    const decisions = doc?.ownerDecisions ?? [];
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.decisionId).toBe(intent.decisionId);
    expect(decisions[0]?.executionStatus).toBe('applied');
    const evidence = loadLedger(join(workspaceDir, '.state')).tree.principles[existing.id]?.reuseEvidence ?? [];
    expect(evidence).toHaveLength(1);
    const releases = doc?.evaluations.filter((e) => e.policyVersion === REUSE_PARK_RELEASE_POLICY_VERSION) ?? [];
    expect(releases).toHaveLength(1);
    expect(candidateStatus(candidateId)).toBe('consumed');
  });
});
