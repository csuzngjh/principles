import { createTestStateDir, withTestLedgerDb } from './fixtures/sqlite-ledger.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rmSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { addPrincipleToLedger, appendReuseEvidence, loadLedger, updatePrinciple } from '../src/principle-tree-ledger.js';
import { PrincipleTreeLedgerAdapter } from '../src/runtime/adapter/principle-tree-ledger-adapter.js';
import type { LedgerPrinciple } from '../src/runtime/types/ledger-store.js';
import type { RuleCandidateBindingRequest, RuleCandidateMaterial } from '../src/runtime/types/rule-candidate-binding.js';

const PID = '11111111-2222-4222-8222-222222222222';
const OTHER = '22222222-3333-4333-8333-333333333333';
const NOW = '2026-10-25T00:00:00.000Z';
function principle(id = PID): LedgerPrinciple {
  return { id, version: 1, text: 'Protect an explicitly approved scope.', triggerPattern: 'write', action: 'check', status: 'candidate', priority: 'P1', scope: 'general', evaluability: 'deterministic', valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: ['source'], ruleIds: [], conflictsWithPrincipleIds: [], createdAt: NOW, updatedAt: NOW };
}
function material(id: string, kind: 'rule' | 'principle'): RuleCandidateMaterial {
  // PRI-1146 V2 recommendations: unique recommendationRef; rule recs require
  // triggerPattern+action+principleAssociation (unresolved is schema-valid and
  // is exactly the case where the Owner binding decision matters).
  const recommendation =
    kind === 'rule'
      ? { kind, description: 'Protect an explicitly approved scope.', recommendationRef: 'rule-1', triggerPattern: 'approved-scope', action: 'Check the approved scope before writing.', principleAssociation: { status: 'unresolved', reason: 'no_supported_target' } }
      : { kind, description: 'Protect an explicitly approved scope.', abstractedPrinciple: 'Protect an explicitly approved scope.', recommendationRef: 'principle-1' };
  const rec = JSON.stringify(recommendation);
  const output = JSON.stringify({ schemaVersion: 'diagnostician-output-v2', valid: true, diagnosisId: 'diagnosis', summary: 'Scope violation', rootCause: 'Design: missing scope check', confidence: 0.9, violatedPrinciples: [], evidence: [], recommendations: [recommendation] });
  return {
    candidate: { candidateId: id, taskId: 'diagnosis', sourceRunId: 'run', artifactId: 'artifact', rawRecommendationKind: kind, sourceRecommendationJson: rec },
    task: { taskId: 'diagnosis', taskKind: 'diagnostician', status: 'succeeded', inputRef: 'pain-original' },
    run: { runId: 'run', taskId: 'diagnosis', executionStatus: 'succeeded', outputPayload: output },
    artifact: { artifactId: 'artifact', taskId: 'diagnosis', runId: 'run', contentJson: output },
  };
}
describe('Owner rule-candidate binding uses the real append-only Ledger', () => {
  let dir: string;
  let materials: Map<string, RuleCandidateMaterial>;
  let adapter: PrincipleTreeLedgerAdapter;
  const owner = { actorId: 'owner', source: 'authenticated_console' as const };
  beforeEach(() => {
    dir = createTestStateDir('pd-rule-binding-');
    materials = new Map([['rule', material('rule', 'rule')], ['source', material('source', 'principle')]]);
    addPrincipleToLedger(dir, principle());
    adapter = new PrincipleTreeLedgerAdapter({ stateDir: dir, reviewSources: { loadCandidateMaterial: async id => materials.get(id) ?? null } });
  });
  afterEach(() => rmSync(dirname(dir), { recursive: true, force: true }));
  async function request(): Promise<Extract<RuleCandidateBindingRequest, { action: 'bind' }>> {
    const review = await adapter.createRuleCandidateBindingReview('rule');
    expect(review.ok).toBe(true);
    if (!review.ok || !review.eligibleTargets[0]) throw new Error('Expected real review material.');
    return { action: 'bind', principleId: PID, expectedRevision: review.currentRevision, expectedCandidateDigest: review.reviewedCandidateDigest, expectedPrincipleDigest: review.eligibleTargets[0].reviewedPrincipleDigest, reason: 'This candidate implements the selected principle.', requestId: 'request-1', resumeOnce: true };
  }
  async function bind() { return adapter.mutateRuleCandidateBinding({ candidateId: 'rule', request: await request(), owner }); }
  it.each(['candidate', 'probation', 'active'] as const)('binds a registered %s Principle without creating or approving one; restart reads the same identity', async status => {
    updatePrinciple(dir, PID, { status });
    expect(await bind()).toMatchObject({ ok: true, status: 'bound', runtimeDeactivated: false });
    expect(Object.keys(loadLedger(dir).tree.principles)).toEqual([PID]);
    expect(loadLedger(dir).tree.principles[PID]?.status).toBe(status);
    expect(new PrincipleTreeLedgerAdapter({ stateDir: dir }).resolveCandidatePrincipleIdentity('rule', 'rule')).toMatchObject({ status: 'resolved', basis: 'owner_rule_binding', principleId: PID, bindingRevision: 1 });
  });
  it('shares the caller transaction for rule revision and refuses stale SQLite identity before cutover', async () => {
    expect(await bind()).toMatchObject({ status: 'bound' });
    const snapshot = loadLedger(dir);
    const binding = snapshot.tree.ruleCandidateBindings!.rule!;
    const revision = binding.revisions[0]!;
    withTestLedgerDb(dir, conn => {
      const result = adapter.withLockedRuleCandidateIdentity('rule', identity => {
        expect(identity).toMatchObject({ status: 'resolved', bindingRevision: 1 });
        expect(conn.getDb().inTransaction).toBe(true);
        return conn.getDb().transaction(() => conn.getDb()
          .prepare('UPDATE principles SET updated_at=? WHERE id=?')
          .run('2026-10-26T00:00:00.000Z', PID)).immediate().changes;
      }, conn);
      expect(result).toBe(1);
      expect(conn.getDb().inTransaction).toBe(false);
    });
    // A stopped but unmigrated installation may have an older SQLite projection
    // and a later Owner revocation in the legacy authoritative file.
    const sourcePath = join(dir, 'principle_training_state.json');
    const legacy = JSON.stringify({ _tree: { ...snapshot.tree, ruleCandidateBindings: {
      ...snapshot.tree.ruleCandidateBindings, rule: { ...binding, revisions: [...binding.revisions, {
        ...revision, revision: 2, action: 'revoke', reason: 'Withdraw before cutover.',
        decisionId: '87654321-4321-4321-8321-123456789abc', requestId: 'legacy-revoked',
      }] }
    } } });
    writeFileSync(sourcePath, legacy);
    expect(adapter.resolveCandidatePrincipleIdentity('rule', 'rule')).toMatchObject({ status: 'unresolved', reason: 'ledger_unavailable' });
    withTestLedgerDb(dir, conn => {
      const committed = adapter.withLockedRuleCandidateIdentity('rule', identity => {
        expect(identity).toMatchObject({ status: 'unresolved', reason: 'ledger_unavailable' });
        if (identity.status !== 'resolved') return false;
        throw new Error('Stale authority would authorize a write');
      }, conn);
      expect(committed).toBe(false);
      expect(conn.getDb().prepare('SELECT revision FROM rule_candidate_bindings').all()).toEqual([{ revision: 1 }]);
      expect(conn.getDb().inTransaction).toBe(false);
    });
    expect(readFileSync(sourcePath, 'utf8')).toBe(legacy);
  });
  it('same pain and derived evidence never create rule identity without an Owner binding', () => {
    expect(adapter.resolveCandidatePrincipleIdentity('source', 'rule')).toMatchObject({ status: 'unresolved', reason: 'missing' });
  });
  it('prompt candidates resolve through ledger lineage, never through a rule binding', () => {
    // Production case: a prompt-channel candidate whose ledger principle exists
    // must resolve (chain stamping + dispatch depend on it).
    expect(adapter.resolveCandidatePrincipleIdentity('source', 'prompt')).toMatchObject({
      status: 'resolved',
      basis: 'derived_candidate',
      principleId: PID,
    });
    // No lineage means unresolved — the channel kind is not an identity.
    expect(adapter.resolveCandidatePrincipleIdentity('prompt-candidate', 'prompt')).toMatchObject({
      status: 'unresolved',
      reason: 'missing',
    });
    // An unknown kind value is still a type violation.
    expect(adapter.resolveCandidatePrincipleIdentity('prompt-candidate', 'skill')).toMatchObject({
      status: 'unresolved',
      reason: 'candidate_kind_invalid',
    });
  });
  it('replays the same request without adding a revision; changed request semantics conflict', async () => {
    const req = await request();
    const first = await adapter.mutateRuleCandidateBinding({ candidateId: 'rule', request: req, owner });
    const before = loadLedger(dir);
    expect(await adapter.mutateRuleCandidateBinding({ candidateId: 'rule', request: req, owner })).toMatchObject({ ok: true, status: 'already_bound' });
    expect(loadLedger(dir)).toEqual(before);
    expect(await adapter.mutateRuleCandidateBinding({ candidateId: 'rule', request: { ...req, reason: 'different' }, owner })).toMatchObject({ ok: false, reason: 'idempotency_conflict' });
    expect(first.ok).toBe(true);
  });
  // Regression (PR review P1): a load→modify→save caller's stale snapshot must
  // not delete binding revisions appended after the snapshot was taken — a
  // lost revoke would silently re-activate a withdrawn binding.
  it('updating an unrelated field from a stale row cannot overwrite an appended revoke', async () => {
    expect(await bind()).toMatchObject({ status: 'bound' });
    // The caller's snapshot CARRIES the binding map (the clobbering shape).
    const snapshot = loadLedger(dir);
    expect(Object.hasOwn(snapshot.tree, 'ruleCandidateBindings')).toBe(true);
    // The Owner revokes while the caller is still holding its snapshot.
    const revoked = await adapter.mutateRuleCandidateBinding({ candidateId: 'rule', request: { action: 'revoke', expectedRevision: 1, reason: 'Withdraw before the stale save.', requestId: 'revoke-stale-save', resumeOnce: false }, owner });
    expect(revoked).toMatchObject({ ok: true, status: 'revoked' });
    snapshot.tree.principles[PID] = { ...snapshot.tree.principles[PID]!, text: 'Unrelated caller edit.' };
    updatePrinciple(dir, PID, { text: snapshot.tree.principles[PID]!.text });
    const stored = loadLedger(dir);
    expect(stored.tree.ruleCandidateBindings?.rule?.revisions).toHaveLength(2);
    expect(stored.tree.ruleCandidateBindings?.rule?.revisions[1]?.action).toBe('revoke');
    expect(stored.tree.principles[PID]?.text).toBe('Unrelated caller edit.');
  });
  it('arbitrates concurrent independent adapters with one append and one stale result', async () => {
    const req = await request();
    const other = new PrincipleTreeLedgerAdapter({ stateDir: dir, reviewSources: { loadCandidateMaterial: async id => materials.get(id) ?? null } });
    const results = await Promise.all([adapter.mutateRuleCandidateBinding({ candidateId: 'rule', request: req, owner }), other.mutateRuleCandidateBinding({ candidateId: 'rule', request: { ...req, requestId: 'request-2' }, owner })]);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(results.find(r => !r.ok)).toMatchObject({ reason: 'stale_revision' });
    expect(loadLedger(dir).tree.ruleCandidateBindings?.rule?.revisions).toHaveLength(1);
  });
  it('changed candidate material or target version refuses without writing', async () => {
    const req = await request();
    materials.set('rule', { ...material('rule', 'rule'), candidate: { changed: true } });
    const before = loadLedger(dir);
    expect(await adapter.mutateRuleCandidateBinding({ candidateId: 'rule', request: req, owner })).toMatchObject({ ok: false });
    expect(loadLedger(dir)).toEqual(before);
    materials.set('rule', material('rule', 'rule'));
    updatePrinciple(dir, PID, { version: 2 });
    expect(await adapter.mutateRuleCandidateBinding({ candidateId: 'rule', request: req, owner })).toMatchObject({ reason: 'stale_digest' });
  });
  it.each(['archived', 'deprecated'] as const)('cannot bind a %s target', async status => {
    updatePrinciple(dir, PID, { status });
    const review = await adapter.createRuleCandidateBindingReview('rule');
    expect(review).toMatchObject({ ok: true, eligibleTargets: [] });
  });
  it('revoke stays reachable with a deleted candidate and archived target and adds no Principle', async () => {
    await bind();
    materials.clear();
    updatePrinciple(dir, PID, { status: 'archived' });
    expect(await adapter.createRuleCandidateBindingReview('rule')).toMatchObject({ ok: true, currentRevision: 1, eligibleTargets: [] });
    expect(await adapter.mutateRuleCandidateBinding({ candidateId: 'rule', request: { action: 'revoke', expectedRevision: 1, reason: 'Withdraw this relation.', requestId: 'revoke-1', resumeOnce: false }, owner })).toMatchObject({ ok: true, status: 'revoked', runtimeDeactivated: false });
    expect(adapter.resolveCandidatePrincipleIdentity('rule', 'rule')).toMatchObject({ reason: 'binding_revoked' });
    expect(loadLedger(dir).tree.ruleCandidateBindings?.rule?.revisions).toHaveLength(2);
  });
  it('corrupt binding data cannot be treated as empty or overwritten by an ordinary writer', async () => {
    await bind();
    withTestLedgerDb(dir, conn => conn.getDb().prepare("UPDATE rule_candidate_bindings SET revision = 99 WHERE candidate_id = ?").run('rule'));
    expect(adapter.resolveCandidatePrincipleIdentity('rule', 'rule')).toMatchObject({ reason: 'ledger_corrupt' });
    expect(() => updatePrinciple(dir, PID, { text: 'overwritten' })).toThrow();
    withTestLedgerDb(dir, conn => {
      expect(conn.getDb().prepare('SELECT revision FROM rule_candidate_bindings').get()).toEqual({ revision: 99 });
      expect(conn.getDb().prepare('SELECT text FROM principles WHERE id=?').pluck().get(PID)).toBe(principle().text);
    });
  });
  it('preserves new binding history and unknown tree fields through unrelated writes', async () => {
    await bind();
    withTestLedgerDb(dir, conn => conn.getDb().prepare("INSERT OR REPLACE INTO principle_ledger_meta(key, value, updated_at) VALUES ('historical_projection', ?, ?)").run(JSON.stringify({ trainingStore: {}, tree: { futureExtension: { preserved: true } } }), NOW));
    updatePrinciple(dir, PID, { text: 'An ordinary update.' });
    const stored = loadLedger(dir);
    expect(stored.tree).toMatchObject({ futureExtension: { preserved: true } });
    expect(stored.tree.ruleCandidateBindings?.rule?.revisions).toHaveLength(1);
  });
  it('resolves explicit reuse, but refuses ambiguity/conflicting derivation across the full Ledger', () => {
    appendReuseEvidence(dir, PID, { candidateId: 'reused', painId: 'pain', decision: 'reuse', actor: { kind: 'owner', id: 'owner' }, reason: 'reuse', decidedAt: NOW });
    expect(adapter.resolveCandidatePrincipleIdentity('reused', 'principle')).toMatchObject({ status: 'resolved', basis: 'principle_reuse', principleId: PID });
    // Phase 7.2 B1: distinct text — the exact-duplicate guard would otherwise
    // collapse the second principle onto PID and erase the conflict under test.
    addPrincipleToLedger(dir, { ...principle(OTHER), text: 'Protect an explicitly approved scope (conflicting derivation).', derivedFromPainIds: ['reused'] });
    expect(adapter.resolveCandidatePrincipleIdentity('reused', 'principle')).toMatchObject({ status: 'unresolved', reason: 'conflicting_authorities' });
  });
  it('a candidateId-only reuse entry is corruption, not an Owner reuse decision', () => {
    const evidence = JSON.stringify([{ candidateId: 'reused' }]);
    withTestLedgerDb(dir, conn => conn.getDb().prepare('UPDATE principles SET reuse_evidence_json=? WHERE id=?').run(evidence, PID));
    expect(adapter.resolveCandidatePrincipleIdentity('reused', 'principle')).toMatchObject({ status: 'unresolved', reason: 'ledger_corrupt' });
    expect(withTestLedgerDb(dir, conn => conn.getDb().prepare('SELECT reuse_evidence_json FROM principles WHERE id=?').pluck().get(PID))).toBe(evidence);
  });
});
