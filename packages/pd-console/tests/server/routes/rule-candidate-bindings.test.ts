import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntimeStateHandle, createPITaskDiagnosticJson, SqliteDiagnosticianCommitter, hydratePITaskRecord, ScribeRunner, ArtificerRunner, DefaultScribeValidator, TestDoubleRuntimeAdapter, StoreEventEmitter, PrincipleTreeLedgerAdapter, reviseRuleBindingOnce, type RuntimeStateHandle, type DiagnosticianOutputV2 } from '@principles/core/runtime';
import { addPrincipleToLedger, loadLedger, updatePrinciple } from '@principles/core/principle-tree-ledger';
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
  // The former writer/target discovery is only used to build old client
  // requests and genuine pre-upgrade history in this disposable fixture.
  function legacyFixtureLedger() {
    const { stateManager } = handle;
    return new PrincipleTreeLedgerAdapter({
      stateDir: join(workspaceDir, '.state'),
      reviewSources: { loadCandidateMaterial: async candidateKey => {
        const candidate = await stateManager.getCandidate(candidateKey);
        if (!candidate) return null;
        const [task, run, artifact] = await Promise.all([
          stateManager.getTask(candidate.taskId), stateManager.getRun(candidate.sourceRunId), stateManager.getArtifact(candidate.artifactId),
        ]);
        const parentTask = task?.taskKind === 'diag_router' && task.inputRef ? await stateManager.getTask(task.inputRef) : null;
        return { candidate, task, run, artifact, parentTask };
      } },
    });
  }
  async function bindBody(id = candidateId, principleId = PID) {
    const review = await legacyFixtureLedger().createRuleCandidateBindingReview(id, { search: principleId });
    if (!review.ok) throw new Error(review.reason);
    const target = review.eligibleTargets.find(result => result.principle.id === principleId);
    if (!target) throw new Error('Missing eligible historical fixture target.');
    return { action: 'bind' as const, principleId, expectedRevision: review.currentRevision,
      expectedCandidateDigest: review.reviewedCandidateDigest, expectedPrincipleDigest: target.reviewedPrincipleDigest,
      reason: 'This rule implements the selected principle.', requestId: 'binding-request', resumeOnce: true as const };
  }
  async function writeHistoricalLink(id: string, request: Awaited<ReturnType<typeof bindBody>>) {
    const persisted = await legacyFixtureLedger().mutateRuleCandidateBinding({
      candidateId: id, request, owner: { actorId: 'server-owner', source: 'authenticated_console' },
    });
    if (!persisted.ok) throw new Error(persisted.reason);
    expect(persisted.status).toBe('bound');
    return persisted.binding.revision;
  }
  async function seedExistingBinding(request: Awaited<ReturnType<typeof bindBody>>) {
    const expectedBindingRevision = await writeHistoricalLink(candidateId, request);
    const ledger = new PrincipleTreeLedgerAdapter({ stateDir: join(workspaceDir, '.state') });
    const revision = await reviseRuleBindingOnce({
      stateManager: handle.stateManager, ledger: { resolveForCandidate: async id => ledger.resolveCandidatePrincipleIdentity(id, 'rule') },
      candidateId, expectedBindingRevision,
    });
    expect(revision).toMatchObject({ status: 'revision_started', scribeTaskId: 'scribe' });
  }
  async function post(body: unknown) { return fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
  it('GET queue returns the grouped projection contract: one row per candidate, counts, pain, stage, eligibility (PRI-1048)', async () => {
    const collection = base.replace(/\/[^/]*$/, '');
    const beforeBind = data(await (await fetch(collection)).json());
    expect(beforeBind.items.map((item: { candidateId: string }) => item.candidateId)).toEqual([candidateId]);
    expect(beforeBind.summary).toEqual({ painGroups: 1, candidates: 1, bound: 0, unlinked: 1, blocked: 0 });
    expect(beforeBind.truncated).toBe(false);
    const unlinked = beforeBind.items[0];
    expect(unlinked.binding).toEqual({ status: 'system_waiting' });
    // Contract change (PRI-1207): no trajectory.db is "unreadable", not
    // "unrecorded" — the queue must not claim it successfully looked up the pain.
    expect(unlinked.pain).toMatchObject({ painId: 'pain-original', text: null, source: 'unreadable' });
    expect(unlinked.generation).toBeNull();
    expect(unlinked.resume).toBeNull();
    expect(unlinked.diagnosisStatus).toBe('succeeded');

    await seedExistingBinding(await bindBody());
    const afterBind = data(await (await fetch(collection)).json());
    const bound = afterBind.items[0];
    expect(bound.binding).toMatchObject({ status: 'bound', principle: { principleId: PID, version: 1, revision: 1 } });
    expect(bound.generation).toMatchObject({ stage: 'in_progress', stageKind: 'scribe' });
    // The bind consumed the one bounded revision: eligibility must read refused.
    expect(bound.resume).toMatchObject({ status: 'refused', reason: 'revision_budget_exhausted', scribeTaskId: 'scribe' });
    expect(afterBind.summary).toEqual({ painGroups: 1, candidates: 1, bound: 1, unlinked: 0, blocked: 0 });
  });
  it('reports an unreadable historic ledger rather than pretending its rule has no history', async () => {
    await seedExistingBinding(await bindBody());
    const ledgerPath = join(workspaceDir, '.state', 'principle_training_state.json');
    const unreadableBytes = 'deliberately unreadable synthetic ledger';
    writeFileSync(ledgerPath, unreadableBytes, 'utf8');
    const before = await handle.stateManager.getTask('scribe');
    const queue = data(await (await fetch(base.replace(/\/[^/]*$/, ''))).json());
    expect(queue.items).toMatchObject([{ candidateId, binding: { status: 'attention', reason: 'ledger_unavailable' } }]);
    const response = await fetch(base + '/review');
    expect(response.status).toBe(503);
    const error = await response.text();
    expect(error).toContain('ledger_unavailable');
    expect(error).not.toContain('eligibleTargets');
    expect(readFileSync(ledgerPath, 'utf8')).toBe(unreadableBytes);
    expect(await handle.stateManager.getTask('scribe')).toEqual(before);
  });

  it('refuses a new link over the existing POST without a fact or a prior manual decision', async () => {
    const oldReview = await fetch(base + '/review');
    expect(oldReview.status).toBe(409);
    const oldReviewText = await oldReview.text();
    expect(oldReviewText).toContain('无需手动关联');
    expect(oldReviewText).not.toContain('eligibleTargets');
    const body = await bindBody(); // exact accepted pre-upgrade digests, not a malformed request
    const before = readFileSync(join(workspaceDir, '.state', 'principle_training_state.json'), 'utf8');
    const oldTask = await handle.stateManager.getTask('scribe');
    for (const request of [body, { ...body, requestId: 'a-distinct-old-client-request' }]) {
      const response = await post(request);
      expect(response.status).toBe(409);
      expect(await response.text()).toContain('无需手动关联');
    }
    expect(readFileSync(join(workspaceDir, '.state', 'principle_training_state.json'), 'utf8')).toBe(before);
    expect(await handle.stateManager.getTask('scribe')).toEqual(oldTask);
    const db = handle.stateManager.connection.getDb();
    expect(db.prepare('SELECT COUNT(*) FROM approvals').pluck().get()).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM activations').pluck().get()).toBe(0);
  });
  it('replays a genuine older Owner decision without changing the recorded task or granting a new revision', async () => {
    const body = await bindBody();
    await seedExistingBinding(body);
    const first = await handle.stateManager.getTask('scribe');
    expect(first).toMatchObject({ status: 'pending', attemptCount: 0, maxAttempts: 3 });
    expect(first && hydratePITaskRecord(first)?.revisionCount).toBe(1);
    const replay = await post(body);
    expect(replay.status).toBe(200);
    expect(data(await replay.json())).toMatchObject({ status: 'already_bound' });
    expect(await handle.stateManager.getTask('scribe')).toEqual(first);
    expect((await post({ ...body, requestId: 'stale-different-request' })).status).toBe(409);
    const stored = loadLedger(join(workspaceDir, '.state'));
    expect(stored.tree.ruleCandidateBindings?.[candidateId]?.revisions).toHaveLength(1);
    expect(stored.tree.ruleCandidateBindings?.[candidateId]?.revisions[0]?.owner.actorId).toBe('server-owner');
    expect(Object.keys(stored.tree.principles)).toEqual([PID]);
  });
  async function parkUnstartedScribe() {
    const scribe = await handle.stateManager.getTask('scribe');
    if (!scribe?.diagnosticJson) throw new Error('Synthetic Scribe missing');
    const parked = { ...JSON.parse(scribe.diagnosticJson), identityPreflight: {
      reason: 'awaiting_owner_binding', detail: 'missing', stage: 'preflight_before_generation', generated: false, modelRequests: 0,
    } };
    handle.stateManager.connection.getDb().prepare(
      "UPDATE tasks SET status='needs_human_review', attempt_count=0, diagnostic_json=? WHERE task_id='scribe'",
    ).run(JSON.stringify(parked));
  }
  it('old authenticated exact replay recovers a persisted bind stopped before its first Scribe work exactly once', async () => {
    const body = await bindBody();
    await parkUnstartedScribe();
    const db = handle.stateManager.connection.getDb();
    expect((await post(body)).status).toBe(409); // new production first bind still unavailable
    await writeHistoricalLink(candidateId, body); // faithfully stop the old path after its durable ledger commit
    expect((await handle.stateManager.getTask('scribe'))?.status).toBe('needs_human_review');
    const ledgerFile = join(workspaceDir,'.state','principle_training_state.json');
    const bytes = readFileSync(ledgerFile,'utf8');
    expect((await post({...body,requestId:'new-after-old-receipt'})).status).toBe(409);
    expect((await handle.stateManager.getTask('scribe'))?.status).toBe('needs_human_review');
    const [left,right] = await Promise.all([post(body),post(body)]);
    expect([left.status,right.status]).toEqual([200,200]);
    const statuses = [data(await left.json()),data(await right.json())];
    expect(statuses).toEqual(expect.arrayContaining([expect.objectContaining({revision:expect.objectContaining({status:'revision_started'})}),expect.objectContaining({revision:expect.objectContaining({status:'revision_already_started'})})]));
    const settled = await handle.stateManager.getTask('scribe');
    expect(settled?.status).toBe('pending');
    expect(settled && hydratePITaskRecord(settled)?.revisionCount).toBe(1);
    expect(readFileSync(ledgerFile,'utf8')).toBe(bytes);
    expect(await handle.stateManager.getRunsByTask('scribe')).toHaveLength(0);
    expect(db.prepare('SELECT COUNT(*) FROM approvals').pluck().get()).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM activations').pluck().get()).toBe(0);
  });
  it.each(['principle version', 'candidate description'] as const)(
    'keeps the original historical receipt without reopening Scribe after a reviewed %s change',
    async changed => {
      const body = await bindBody();
      await parkUnstartedScribe();
      await writeHistoricalLink(candidateId, body);
      const stateDir = join(workspaceDir, '.state');
      const db = handle.stateManager.connection.getDb();
      if (changed === 'principle version') {
        updatePrinciple(stateDir, PID, { version: 2, text: 'An unrelated later principle about minimal logging.' });
        expect(loadLedger(stateDir).tree.principles[PID]).toMatchObject({ version: 2, text: 'An unrelated later principle about minimal logging.' });
      } else {
        const description = 'A revised candidate description not reviewed by the original Owner action.';
        expect(db.prepare('UPDATE principle_candidates SET description=? WHERE candidate_id=?').run(description, candidateId).changes).toBe(1);
        expect(await handle.stateManager.getCandidate(candidateId)).toMatchObject({ candidateId, description });
      }
      const ledgerFile = join(stateDir, 'principle_training_state.json');
      const beforeLedger = readFileSync(ledgerFile, 'utf8');
      const beforeScribe = await handle.stateManager.getTask('scribe');
      expect(beforeScribe?.status).toBe('needs_human_review');
      const response = await post(body);
      expect(response.status).toBe(200);
      expect(data(await response.json())).toMatchObject({ status: 'already_bound', binding: { requestId: body.requestId },
        revision: { status: 'refused', reason: 'historical_review_material_changed' } });
      expect(await handle.stateManager.getTask('scribe')).toEqual(beforeScribe);
      expect(await handle.stateManager.getRunsByTask('scribe')).toHaveLength(0);
      expect(readFileSync(ledgerFile, 'utf8')).toBe(beforeLedger);
      expect(db.prepare('SELECT COUNT(*) FROM approvals').pluck().get()).toBe(0);
      expect(db.prepare('SELECT COUNT(*) FROM activations').pluck().get()).toBe(0);
    },
  );
  it('does not replay a historical receipt into a Scribe that was already completed', async () => {
    const body = await bindBody();
    await writeHistoricalLink(candidateId, body);
    const before = await handle.stateManager.getTask('scribe');
    expect(before?.status).toBe('succeeded');
    const response = await post(body);
    expect(response.status).toBe(200);
    expect(data(await response.json())).toMatchObject({status:'already_bound'});
    expect(await handle.stateManager.getTask('scribe')).toEqual(before);
  });
  it('opens readable historical binding details and permits withdrawal even if the old principle is archived', async () => {
    await writeHistoricalLink(candidateId, await bindBody());
    updatePrinciple(join(workspaceDir,'.state'),PID,{status:'archived'});
    const queue = data(await (await fetch(base.replace(/\/[^/]*$/, ''))).json());
    expect(queue.items).toMatchObject([{candidateId,binding:{status:'attention',reason:'target_ineligible'}}]);
    const review = await fetch(`${base}/review`);
    expect(review.status).toBe(200);
    expect(data(await review.json())).toMatchObject({currentBinding:{action:'bind'},currentRevision:1,eligibleTargets:[],suggestedTarget:null,resume:null,sourceCorrection:null});
    const response = await post({action:'revoke',expectedRevision:1,reason:'Withdraw archived historical association',requestId:'withdraw-historical-archived',resumeOnce:false});
    expect(response.status).toBe(200);
    expect(data(await response.json())).toMatchObject({status:'revoked',runtimeDeactivated:false});
    expect(loadLedger(join(workspaceDir,'.state')).tree.ruleCandidateBindings?.[candidateId]?.revisions.map(row=>row.action)).toEqual(['bind','revoke']);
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
    await seedExistingBinding(await bindBody());
    const result = await post({ action: 'revoke', expectedRevision: 1, reason: 'Withdraw relation.', requestId: 'revoke-request', resumeOnce: false });
    expect(result.status).toBe(200);
    expect(data(await result.json())).toMatchObject({ status: 'revoked', runtimeDeactivated: false, inFlightOperationsMayComplete: true });
    const task = await handle.stateManager.getTask('scribe');
    expect(task && hydratePITaskRecord(task)?.revisionCount).toBe(1);
    const revokedReview = data(await (await fetch(base + '/review')).json());
    expect(revokedReview.currentBinding).toMatchObject({ action: 'revoke' });
    expect(revokedReview.eligibleTargets).toEqual([]);
    expect(revokedReview.suggestedTarget).toBeNull();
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
    await seedExistingBinding(body);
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
    await seedExistingBinding(body); // genuine history -> scribe revision epoch 1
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

  it('the old route never offers a picker for committed unique, ambiguous, dangling, unexposed or ineligible rule sources', async () => {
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

    const expectNoPicker = async (id: string) => {
      const response = await fetch(collectionBase + '/' + id + '/review');
      expect(response.status).toBe(409);
      const body = await response.text();
      expect(body).toContain('source_rule_system_waiting');
      expect(body).not.toContain('eligibleTargets');
      expect(body).not.toContain('suggestedTarget');
    };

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
    await expectNoPicker(uniqueRule.candidateId);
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
    await expectNoPicker(danglingRule.candidateId);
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
    await expectNoPicker(ambigRule.candidateId);
    expect(readFileSync(ledgerPath, 'utf8')).toBe(ambigLedgerBefore);
    expect(loadLedger(join(workspaceDir, '.state')).tree.ruleCandidateBindings?.[ambigRule.candidateId]).toBeUndefined();

    // Scenario D: a read-only suggestion never enables a first manual link, even to a different eligible principle.
    const basePrincipleCandidate = (await handle.stateManager.getCandidatesByTaskId('diagnosis')).find(c => c.rawRecommendationKind === 'principle')!;
    addPrincipleToLedger(join(workspaceDir, '.state'), { id: OTHER_PID, version: 1, text: 'Owner preferred alternative principle.', triggerPattern: 'write', action: 'confirm', status: 'active', priority: 'P1', scope: 'general', evaluability: 'deterministic', valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [basePrincipleCandidate.candidateId], ruleIds: [], conflictsWithPrincipleIds: [], createdAt: NOW, updatedAt: NOW });
    const proposedLink = {
      ...await bindBody(uniqueRule.candidateId, OTHER_PID),
      reason: 'An older client tries to choose an alternate target.',
      requestId: 'owner-override-req-1',
    };
    const endpoint = collectionBase + '/' + uniqueRule.candidateId;
    const overrideRes = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(proposedLink),
    });
    expect(overrideRes.status).toBe(409);
    expect(loadLedger(join(workspaceDir, '.state')).tree.ruleCandidateBindings?.[uniqueRule.candidateId]).toBeUndefined();

    // Actual pre-upgrade history still retains its original selected target.
    await writeHistoricalLink(uniqueRule.candidateId, proposedLink);
    // Scenario E (P2-3): once bound, GET /review short-circuits suggestedTarget to null.
    const boundReview = data(await (await fetch(`${collectionBase}/${uniqueRule.candidateId}/review`)).json());
    expect(boundReview.suggestedTarget).toBeNull();
    expect(boundReview.currentBinding).toMatchObject({ action: 'bind', principleId: OTHER_PID });
    expect(boundReview.eligibleTargets).toEqual([]);

    // Scenario F (P0-A): unexposed canonical_principle in trustedContextReceipt MUST NOT pre-fill!
    const unexposedCandidates = await seedShadowScenario({
      taskId: 'diag-router-shadow-unexposed', runId: 'run-shadow-unexposed', output: uniqueOut,
      exposedPrinciples: [], // PID was NOT exposed at diagnosis time!
      evidenceRefs: ['trace:1'],
    });
    const unexposedRule = unexposedCandidates.find(c => c.rawRecommendationKind === 'rule')!;
    await expectNoPicker(unexposedRule.candidateId);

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
    await expectNoPicker(unbindableRule.candidateId);
  });
});
