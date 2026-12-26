/** Canonical principle ledger API. All production reads and row mutations use .pd/state.db. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { computeRuleCandidateReviewDigest, isRuleCandidateMaterial, isCanonicalBindingPrincipleId, isBindingDigest, isEligibleRuleBindingTarget } from './runtime/principle-tree/rule-candidate-binding.js';
import type { RuleCandidateBindingSources, RuleCandidateBindingMutation, RuleCandidateBindingMutationResult, RuleCandidateBindingReview, RuleCandidateBindingFailure } from './runtime/types/rule-candidate-binding.js';
import { SqliteConnection } from './runtime/store/sqlite-connection.js';
import { resolveStateDbPath } from './runtime/store/storage-paths.js';
import { readSqlitePrincipleLedgerState, addSqlitePrinciple, updateSqlitePrinciple, appendSqliteReuseEvidence, updateSqlitePrincipleMetrics, appendSqliteRuleCandidateBindingRevision, ensurePrincipleLedgerSchema, validateReuseEvidenceEntry, type SqliteLedgerAvailability } from './runtime/store/sqlite-principle-ledger-store.js';
export { validateReuseEvidenceEntry } from './runtime/store/sqlite-principle-ledger-store.js';
// PRI-443: Types and constants now live in the pure module
import type {
  Principle,
  Rule,
  Implementation,
  PrincipleValueMetrics,
  LedgerPrinciple,
  LedgerRule,
  LedgerTreeStore,
  LegacyPrincipleTrainingState,
  LegacyPrincipleTrainingStore,
  HybridLedgerStore,
} from './runtime/types/ledger-store.js';
import { TREE_NAMESPACE } from './runtime/types/ledger-store.js';
// PRI-459: lifecycle enum is the core SSOT (values match the transition table)
import type { ImplementationLifecycleState, PrincipleStatus } from './runtime/types/principle-enums.js';
// PRI-917 PR3B: reuse evidence contract lives with the Principle schema SSOT
import type { ReuseEvidenceActor, ReuseEvidenceEntry } from './runtime/types/principle-schema.js';

// PRI-443: Pure parse/serialize functions extracted to codec module
import {
  isRecord,
  createEmptyTree,
} from './runtime/principle-tree/ledger-codec.js';

// Re-export for backward compatibility — existing imports from
// @principles/core/principle-tree-ledger continue to work.
export type {
  Principle,
  Rule,
  Implementation,
  PrincipleValueMetrics,
  LedgerPrinciple,
  LedgerRule,
  LedgerTreeStore,
  LegacyPrincipleTrainingState,
  LegacyPrincipleTrainingStore,
  HybridLedgerStore,
  ImplementationLifecycleState,
};
export type { ReuseEvidenceActor, ReuseEvidenceEntry };
export { TREE_NAMESPACE };


export class LedgerIntegrityError extends Error {
  public readonly filePath: string;
  constructor(message: string, filePath: string) {
    super(message);
    this.name = 'LedgerIntegrityError';
    this.filePath = filePath;
  }
}

/** The existing public stateDir argument is the workspace's canonical .state directory. */
function workspaceFor(stateDir: string): string {
  if (path.basename(path.resolve(stateDir)) !== '.state') throw new Error('Expected canonical workspace .state directory');
  return path.dirname(path.resolve(stateDir));
}

function assertMigrated(stateDir: string): void {
  // Existence only: never parse or read the old ledger in normal runtime.
  // A stopped, explicit one-time importer must verify parity and remove it.
  if (fs.existsSync(path.join(stateDir, 'principle_training_state.json'))) {
    throw new LedgerIntegrityError('ledger_cutover_required: Principle ledger cutover required; stop PD and run the one-time migration before retrying.', resolveStateDbPath(workspaceFor(stateDir)));
  }
}

