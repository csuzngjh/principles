import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntimeStateHandle, createPITaskDiagnosticJson, SqliteDiagnosticianCommitter, hydratePITaskRecord, ScribeRunner, ArtificerRunner, DefaultScribeValidator, TestDoubleRuntimeAdapter, StoreEventEmitter, PrincipleTreeLedgerAdapter, type RuntimeStateHandle, type DiagnosticianOutputV2 } from '@principles/core/runtime';
import { addPrincipleToLedger, loadLedger } from '@principles/core/principle-tree-ledger';
import { handleRuleCandidateBindingsRoute } from '../../../src/server/routes/rule-candidate-bindings.js';

const PID = '11111111-2222-4222-8222-222222222222';
const NOW = '2026-10-25T00:00:00.000Z';
function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function data(value: unknown): Record<string, unknown> {
  if (!record(value) || value.success !== true || !record(value.data)) throw new Error(JSON.stringify(value));
  return value.data;
}
describe('authenticated binding route, real Ledger + real SQLite revision', () => {
  let workspaceDir: string;
  let handle: RuntimeStateHandle;
  let server: Server;
  let base: string;
  let candidateId: string;
  let authorized: boolean;
  const output: DiagnosticianOutputV2 = {
    valid: true, diagnosisId: 'diagnosis', summary: 'Scope violation', rootCause: 'Design: scope missing',
    violatedPrinciples: [], evidence: [], confidence: 0.9, schemaVersion: 'diagnostician-output-v2',
    recommendations: [
      {
        kind: 'rule', description: 'Implement explicit scope checks.', recommendationRef: 'rule-1',
        triggerPattern: 'scope-affecting change', action: 'check the approved scope',
        // No evidence entries in this fixture output → no linkable evidenceRefs.
        principleAssociation: { status: 'unresolved', reason: 'no_supported_target' },
      },
      { kind: 'principle', description: 'Protect the approved scope.', abstractedPrinciple: 'Protect the approved scope.', recommendationRef: 'principle-1' },
    ],
  };
  beforeEach(async () => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'pd-binding-route-'));
    handle = await createRuntimeStateHandle({ workspaceDir });
    await handle.stateManager.createTask({ taskId: 'diagnosis', taskKind: 'diagnostician', status: 'succeeded', inputRef: 'pain-original', attemptCount: 1, maxAttempts: 3 });
    await handle.stateManager.runStore.createRun({ runId: 'diagnosis-run', taskId: 'diagnosis', runtimeKind: 'test-double', startedAt: NOW, attemptNumber: 1, executionStatus: 'succeeded', outputPayload: JSON.stringify(output) });
    await new SqliteDiagnosticianCommitter(handle.stateManager.connection).commit({ taskId: 'diagnosis', runId: 'diagnosis-run', output, idempotencyKey: 'diagnosis-commit' });
    const candidates = await handle.stateManager.getCandidatesByTaskId('diagnosis');
    const rule = candidates.find(c => c.rawRecommendationKind === 'rule');
    const principle = candidates.find(c => c.rawRecommendationKind === 'principle');
    if (!rule || !principle) throw new Error('Real committer did not produce both candidates.');
    candidateId = rule.candidateId;
    addPrincipleToLedger(join(workspaceDir, '.state'), { id: PID, version: 1, text: principle.description, triggerPattern: 'write', action: 'check', status: 'candidate', priority: 'P1', scope: 'general', evaluability: 'deterministic', valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [principle.candidateId], ruleIds: [], conflictsWithPrincipleIds: [], createdAt: NOW, updatedAt: NOW });
    for (const [taskId, taskKind, deps] of [['dreamer', 'dreamer', []], ['philosopher', 'philosopher', ['dreamer']], ['scribe', 'scribe', ['philosopher']]] satisfies Array<[string, string, string[]]>) {
      const metadata = createPITaskDiagnosticJson({ dependencyTaskIds: deps, channel: 'code_tool_hook', timeoutMs: 1000, inputArtifactRefs: [], outputArtifactRefs: [], pipelineMode: 'standard' });
      await handle.stateManager.createTask({ taskId, taskKind, status: 'succeeded', attemptCount: 1, maxAttempts: 3, diagnosticJson: taskKind === 'dreamer' ? JSON.stringify({ ...JSON.parse(metadata), candidateId }) : metadata });
    }
    authorized = true;
    server = createServer((req, res) => {
      const prefix = '/api/governance/rule-candidate-bindings';
      const subPath = new URL(req.url ?? '/', 'http://localhost').pathname.slice(prefix.length);
      void handleRuleCandidateBindingsRoute(req, res, { workspaceDir, subPath, ownerIdentity: authorized ? { ownerId: 'server-owner', credentialId: 'credential' } : null });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test listener.');
    base = `http://127.0.0.1:${address.port}/api/governance/rule-candidate-bindings/${candidateId}`;
  });
  afterEach(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await handle.close(); rmSync(workspaceDir, { recursive: true, force: true }); });
  async function bindBody() {
    const review = data(await (await fetch(`${base}/review`)).json());
    if (!Array.isArray(review.eligibleTargets) || !record(review.eligibleTargets[0])) throw new Error('Missing eligible target.');
    return { action: 'bind', principleId: PID, expectedRevision: review.currentRevision, expectedCandidateDigest: review.candidateDigest, expectedPrincipleDigest: review.eligibleTargets[0].reviewedPrincipleDigest ?? review.eligibleTargets[0].digest, reason: 'This rule implements the selected principle.', requestId: 'binding-request', resumeOnce: true };
  }
  async function post(body: unknown) { return fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
  it('GET queue returns the grouped projection contract: one row per candidate, counts, pain, stage, eligibility (PRI-1048)', async () => {
    const collection = base.replace(/\/[^/]*$/, '');
    const beforeBind = data(await (await fetch(collection)).json());
    expect(beforeBind.items.map((item: { candidateId: string }) => item.candidateId)).toEqual([candidateId]);
    expect(beforeBind.summary).toEqual({ painGroups: 1, candidates: 1, bound: 0, unlinked: 1, blocked: 0 });
    expect(beforeBind.truncated).toBe(false);
    const unlinked = beforeBind.items[0];
    expect(unlinked.binding).toEqual({ status: 'unlinked' });
    // Contract change (PRI-1207): no trajectory.db is "unreadable", not
    // "unrecorded" — the queue must not claim it successfully looked up the pain.
    expect(unlinked.pain).toMatchObject({ painId: 'pain-original', text: null, source: 'unreadable' });
    expect(unlinked.generation).toBeNull();
    expect(unlinked.resume).toBeNull();
    expect(unlinked.diagnosisStatus).toBe('succeeded');

    const result = await post(await bindBody());
    expect(result.status).toBe(200);
    const afterBind = data(await (await fetch(collection)).json());
    const bound = afterBind.items[0];
    expect(bound.binding).toMatchObject({ status: 'bound', principle: { principleId: PID, version: 1, revision: 1 } });
    expect(bound.generation).toMatchObject({ stage: 'in_progress', stageKind: 'scribe' });
    // The bind consumed the one bounded revision: eligibility must read refused.
    expect(bound.resume).toMatchObject({ status: 'refused', reason: 'revision_budget_exhausted', scribeTaskId: 'scribe' });
    expect(afterBind.summary).toEqual({ painGroups: 1, candidates: 1, bound: 1, unlinked: 0, blocked: 0 });
  });
  it('one bind request durably records authenticated identity and starts exactly one revision; replay cannot replenish budget', async () => {
    const body = await bindBody();
    const result = await post(body);
    expect(result.status).toBe(200);
    expect(data(await result.json())).toMatchObject({ status: 'bound', revision: { status: 'revision_started', scribeTaskId: 'scribe' } });
    const first = await handle.stateManager.getTask('scribe');
    expect(first).toMatchObject({ status: 'pending', attemptCount: 0, maxAttempts: 3 });
    expect(first && hydratePITaskRecord(first)?.revisionCount).toBe(1);
    expect(data(await (await post(body)).json())).toMatchObject({ status: 'already_bound', revision: { status: 'revision_already_started' } });
    const stored = loadLedger(join(workspaceDir, '.state'));
    expect(stored.tree.ruleCandidateBindings?.[candidateId]?.revisions).toHaveLength(1);
    expect(stored.tree.ruleCandidateBindings?.[candidateId]?.revisions[0]?.owner.actorId).toBe('server-owner');
    expect(Object.keys(stored.tree.principles)).toEqual([PID]);
  });
  it('authentication and injected authority fields are refused before mutation', async () => {
    const body = await bindBody();
    const before = readFileSync(join(workspaceDir, '.state', 'principle_training_state.json'), 'utf8');
    authorized = false;
    expect((await post(body)).status).toBe(403);
    authorized = true;
    expect((await post({ ...body, ownerId: 'forged', approved: true })).status).toBe(400);
    expect(readFileSync(join(workspaceDir, '.state', 'principle_training_state.json'), 'utf8')).toBe(before);
    expect(await handle.stateManager.getTask('scribe')).toMatchObject({ status: 'succeeded', attemptCount: 1 });
  });
  it('revocation is append-only, does not create another revision, and does not deactivate rules', async () => {
    await post(await bindBody());
    const result = await post({ action: 'revoke', expectedRevision: 1, reason: 'Withdraw relation.', requestId: 'revoke-request', resumeOnce: false });
    expect(result.status).toBe(200);
    expect(data(await result.json())).toMatchObject({ status: 'revoked', runtimeDeactivated: false, inFlightOperationsMayComplete: true });
    const task = await handle.stateManager.getTask('scribe');
    expect(task && hydratePITaskRecord(task)?.revisionCount).toBe(1);
  });
  it('real Scribe revision stamps a new artifact, preserves the old one, and Artificer reads the new successful run', async () => {
    const common = { artifactKind: 'principle' as const, lineageArtifactIds: [], validationStatus: 'validated' as const, createdAt: NOW, updatedAt: NOW };
    const store = handle.stateManager.piArtifactStore;
    // PRI-1332 second round (review F3): the Scribe verifies the dreamer
    // artifact's stage contract, so the seed carries the lawful minimal
    // dreamer shape instead of an empty object.
    await store.upsertArtifact({ ...common, artifactId: 'pi-art-dreamer-old', sourceTaskId: 'dreamer', contentJson: JSON.stringify({ valid: true, taskId: 'dreamer', candidates: [], contextRefs: [] }) });
    await store.upsertArtifact({ ...common, artifactId: 'pi-art-philosopher-old', sourceTaskId: 'philosopher', contentJson: JSON.stringify({ sourceDreamerArtifactId: 'pi-art-dreamer-old', principleCandidates: [] }) });
    const old = await store.upsertArtifact({ ...common, artifactId: 'old-scribe-artifact', sourceTaskId: 'scribe', contentJson: JSON.stringify({ sourceTrace: { dreamerArtifactId: 'pi-art-dreamer-old' }, principleDraft: { statement: 'OLD UNLINKED TEXT' } }) });
    const body = await bindBody();
    expect((await post(body)).status).toBe(200);
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir: join(workspaceDir, '.state') });
    const ledgerIdentity = { isAvailable: () => adapter.isAvailable(), hasPrinciple: (id: string) => adapter.hasPrinciple(id), listForCandidate: (id: string) => adapter.listForCandidate(id), resolveForCandidate: async (id: string) => adapter.resolveCandidatePrincipleIdentity(id, (await handle.stateManager.getCandidate(id))?.rawRecommendationKind) };
    const runtimeAdapter = new TestDoubleRuntimeAdapter({ onFetchOutput: () => ({ payload: {
      taskId: 'scribe', sourcePhilosopherArtifactId: 'pi-art-philosopher-old',
      principleDraft: { title: 'Scope', statement: 'NEW LINKED TEXT', rationale: 'Protect scope', applicability: ['writes'], antiPatterns: ['unscoped writes'], confidence: 0.9 },
      sourceTrace: { philosopherArtifactId: 'pi-art-philosopher-old', dreamerArtifactId: 'pi-art-dreamer-old' }, risks: [], generatedAt: NOW,
      intentContract: { ownerIntent: 'Protect scope', targetBehavior: 'Check scope', forbiddenBehavior: 'Unscoped writes', evidenceSource: 'philosopher', validationExpectation: 'Block out-of-scope writes' }, executionConditions: { version: 1, requiredFacts: [] },
    } }) });
    const deps = { stateManager: handle.stateManager, artifactStore: store, runtimeAdapter, eventEmitter: new StoreEventEmitter(), ledgerIdentity };
    const options = { owner: 'test', runtimeKind: 'test-double', timeoutMs: 1000 };
    const result = await new ScribeRunner({ ...deps, validator: new DefaultScribeValidator() }, options).run('scribe');
    expect(result.status).toBe('succeeded');
    if (!result.artifactId) throw new Error('No new Scribe artifact.');
    const fresh = await store.getArtifactById(result.artifactId);
    expect(fresh?.sourcePrincipleId).toBe(PID);
    expect(fresh && JSON.parse(fresh.contentJson).identityResolution).toMatchObject({ candidateId, basis: 'owner_rule_binding', bindingRevision: 1 });
    expect(await store.getArtifactById(old.artifactId)).toEqual(old);
    await handle.stateManager.createTask({ taskId: 'artificer', taskKind: 'artificer', status: 'pending', attemptCount: 0, maxAttempts: 3, diagnosticJson: createPITaskDiagnosticJson({ dependencyTaskIds: ['scribe'], channel: 'code_tool_hook', timeoutMs: 1000, inputArtifactRefs: [], outputArtifactRefs: [] }) });
    const runner = new ArtificerRunner(deps, options);
    const context = await runner.buildContext('artificer');
    expect(context.sourceScribeArtifactId).toBe(result.artifactId);
    expect(context.scribeArtifact).toContain('NEW LINKED TEXT');
    expect(context.scribeArtifact).not.toContain('OLD UNLINKED TEXT');
  });
  it('SPEC-PRI-1047: authenticated source-correct-once consumes the one budget through the route; replay and unauthenticated calls refuse', async () => {
    // Post-run4 production shape: binding revision 1 consumed by a completed
    // scribe epoch; artificer parked at the textual_basis_unanchored NHR.
    const common = { artifactKind: 'principle' as const, lineageArtifactIds: [], validationStatus: 'validated' as const, createdAt: NOW, updatedAt: NOW };
    const store = handle.stateManager.piArtifactStore;
    await store.upsertArtifact({ ...common, artifactId: 'pi-art-dreamer-old', sourceTaskId: 'dreamer', contentJson: '{}' });
    await store.upsertArtifact({ ...common, artifactId: 'pi-art-philosopher-old', sourceTaskId: 'philosopher', contentJson: JSON.stringify({ sourceDreamerArtifactId: 'pi-art-dreamer-old', principleCandidates: [] }) });
    const body = await bindBody();
    expect((await post(body)).status).toBe(200); // real authenticated bind -> scribe revision epoch 1
    const scribeAfterBind = await handle.stateManager.getTask('scribe');
    const scribePi = hydratePITaskRecord(scribeAfterBind!);
    await store.upsertArtifact({ ...common, artifactId: 'pi-art-scribe-run4', sourceTaskId: 'scribe', validationStatus: 'pending' as never, contentJson: JSON.stringify({
      taskId: 'scribe', sourcePhilosopherArtifactId: 'pi-art-philosopher-old',
      principleDraft: { title: 't', statement: 'NEW LINKED TEXT', rationale: 'r', applicability: ['a'], antiPatterns: ['b'], confidence: 0.9 },
      sourceTrace: { philosopherArtifactId: 'pi-art-philosopher-old', dreamerArtifactId: 'pi-art-dreamer-old' }, risks: [], generatedAt: NOW,
      intentContract: { ownerIntent: 'o', targetBehavior: 't', forbiddenBehavior: 'f', evidenceSource: 'e', validationExpectation: 'v' },
      executionConditions: { version: 1, requiredFacts: [{ factKind: 'design_approval', required: true, textualBasis: 'Owner原文：‘……’' }] },
    }) });
    await handle.stateManager.updateTask('scribe', { diagnosticJson: createPITaskDiagnosticJson({ ...scribePi!, revisionCount: 1 }) });
    // SPEC-002: completion end state is fixture SQL — direct pending → succeeded is impossible in production.
    handle.stateManager.connection.getDb().prepare("UPDATE tasks SET status = 'succeeded' WHERE task_id = 'scribe'").run();
    await handle.stateManager.createTask({
      taskId: 'artificer', taskKind: 'artificer', status: 'needs_human_review', attemptCount: 0, maxAttempts: 6,
      diagnosticJson: (() => {
        const meta = JSON.parse(createPITaskDiagnosticJson({ dependencyTaskIds: ['scribe'], channel: 'code_tool_hook', timeoutMs: 1000, inputArtifactRefs: [], outputArtifactRefs: [] })) as { pi_metadata: Record<string, unknown> };
        meta.pi_metadata.humanReviewContext = { reasonCode: 'textual_basis_unanchored', sourceRunId: 'intent-preflight', revisionEpoch: 0, detail: 'unanchored textualBasis', createdAt: NOW };
        return JSON.stringify(meta);
      })(),
    });
    const [current] = await store.listBySourceTaskId('scribe');
    if (!current) throw new Error('current scribe artifact missing');
    const { createHash } = await import('node:crypto');
    const digest = 'sha256:' + createHash('sha256').update(current.contentJson, 'utf8').digest('hex');
    const request = { expectedBindingRevision: 1, expectedScribeTaskId: 'scribe', expectedArtificerTaskId: 'artificer', expectedScribeArtifactDigest: digest, reason: 'Owner source correction for the unanchored citation.', requestId: 'sc-req-1' };

    // Unauthenticated calls never mutate.
    const before = await handle.stateManager.getTask('scribe');
    authorized = false;
    expect((await fetch(`${base}/source-correct-once`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })).status).toBe(403);
    const after403 = await handle.stateManager.getTask('scribe');
    expect(after403?.status).toBe(before?.status);
    expect(after403?.diagnosticJson).toBe(before?.diagnosticJson); // zero mutation
    authorized = true;
    // Injected authority fields are refused.
    expect((await fetch(`${base}/source-correct-once`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...request, approved: true }) })).status).toBe(400);

    const first = await fetch(`${base}/source-correct-once`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
    expect(first.status).toBe(200);
    expect(data(await first.json())).toMatchObject({ status: 'revision_started', scribeTaskId: 'scribe', artificerTaskId: 'artificer' });
    const reopened = await handle.stateManager.getTask('scribe');
    const reopenedPi = hydratePITaskRecord(reopened!);
    expect(reopened).toMatchObject({ status: 'pending', attemptCount: 0, maxAttempts: 3 });
    expect(reopenedPi?.sourceCorrectionReceipt).toMatchObject({ actor: 'server-owner', requestId: 'sc-req-1', status: 'consumed', bindingRevision: 1 });
    expect(reopenedPi?.revisionCount).toBe(2);
    // Replay with a different requestId is idempotent — never a second budget.
    const replay = await fetch(`${base}/source-correct-once`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...request, requestId: 'sc-req-2' }) });
    expect(data(await replay.json())).toMatchObject({ status: 'revision_already_started' });
    expect(hydratePITaskRecord((await handle.stateManager.getTask('scribe'))!)?.revisionCount).toBe(2);
  });
  it('an unbound rule stops before the first model request and consumes no execution attempt', async () => {
    const common = { artifactKind: 'principle' as const, lineageArtifactIds: [], validationStatus: 'validated' as const, createdAt: NOW, updatedAt: NOW };
    const store = handle.stateManager.piArtifactStore;
    await store.upsertArtifact({ ...common, artifactId: 'pi-art-dreamer-old', sourceTaskId: 'dreamer', contentJson: '{}' });
    await store.upsertArtifact({ ...common, artifactId: 'pi-art-philosopher-old', sourceTaskId: 'philosopher', contentJson: JSON.stringify({ sourceDreamerArtifactId: 'pi-art-dreamer-old', principleCandidates: [] }) });
    // SPEC-002: this reset IS the revision-reopen edge (succeeded → pending) — declare the authority.
    await handle.stateManager.updateTask('scribe', { status: 'pending', attemptCount: 0 }, { transitionAuthority: 'revision_reopen' });
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir: join(workspaceDir, '.state') });
    const ledgerIdentity = { isAvailable: () => adapter.isAvailable(), listForCandidate: (id: string) => adapter.listForCandidate(id), resolveForCandidate: async (id: string) => adapter.resolveCandidatePrincipleIdentity(id, (await handle.stateManager.getCandidate(id))?.rawRecommendationKind) };
    const runtimeAdapter = new TestDoubleRuntimeAdapter();
    const start = vi.spyOn(runtimeAdapter, 'startRun');
    const runner = new ScribeRunner({ stateManager: handle.stateManager, artifactStore: store, runtimeAdapter, eventEmitter: new StoreEventEmitter(), ledgerIdentity, validator: new DefaultScribeValidator() }, { owner: 'test', runtimeKind: 'test-double', timeoutMs: 1000 });
    expect(await runner.run('scribe')).toMatchObject({ status: 'failed', failureReason: 'awaiting_owner_binding:missing' });
    expect(start).not.toHaveBeenCalled();
    expect(await handle.stateManager.getTask('scribe')).toMatchObject({ status: 'needs_human_review', attemptCount: 0 });
    expect(await store.listBySourceTaskId('scribe')).toEqual([]);
  });

  it('Step 2 shadow suggestedTarget: unique hit prefills read-only suggestion without writing bindings; ambiguous/dangling warns without pre-fill', async () => {
    const { createHash } = await import('node:crypto');
    const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
    const OTHER_PID = '22222222-3333-4333-8333-333333333333';
    const MISSING_PID = '99999999-8888-4888-8888-888888888888';

    // Helper: seed one real diag_router run + envelope with trustedContextReceipt + committed candidates.
    const seedShadowScenario = async (args: {
      taskId: string;
      runId: string;
      output: DiagnosticianOutputV2;
      exposedPrinciples: { principleId: string; status: string; version: number; text: string }[];
      evidenceRefs: string[];
    }) => {
      const envelope = {
        ...args.output,
        trustedContextReceipt: {
          schemaVersion: 'router-context-v2',
          taskId: args.taskId,
          runId: args.runId,
          outputSchemaRef: 'diagnostician-output',
          contextHash: 'ctx-shadow',
          messageDigest: sha256('msg'),
          systemPromptDigest: sha256('sys'),
          predecessorDigests: [
            { artifactId: 'stage-a', contentDigest: sha256('a') },
            { artifactId: 'stage-b', contentDigest: sha256('b') },
          ],
          evidenceRefs: args.evidenceRefs,
          canonicalPrinciples: {
            status: 'available',
            principles: args.exposedPrinciples.map(p => ({
              ...p,
              contentDigest: sha256(JSON.stringify({ id: p.principleId, version: p.version, status: p.status, text: p.text })),
            })),
          },
        },
      };
      const parentTaskId = `${args.taskId}-parent`;
      await handle.stateManager.createTask({
        taskId: parentTaskId, taskKind: 'diagnostician', status: 'succeeded',
        inputRef: 'pain-shadow', attemptCount: 1, maxAttempts: 3,
      });
      await handle.stateManager.createTask({
        taskId: args.taskId, taskKind: 'diag_router', status: 'succeeded',
        inputRef: parentTaskId, attemptCount: 1, maxAttempts: 3,
      });
      await handle.stateManager.runStore.createRun({
        runId: args.runId, taskId: args.taskId, runtimeKind: 'test-double',
        startedAt: NOW, attemptNumber: 1, executionStatus: 'succeeded',
        outputPayload: JSON.stringify(args.output),
      });
      await new SqliteDiagnosticianCommitter(handle.stateManager.connection).commit({
        taskId: args.taskId, runId: args.runId, output: args.output,
        idempotencyKey: `${args.taskId}:${args.runId}`,
        contentJson: JSON.stringify(envelope),
      });
      return handle.stateManager.getCandidatesByTaskId(args.taskId);
    };

    const collectionBase = base.replace(/\/[^/]*$/, '');
    const ledgerPath = join(workspaceDir, '.state', 'principle_training_state.json');

    // Scenario A: unique canonical_principle hit -> proposed, authorizesGeneration: false, ZERO ledger writes.
    const uniqueOut: DiagnosticianOutputV2 = {
      schemaVersion: 'diagnostician-output-v2',
      valid: true, diagnosisId: 'diag-shadow-unique', summary: 'Scope check missing', rootCause: 'Design: missing gate',
      violatedPrinciples: [{ principleId: PID, rationale: 'Bypassed approved scope' }],
      evidence: [{ sourceRef: 'trace:1', note: 'Wrote outside approved scope' }],
      confidence: 0.9,
      recommendations: [
        {
          kind: 'rule', recommendationRef: 'rule-1', description: 'Enforce scope check before write.',
          triggerPattern: 'write_file', action: 'block_outside_scope',
          principleAssociation: {
            status: 'linked', relation: 'implements',
            target: { type: 'canonical_principle', principleId: PID },
            rationale: 'Operationalizes the canonical scope principle.',
            evidenceRefs: ['trace:1'],
          },
        },
      ],
    };
    const uniqueCandidates = await seedShadowScenario({
      taskId: 'diag-router-shadow-unique', runId: 'run-shadow-unique', output: uniqueOut,
      exposedPrinciples: [{ principleId: PID, status: 'candidate', version: 1, text: 'Protect the approved scope.' }],
      evidenceRefs: ['trace:1'],
    });
    const uniqueRule = uniqueCandidates.find(c => c.rawRecommendationKind === 'rule')!;
    const ledgerBeforeUnique = readFileSync(ledgerPath, 'utf8');
    const uniqueReview = data(await (await fetch(`${collectionBase}/${uniqueRule.candidateId}/review`)).json());
    expect(uniqueReview.suggestedTarget).toEqual({
      mode: 'shadow',
      source: 'source_declared_relation',
      authorizesGeneration: false,
      status: 'proposed',
      reason: 'canonical_identity_proposed',
      nextAction: null,
      principleId: PID,
      principleText: 'Protect the approved scope.',
      recommendationRef: 'rule-1',
      targetCandidateId: null,
      ambiguityWarning: false,
    });
    // Strict PD-Console-SPEC v0.6 §6.2: GET /review NEVER writes ruleCandidateBindings or touches ledger.
    expect(readFileSync(ledgerPath, 'utf8')).toBe(ledgerBeforeUnique);
    expect(loadLedger(join(workspaceDir, '.state')).tree.ruleCandidateBindings?.[uniqueRule.candidateId]).toBeUndefined();

    // Scenario B: dangling canonical_principle target (removed/missing in current ledger) -> unresolved + ambiguityWarning, no prefill.
    const danglingOut: DiagnosticianOutputV2 = {
      schemaVersion: 'diagnostician-output-v2',
      valid: true, diagnosisId: 'diag-shadow-dangling', summary: 'Dangling target', rootCause: 'Design: missing gate',
      violatedPrinciples: [{ principleId: MISSING_PID, rationale: 'Referenced removed principle' }],
      evidence: [{ sourceRef: 'trace:2', note: 'Observed write' }],
      confidence: 0.85,
      recommendations: [
        {
          kind: 'rule', recommendationRef: 'rule-1', description: 'Check dangling target.',
          triggerPattern: 'write_file', action: 'block',
          principleAssociation: {
            status: 'linked', relation: 'implements',
            target: { type: 'canonical_principle', principleId: MISSING_PID },
            rationale: 'Points to a principle not in ledger.',
            evidenceRefs: ['trace:2'],
          },
        },
      ],
    };
    const danglingCandidates = await seedShadowScenario({
      taskId: 'diag-router-shadow-dangling', runId: 'run-shadow-dangling', output: danglingOut,
      exposedPrinciples: [{ principleId: MISSING_PID, status: 'active', version: 1, text: 'Removed principle.' }],
      evidenceRefs: ['trace:2'],
    });
    const danglingRule = danglingCandidates.find(c => c.rawRecommendationKind === 'rule')!;
    const danglingReview = data(await (await fetch(`${collectionBase}/${danglingRule.candidateId}/review`)).json());
    expect(danglingReview.suggestedTarget).toMatchObject({
      mode: 'shadow',
      source: 'source_declared_relation',
      authorizesGeneration: false,
      status: 'unresolved',
      reason: 'target_missing',
      principleId: null,
      principleText: null,
      ambiguityWarning: true,
    });
    expect(loadLedger(join(workspaceDir, '.state')).tree.ruleCandidateBindings?.[danglingRule.candidateId]).toBeUndefined();

    // Scenario C: ambiguous recommendation_ref (2 ledger principles derived from the same principle candidate) -> unresolved + ambiguityWarning, no prefill.
    const ambigOut: DiagnosticianOutputV2 = {
      schemaVersion: 'diagnostician-output-v2',
      valid: true, diagnosisId: 'diag-shadow-ambig', summary: 'Ambiguous candidate lineage', rootCause: 'Design: duplicate lineage',
      violatedPrinciples: [],
      evidence: [{ sourceRef: 'trace:3', note: 'Observed violation' }],
      confidence: 0.88,
      recommendations: [
        {
          kind: 'principle', recommendationRef: 'principle-1',
          description: 'Shared principle text.', abstractedPrinciple: 'Shared principle text.',
        },
        {
          kind: 'rule', recommendationRef: 'rule-1', description: 'Enforce shared principle.',
          triggerPattern: 'exec', action: 'block',
          principleAssociation: {
            status: 'linked', relation: 'implements',
            target: { type: 'recommendation_ref', recommendationRef: 'principle-1' },
            rationale: 'Implements same-artifact principle-1.',
            evidenceRefs: ['trace:3'],
          },
        },
      ],
    };
    const ambigCandidates = await seedShadowScenario({
      taskId: 'diag-router-shadow-ambig', runId: 'run-shadow-ambig', output: ambigOut,
      exposedPrinciples: [],
      evidenceRefs: ['trace:3'],
    });
    const ambigPrinciple = ambigCandidates.find(c => c.rawRecommendationKind === 'principle')!;
    const ambigRule = ambigCandidates.find(c => c.rawRecommendationKind === 'rule')!;
    const DUP_PID_1 = '44444444-5555-4555-8555-555555555555';
    const DUP_PID_2 = '66666666-7777-4777-8777-777777777777';
    addPrincipleToLedger(join(workspaceDir, '.state'), { id: DUP_PID_1, version: 1, text: 'Ambiguous principle A.', triggerPattern: 'exec', action: 'check', status: 'candidate', priority: 'P1', scope: 'general', evaluability: 'deterministic', valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [ambigPrinciple.candidateId], ruleIds: [], conflictsWithPrincipleIds: [], createdAt: NOW, updatedAt: NOW });
    addPrincipleToLedger(join(workspaceDir, '.state'), { id: DUP_PID_2, version: 1, text: 'Ambiguous principle B.', triggerPattern: 'exec', action: 'check', status: 'candidate', priority: 'P1', scope: 'general', evaluability: 'deterministic', valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [ambigPrinciple.candidateId], ruleIds: [], conflictsWithPrincipleIds: [], createdAt: NOW, updatedAt: NOW });
    const ambigLedgerBefore = readFileSync(ledgerPath, 'utf8');
    const ambigReview = data(await (await fetch(`${collectionBase}/${ambigRule.candidateId}/review`)).json());
    expect(ambigReview.suggestedTarget).toMatchObject({
      mode: 'shadow',
      source: 'source_declared_relation',
      authorizesGeneration: false,
      status: 'unresolved',
      reason: 'ambiguous',
      principleId: null,
      principleText: null,
      ambiguityWarning: true,
    });
    expect(readFileSync(ledgerPath, 'utf8')).toBe(ambigLedgerBefore);
    expect(loadLedger(join(workspaceDir, '.state')).tree.ruleCandidateBindings?.[ambigRule.candidateId]).toBeUndefined();

    // Scenario D: Owner may explicitly override the suggested target with another eligible principle.
    const basePrincipleCandidate = (await handle.stateManager.getCandidatesByTaskId('diagnosis')).find(c => c.rawRecommendationKind === 'principle')!;
    addPrincipleToLedger(join(workspaceDir, '.state'), { id: OTHER_PID, version: 1, text: 'Owner preferred alternative principle.', triggerPattern: 'write', action: 'confirm', status: 'active', priority: 'P1', scope: 'general', evaluability: 'deterministic', valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [basePrincipleCandidate.candidateId], ruleIds: [], conflictsWithPrincipleIds: [], createdAt: NOW, updatedAt: NOW });
    const refreshedReview = data(await (await fetch(`${collectionBase}/${uniqueRule.candidateId}/review`)).json());
    const otherTarget = (refreshedReview.eligibleTargets as { principleId: string; digest: string }[]).find(t => t.principleId === OTHER_PID)!;
    const overrideRes = await fetch(`${collectionBase}/${uniqueRule.candidateId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'bind',
        principleId: OTHER_PID,
        expectedRevision: refreshedReview.currentRevision,
        expectedCandidateDigest: refreshedReview.candidateDigest,
        expectedPrincipleDigest: otherTarget.digest,
        reason: 'Owner overrides shadow suggestion with preferred principle.',
        requestId: 'owner-override-req-1',
        resumeOnce: true,
      }),
    });
    expect(overrideRes.status).toBe(200);
    expect(loadLedger(join(workspaceDir, '.state')).tree.ruleCandidateBindings?.[uniqueRule.candidateId]?.revisions[0]?.principleId).toBe(OTHER_PID);

    // Scenario E (P2-3): once bound, GET /review short-circuits suggestedTarget to null.
    const boundReview = data(await (await fetch(`${collectionBase}/${uniqueRule.candidateId}/review`)).json());
    expect(boundReview.suggestedTarget).toBeNull();

    // Scenario F (P0-A): unexposed canonical_principle in trustedContextReceipt MUST NOT pre-fill!
    const unexposedCandidates = await seedShadowScenario({
      taskId: 'diag-router-shadow-unexposed', runId: 'run-shadow-unexposed', output: uniqueOut,
      exposedPrinciples: [], // PID was NOT exposed at diagnosis time!
      evidenceRefs: ['trace:1'],
    });
    const unexposedRule = unexposedCandidates.find(c => c.rawRecommendationKind === 'rule')!;
    const unexposedReview = data(await (await fetch(`${collectionBase}/${unexposedRule.candidateId}/review`)).json());
    expect(unexposedReview.suggestedTarget).toMatchObject({
      mode: 'shadow',
      source: 'source_declared_relation',
      authorizesGeneration: false,
      status: 'unresolved',
      reason: 'principle_not_in_context',
      principleId: null,
      ambiguityWarning: true,
    });

    // Scenario G (P1-5): status-active principle lacking derivedFromPainIds (ineligible binding target) MUST downgrade to unresolved target_ineligible.
    const UNBINDABLE_PID = '77777777-8888-4888-8888-888888888888';
    addPrincipleToLedger(join(workspaceDir, '.state'), { id: UNBINDABLE_PID, version: 1, text: 'Legacy unbindable principle.', triggerPattern: 'write', action: 'check', status: 'active', priority: 'P1', scope: 'general', evaluability: 'deterministic', valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [], ruleIds: [], conflictsWithPrincipleIds: [], createdAt: NOW, updatedAt: NOW });
    const unbindableOut: DiagnosticianOutputV2 = {
      ...uniqueOut,
      diagnosisId: 'diag-shadow-unbindable',
      violatedPrinciples: [{ principleId: UNBINDABLE_PID, rationale: 'Referenced legacy principle' }],
      recommendations: [
        {
          kind: 'rule', recommendationRef: 'rule-1', description: 'Enforce legacy principle.',
          triggerPattern: 'write_file', action: 'block',
          principleAssociation: {
            status: 'linked', relation: 'implements',
            target: { type: 'canonical_principle', principleId: UNBINDABLE_PID },
            rationale: 'Points to a legacy principle excluded by eligibleBindingTarget.',
            evidenceRefs: ['trace:1'],
          },
        },
      ],
    };
    const unbindableCandidates = await seedShadowScenario({
      taskId: 'diag-router-shadow-unbindable', runId: 'run-shadow-unbindable', output: unbindableOut,
      exposedPrinciples: [{ principleId: UNBINDABLE_PID, status: 'active', version: 1, text: 'Legacy unbindable principle.' }],
      evidenceRefs: ['trace:1'],
    });
    const unbindableRule = unbindableCandidates.find(c => c.rawRecommendationKind === 'rule')!;
    const unbindableReview = data(await (await fetch(`${collectionBase}/${unbindableRule.candidateId}/review`)).json());
    expect(unbindableReview.suggestedTarget).toMatchObject({
      mode: 'shadow',
      source: 'source_declared_relation',
      authorizesGeneration: false,
      status: 'unresolved',
      reason: 'target_ineligible',
      principleId: null,
      ambiguityWarning: true,
    });
  });
});