/** Opens the sole authoritative store for short row transactions. */
function withLedgerConnection<T>(stateDir: string, operation: (connection: SqliteConnection) => T): T {
  const workspaceDir = workspaceFor(stateDir);
  assertMigrated(stateDir);
  const connection = new SqliteConnection(workspaceDir);
  try {
    ensurePrincipleLedgerSchema(connection);
    return connection.getDb().transaction(() => {
      const state = readSqlitePrincipleLedgerState(connection);
      if (state.availability.status === 'unreadable') throw new LedgerIntegrityError('ledger_unavailable: ' + state.availability.problem, resolveStateDbPath(workspaceDir));
      return operation(connection);
    }).immediate();
  } finally { connection.close(); }
}

export function readLedgerState(stateDir: string, existingConnection?: SqliteConnection): { ledger: HybridLedgerStore; availability: SqliteLedgerAvailability } {
  const empty = { trainingStore: {}, tree: createEmptyTree() };
  try {
    const workspaceDir = workspaceFor(stateDir);
    assertMigrated(stateDir);
    if (existingConnection) return readSqlitePrincipleLedgerState(existingConnection);
    if (!fs.existsSync(resolveStateDbPath(workspaceDir))) return { ledger: empty, availability: { status: 'empty' } };
    const connection = new SqliteConnection({ workspaceDir, readonly: true });
    try { return readSqlitePrincipleLedgerState(connection); } finally { connection.close(); }
  } catch (error: unknown) {
    return { ledger: empty, availability: { status: 'unreadable', problem: error instanceof Error ? error.message : String(error) } };
  }
}

export function loadLedger(stateDir: string): HybridLedgerStore {
  const result = readLedgerState(stateDir);
  if (result.availability.status === 'unreadable') throw new LedgerIntegrityError(result.availability.problem, resolveStateDbPath(workspaceFor(stateDir)));
  return result.ledger;
}

export function addPrincipleToLedger(stateDir: string, principle: LedgerPrinciple): LedgerPrinciple {
  return withLedgerConnection(stateDir, connection => addSqlitePrinciple(connection, principle));
}

export function updatePrinciple(stateDir: string, principleId: string, updates: Partial<LedgerPrinciple>,
  options?: { readonly onlyFromStatus?: readonly PrincipleStatus[] }): LedgerPrinciple {
  assertMigrated(stateDir);
  if (!fs.existsSync(resolveStateDbPath(workspaceFor(stateDir)))) throw new Error(`Cannot update missing principle "${principleId}".`);
  return withLedgerConnection(stateDir, connection => updateSqlitePrinciple(connection, principleId, { updates, ...options }));
}

export function appendReuseEvidence(stateDir: string, principleId: string, entry: ReuseEvidenceEntry): { principleId: string; reuseEvidence: ReuseEvidenceEntry[]; appended: boolean } {
  validateReuseEvidenceEntry(entry);
  if (!isCanonicalBindingPrincipleId(principleId)) throw new Error(`Cannot append reuse evidence: target principleId "${principleId}" is not a canonical UUID ledger principle id.`);
  assertMigrated(stateDir);
  if (!fs.existsSync(resolveStateDbPath(workspaceFor(stateDir)))) throw new Error(`Cannot append reuse evidence to missing principle "${principleId}".`);
  return withLedgerConnection(stateDir, connection => appendSqliteReuseEvidence(connection, principleId, entry));
}

export function updatePrincipleValueMetrics(stateDir: string, principleId: string, metrics: PrincipleValueMetrics): PrincipleValueMetrics {
  return withLedgerConnection(stateDir, connection => updateSqlitePrincipleMetrics(connection, principleId, metrics));
}

/** Recompute deletion in the same row transaction; never save a stale ledger snapshot. */
export function removeLedgerOrphanReferences(stateDir: string, orphanIdsByPrinciple: Map<string, Set<string>>): { principleId: string; removedIds: string[] }[] {
  return withLedgerConnection(stateDir, connection => connection.getDb().transaction(() => {
    const snapshot = readSqlitePrincipleLedgerState(connection);
    if (snapshot.availability.status === 'unreadable') throw new Error(snapshot.availability.problem);
    const removed: { principleId: string; removedIds: string[] }[] = [];
    for (const [principleId, orphanIds] of orphanIdsByPrinciple) {
      const entry = snapshot.ledger.tree.principles[principleId];
      if (!entry) continue;
      const ids = entry.derivedFromPainIds.filter(id => orphanIds.has(id));
      if (!ids.length) continue;
      updateSqlitePrinciple(connection, principleId, { updates: { derivedFromPainIds: entry.derivedFromPainIds.filter(id => !orphanIds.has(id)) } });
      removed.push({ principleId, removedIds: ids });
    }
    return removed;
  }).immediate());
}

// Independent evidence recovery and candidate coordination retain their existing lock primitive.
export { withLock, LockAcquisitionError } from './ledger-file-lock.js';

export interface PrincipleSubtree {
  principle: LedgerPrinciple;
  rules: {
    rule: LedgerRule;
    implementations: Implementation[];
  }[];
}

export function getPrincipleSubtree(stateDir: string, principleId: string): PrincipleSubtree | undefined {
  const ledger = loadLedger(stateDir);
  const principle = ledger.tree.principles[principleId];
  if (!principle) {
    return undefined;
  }
  return {
    principle,
    rules: principle.ruleIds
      .map((ruleId) => ledger.tree.rules[ruleId])
      .filter((rule): rule is LedgerRule => rule !== undefined)
      .map((rule) => ({
        rule,
        implementations: rule.implementationIds
          .map((implementationId) => ledger.tree.implementations[implementationId])
          .filter((implementation): implementation is Implementation => implementation !== undefined),
      })),
  };
}

function bindingFailure(reason: string): RuleCandidateBindingFailure {
  return { ok: false, reason, nextAction: 'Reload the binding review; preserve existing evidence and resolve the reported conflict before retrying.' };
}

export async function createRuleCandidateBindingReview(
  stateDir: string, candidateId: string,
  options: { sources: RuleCandidateBindingSources; search?: string; limit?: number },
): Promise<RuleCandidateBindingReview> {
  const { sources } = options;
  const state = readLedgerState(stateDir);
  if (state.availability.status === 'unreadable') return bindingFailure(state.availability.corrupt ? 'ledger_corrupt' : 'ledger_unavailable');
  const currentBinding = Object.hasOwn(state.ledger.tree.ruleCandidateBindings ?? {}, candidateId)
    ? state.ledger.tree.ruleCandidateBindings?.[candidateId]?.revisions.at(-1) ?? null : null;
  try {
    // Review remains reachable for revocation even if historical source material disappeared.
    let candidateMaterial;
    try { candidateMaterial = await sources.loadCandidateMaterial(candidateId); }
    catch (error) { if (currentBinding?.action !== 'bind') throw error; }
    if (currentBinding?.action === 'bind' && !isRuleCandidateMaterial(candidateMaterial, candidateId, 'rule')) {
      const unavailable = { candidate: null, task: null, run: null, artifact: null };
      return { ok: true, candidateId, candidateMaterial: unavailable, reviewedCandidateDigest: currentBinding.reviewedCandidateDigest,
        currentRevision: currentBinding.revision, currentBinding, eligibleTargets: [] };
    }
    if (!candidateMaterial) return bindingFailure('candidate_missing');
    if (!isRuleCandidateMaterial(candidateMaterial, candidateId, 'rule')) return bindingFailure('candidate_ineligible');
    if (currentBinding?.action === 'bind') {
      return { ok: true, candidateId, candidateMaterial, reviewedCandidateDigest: currentBinding.reviewedCandidateDigest,
        currentRevision: currentBinding.revision, currentBinding, eligibleTargets: [] };
    }
    const eligibleTargets: { principle: LedgerPrinciple; reviewedPrincipleDigest: string }[] = [];
    const limit = Math.max(1, Math.min(20, Number.isInteger(options.limit) ? options.limit ?? 20 : 20));
    const search = (options.search ?? '').trim().toLowerCase();
    for (const principle of Object.values(state.ledger.tree.principles)) {
      if (search && !principle.id.toLowerCase().includes(search) && !(typeof principle.text === 'string' && principle.text.toLowerCase().includes(search))) continue;
      if (await isEligibleRuleBindingTarget(principle, sources)) eligibleTargets.push({ principle, reviewedPrincipleDigest: computeRuleCandidateReviewDigest(principle) });
      if (eligibleTargets.length >= limit) break;
    }
    return { ok: true, candidateId, candidateMaterial, reviewedCandidateDigest: computeRuleCandidateReviewDigest(candidateMaterial), currentRevision: currentBinding?.revision ?? 0, currentBinding, eligibleTargets };
  } catch { return bindingFailure('review_source_unavailable'); }
}

export async function mutateRuleCandidateBinding(
  stateDir: string, input: RuleCandidateBindingMutation, sources: RuleCandidateBindingSources,
): Promise<RuleCandidateBindingMutationResult> {
  try {
      const state = readLedgerState(stateDir);
      if (state.availability.status === 'unreadable') return bindingFailure(state.availability.corrupt ? 'ledger_corrupt' : 'ledger_unavailable');
      if (!isRecord(input) || typeof input.candidateId !== 'string' || !input.candidateId.trim()
        // The candidateId becomes a computed object key in the persisted map;
        // refuse prototype-shaped keys outright instead of relying on spread
        // semantics to keep them inert.
        || ['__proto__', 'constructor', 'prototype'].includes(input.candidateId)
        || !isRecord(input.owner) || typeof input.owner.actorId !== 'string' || !input.owner.actorId.trim() || input.owner.source !== 'authenticated_console'
        || !isRecord(input.request)) return bindingFailure('invalid_request');
      const {request} = input;
      const allowed = request.action === 'bind'
        ? ['action', 'principleId', 'expectedRevision', 'expectedCandidateDigest', 'expectedPrincipleDigest', 'reason', 'requestId', 'resumeOnce']
        : ['action', 'expectedRevision', 'reason', 'requestId', 'resumeOnce'];
      if (Object.keys(request).some(key => !allowed.includes(key)) || !['bind', 'revoke'].includes(request.action)
        || !Number.isInteger(request.expectedRevision) || request.expectedRevision < 0
        || typeof request.reason !== 'string' || !request.reason.trim() || request.reason.length > 2000
        || typeof request.requestId !== 'string' || !request.requestId.trim() || request.requestId.length > 200
        || (request.action === 'bind' && (request.resumeOnce !== true || !isCanonicalBindingPrincipleId(request.principleId) || !isBindingDigest(request.expectedCandidateDigest) || !isBindingDigest(request.expectedPrincipleDigest)))
        || (request.action === 'revoke' && request.resumeOnce !== false)) return bindingFailure('invalid_request');
      const bindings = state.ledger.tree.ruleCandidateBindings ?? {};
      const history = Object.hasOwn(bindings, input.candidateId) ? bindings[input.candidateId] : undefined;
      const current = history?.revisions.at(-1);
      const success = (binding: NonNullable<typeof current>, status: 'bound' | 'already_bound' | 'revoked' | 'already_revoked'): RuleCandidateBindingMutationResult =>
        ({ ok: true, status, binding, runtimeDeactivated: false, inFlightOperationsMayComplete: true });
      // Workspace scoping is provided by this ledger file; actor/request keys are global within it.
      for (const binding of Object.values(bindings)) for (const revision of binding.revisions) {
        if (revision.owner.actorId !== input.owner.actorId || revision.requestId !== request.requestId) continue;
        const same = binding.candidateId === input.candidateId && revision.action === request.action && revision.reason === request.reason
          && revision.revision - 1 === request.expectedRevision && (request.action !== 'bind' || (revision.principleId === request.principleId
            && revision.reviewedCandidateDigest === request.expectedCandidateDigest && revision.reviewedPrincipleDigest === request.expectedPrincipleDigest));
        return same ? success(revision, revision.action === 'bind' ? 'already_bound' : 'already_revoked') : bindingFailure('idempotency_conflict');
      }
      if ((current?.revision ?? 0) !== request.expectedRevision) return bindingFailure('stale_revision');
      // The stored idempotent Owner decisions above remain replayable. The
      // current product cannot create a new manual link even before evidence
      // or a machine fact exists, and the decision is made under this lock.
      if (request.action === 'bind' && sources.writeMode === 'history_only') {
        return { ok: false, reason: 'source_rule_system_waiting',
          nextAction: 'No manual linkage is needed. PD only prepares an approval when evidence supports it.' };
      }
      let principleId: string;
      let reviewedCandidateDigest: string;
      let reviewedPrincipleDigest: string;
      if (request.action === 'revoke') {
        if (!current) return bindingFailure('binding_missing');
        if (current.action === 'revoke') return success(current, 'already_revoked');
        ({ principleId, reviewedCandidateDigest, reviewedPrincipleDigest } = current);
      } else {
        const candidateMaterial = await sources.loadCandidateMaterial(input.candidateId);
        if (!candidateMaterial) return bindingFailure('candidate_missing');
        if (!isRuleCandidateMaterial(candidateMaterial, input.candidateId, 'rule')) return bindingFailure('candidate_ineligible');
        const principle = Object.hasOwn(state.ledger.tree.principles, request.principleId) ? state.ledger.tree.principles[request.principleId] : undefined;
        if (!principle) return bindingFailure('target_missing');
        if (!await isEligibleRuleBindingTarget(principle, sources)) return bindingFailure('target_ineligible');
        reviewedCandidateDigest = computeRuleCandidateReviewDigest(candidateMaterial);
        reviewedPrincipleDigest = computeRuleCandidateReviewDigest(principle);
        if (request.expectedCandidateDigest !== reviewedCandidateDigest || request.expectedPrincipleDigest !== reviewedPrincipleDigest) return bindingFailure('stale_digest');
        principleId = principle.id;
        if (current?.action === 'bind') return current.principleId === principleId ? success(current, 'already_bound') : bindingFailure('binding_conflict');
      }
      const revision = { revision: (current?.revision ?? 0) + 1, decisionId: randomUUID(), requestId: request.requestId,
        action: request.action, principleId, reason: request.reason, decidedAt: new Date().toISOString(),
        owner: { actorId: input.owner.actorId, source: 'authenticated_console' as const }, reviewedCandidateDigest, reviewedPrincipleDigest };
      // Sources were validated before entering this synchronous SQLite transaction.
      // Re-check the exact reviewed principle and binding history before appending;
      // same request replay still succeeds after a concurrent process commits it.
      return withLedgerConnection(stateDir, connection => connection.getDb().transaction(() => {
        const fresh = readSqlitePrincipleLedgerState(connection);
        if (fresh.availability.status === 'unreadable') return bindingFailure(fresh.availability.corrupt ? 'ledger_corrupt' : 'ledger_unavailable');
        const currentBindings = fresh.ledger.tree.ruleCandidateBindings ?? {};
        for (const binding of Object.values(currentBindings)) for (const prior of binding.revisions) {
          if (prior.owner.actorId !== input.owner.actorId || prior.requestId !== request.requestId) continue;
          const same = binding.candidateId === input.candidateId && prior.action === request.action && prior.reason === request.reason
            && prior.revision - 1 === request.expectedRevision && (request.action !== 'bind' || (prior.principleId === request.principleId
              && prior.reviewedCandidateDigest === request.expectedCandidateDigest && prior.reviewedPrincipleDigest === request.expectedPrincipleDigest));
          return same ? success(prior, prior.action === 'bind' ? 'already_bound' : 'already_revoked') : bindingFailure('idempotency_conflict');
        }
        const latest = currentBindings[input.candidateId]?.revisions.at(-1);
        if ((latest?.revision ?? 0) !== (current?.revision ?? 0)) return bindingFailure('stale_revision');
        if (request.action === 'bind') {
          const target = fresh.ledger.tree.principles[request.principleId];
          if (!target || computeRuleCandidateReviewDigest(target) !== reviewedPrincipleDigest) return bindingFailure('stale_digest');
        }
        if (!appendSqliteRuleCandidateBindingRevision(connection, input.candidateId, revision).inserted) return bindingFailure('binding_write_unavailable');
        return success(revision, revision.action === 'bind' ? 'bound' : 'revoked');
      }).immediate());
  } catch { return bindingFailure('binding_write_unavailable'); }
}
