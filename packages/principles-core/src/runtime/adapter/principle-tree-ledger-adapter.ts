/**
 * PrincipleTreeLedgerAdapter — bridges LedgerAdapter interface to principle-tree-ledger.ts.
 *
 * Lives in principles-core/runtime so pd-cli can use the same adapter
 * as openclaw-plugin without depending on openclaw-plugin private code.
 */

import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { Value } from '@sinclair/typebox/value';
import {
  addPrincipleToLedger,
  createRuleCandidateBindingReview,
  mutateRuleCandidateBinding,
  appendReuseEvidence as appendReuseEvidenceToLedger,
  readLedgerState,
  updatePrinciple,
  validateReuseEvidenceEntry,
} from '../../principle-tree-ledger.js';
// Phase 7.2 P1-02: the async lock twin is INTERNAL to core (relative import;
// not on the package exports map) - an in-core consumer never widens the
// public surface.
import { withLedgerConnection } from '../store/principle-ledger-access.js';
import { tryAppendExactReuseEvidence } from '../store/sqlite-principle-ledger-store.js';
import type { SqliteConnection } from '../store/sqlite-connection.js';
import { withLockAsync, type LockOptions } from '../../ledger-file-lock.js';
import { isCanonicalBindingPrincipleId } from '../principle-tree/rule-candidate-binding.js';
import type { CandidatePrincipleIdentityResolution, RuleCandidateBindingSources, RuleCandidateBindingReview, RuleCandidateBindingMutation, RuleCandidateBindingMutationResult } from '../types/rule-candidate-binding.js';
import { isRecord } from '../principle-tree/ledger-codec.js';
import type { LedgerAdapter, LedgerPrincipleEntry } from '../candidate-intake.js';
import type { ReuseEvidenceEntry } from '../types/principle-schema.js';
import { computeTrustedPrincipleDigest, type RouterTrustedPrinciple, type RouterTrustedPrincipleSource } from '../internalization/router-context-evidence.js';
import { DiagnosticianRecommendationV2Schema } from '../diagnostician-output.js';
import { resolveSourceDeclaredRelations, type SourceRelationCandidateRow } from '../diagnostician-association-shadow.js';

const VALID_EVALUABILITIES = ['deterministic', 'weak_heuristic', 'manual_only'] as const;

/**
 * Phase 7.2 P1-02 — candidate-level coordination lock naming. The lock file
 * lives under `<stateDir>/candidate-coordination/`, one per candidate, so two
 * processes working the SAME candidate serialize their
 * re-check → write window while different candidates never contend.
 *
 * Path-injection defence (rc-1): candidateId is untrusted runtime data. Only
 * the conservative charset survives verbatim ([A-Za-z0-9._-], no separators,
 * bounded); anything else — including traversal payloads — is reduced to its
 * sha256 hex, which cannot escape the lock directory.
 */
function candidateCoordinationLockPath(stateDir: string, candidateId: string): string {
  const safe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(candidateId)
    ? candidateId
    : createHash('sha256').update(candidateId, 'utf8').digest('hex');
  return path.join(stateDir, 'candidate-coordination', safe);
}

/** Tight retry budget: the locked section is file/SQLite I/O only — never LLM/network. */
const CANDIDATE_COORDINATION_LOCK_OPTIONS = {
  maxRetries: 60,
  baseRetryDelayMs: 15,
  maxRetryDelayMs: 250,
} as const;

function extractCandidateIdStatic(sourceRef: string): string {
  if (sourceRef.startsWith('candidate://')) {
    return sourceRef.slice('candidate://'.length);
  }
  return sourceRef;
}

function expandToLedgerPrincipleStatic(entry: LedgerPrincipleEntry, candidateId: string) {
  if (!VALID_EVALUABILITIES.includes(entry.evaluability)) {
    throw new Error(
      `Invalid evaluability value: ${entry.evaluability}. Must be one of: ${VALID_EVALUABILITIES.join(', ')}`,
    );
  }

  return {
    id: entry.id,
    version: 1,
    text: entry.text,
    triggerPattern: entry.triggerPattern ?? '',
    action: entry.action ?? '',
    status: 'candidate' as const,
    evaluability: entry.evaluability,
    priority: 'P1' as const,
    scope: 'general' as const,
    valueScore: 0,
    adherenceRate: 0,
    painPreventedCount: 0,
    derivedFromPainIds: [candidateId],
    ruleIds: [],
    conflictsWithPrincipleIds: [],
    createdAt: entry.createdAt,
    updatedAt: entry.createdAt,
  };
}

/**
 * PrincipleTreeLedgerAdapter — bridges 11-field LedgerPrincipleEntry to ledger file.
 *
 * Maintains an in-memory idempotency map. Create once and reuse
 * across calls within the same process lifetime.
 */
export class PrincipleTreeLedgerAdapter implements LedgerAdapter {
  readonly #stateDir: string;
  readonly #reviewSources?: RuleCandidateBindingSources;
  readonly #coordinationLockOptions?: LockOptions;
  readonly #entryMap = new Map<string, LedgerPrincipleEntry>();

  constructor(opts: { stateDir: string; reviewSources?: RuleCandidateBindingSources; coordinationLockOptions?: LockOptions }) {
    this.#stateDir = opts.stateDir;
    this.#reviewSources = opts.reviewSources;
    // Internal test seam (never a product switch): the production budget is
    // ~15 s of bounded retries, which is correct for a real contender but makes
    // a "lock is held, must fail loud" test pay the whole budget on Windows
    // (measured 120 s for one intake). Tests inject a SHORT budget and still
    // exercise the real O_EXCL lock, real PID-liveness and the real fail-loud
    // path — nothing about the concurrency mechanism is bypassed.
    this.#coordinationLockOptions = opts.coordinationLockOptions;
  }

  /** Keep the binding authority stable through a synchronous state-store CAS. */
  withLockedRuleCandidateIdentity<T>(candidateId: string, operation: (identity: CandidatePrincipleIdentityResolution) => T, connection: SqliteConnection): T {
    return connection.getDb().transaction(() =>
      operation(this.resolveCandidatePrincipleIdentity(candidateId, 'rule', readLedgerState(this.#stateDir, connection)))).immediate();
  }

  /**
   * Phase 7.2 P1-02 — per-candidate cross-process coordination lock. Serializes
   * the intake critical section (admission re-read → park / owner-decision
   * check → ledger identity re-confirm → write / evidence → state transition)
   * for ONE candidate across processes. Different candidates never contend;
   * ledger row transactions execute inside this candidate coordination. Fail-loud on timeout (LockAcquisitionError) — a contender
   * NEVER bypasses the lock to write (P1-C06). The locked section is bounded
   * file/SQLite I/O only: callers must not await LLM/network inside.
   * Crash recovery: PID-liveness stale cleanup, same discipline as the
   * ledger lock (a dead holder's lock is reclaimable, a live one's never).
   */
  async withCandidateCoordination<T>(candidateId: string, fn: () => Promise<T>): Promise<T> {
    return withLockAsync(
      candidateCoordinationLockPath(this.#stateDir, candidateId),
      fn,
      this.#coordinationLockOptions ?? CANDIDATE_COORDINATION_LOCK_OPTIONS,
    );
  }

  /** One file snapshot; never combine availability and identity from separate reads. */
  resolveCandidatePrincipleIdentity(
    candidateId: string,
    candidateKind: unknown,
    preloadedState?: ReturnType<typeof readLedgerState>,
  ): CandidatePrincipleIdentityResolution {
    const unresolved = (reason: Extract<CandidatePrincipleIdentityResolution, { status: 'unresolved' }>['reason']): CandidatePrincipleIdentityResolution =>
      ({ status: 'unresolved', reason, nextAction: 'Review the candidate identity and current ledger evidence in the Owner Console.' });
    const state = preloadedState ?? readLedgerState(this.#stateDir);
    if (state.availability.status === 'unreadable') return unresolved(state.availability.corrupt ? 'ledger_corrupt' : 'ledger_unavailable');
    if (!candidateId.trim()) return unresolved('candidate_missing');
    // A candidate's DELIVERY channel is not its ledger identity. Lineage
    // (`derivedFromPainIds` / reuse evidence) is the authority: a prompt,
    // implementation or defer candidate that the ledger records as deriving
    // principle P resolves to P. Rule candidates keep their explicit Owner
    // binding. Only a value outside the known kind set is a type violation.
    // (Production evidence: prompt candidate 71cb5a36-… derives principle
    // 4c7dab25-…, yet chain stamping/dispatch refused it as ineligible.)
    const KNOWN_CANDIDATE_KINDS = ['principle', 'rule', 'prompt', 'implementation', 'defer'] as const;
    if (!KNOWN_CANDIDATE_KINDS.includes(candidateKind as (typeof KNOWN_CANDIDATE_KINDS)[number])) {
      return unresolved('candidate_kind_invalid');
    }
    const {tree} = state.ledger;
    const checkedAt = new Date().toISOString();
    if (candidateKind === 'rule') {
      const binding = Object.hasOwn(tree.ruleCandidateBindings ?? {}, candidateId) ? tree.ruleCandidateBindings?.[candidateId]?.revisions.at(-1) : undefined;
      if (!binding) return unresolved('missing');
      if (binding.action === 'revoke') return unresolved('binding_revoked');
      const target = Object.hasOwn(tree.principles, binding.principleId) ? tree.principles[binding.principleId] : undefined;
      if (!target) return unresolved('target_missing');
      if (!['candidate', 'probation', 'active'].includes(target.status)) return unresolved('target_ineligible');
      return { status: 'resolved', candidateId, principleId: binding.principleId, basis: 'owner_rule_binding', bindingRevision: binding.revision, decisionId: binding.decisionId, checkedAt };
    }
    const derived = new Set<string>();
    const reused = new Set<string>();
    for (const principle of Object.values(tree.principles)) {
      // Non-UUID rows (e.g. legacy T-NN bootstrap seeds) can never hold canonical
      // principle identity. Their historical derived/reuse references are left
      // untouched on disk but do not resolve or block canonical identity — this
      // also prevents a later valid UUID Owner decision from becoming ambiguous.
      if (!isCanonicalBindingPrincipleId(principle.id)) continue;
      if (principle.derivedFromPainIds.includes(candidateId)) derived.add(principle.id);
      if (principle.reuseEvidence !== undefined && !Array.isArray(principle.reuseEvidence)) return unresolved('ledger_corrupt');
      for (const evidence of principle.reuseEvidence ?? []) {
        try { validateReuseEvidenceEntry(evidence); }
        catch { return unresolved('ledger_corrupt'); }
        if (evidence.candidateId === candidateId) reused.add(principle.id);
      }
    }
    const all = new Set([...derived, ...reused]);
    if (!all.size) return unresolved('missing');
    if (all.size > 1) return unresolved(derived.size && reused.size ? 'conflicting_authorities' : 'ambiguous');
    const [principleId] = all;
    if (!isCanonicalBindingPrincipleId(principleId)) return unresolved('target_ineligible');
    return { status: 'resolved', candidateId, principleId, basis: derived.size ? 'derived_candidate' : 'principle_reuse', checkedAt };
  }

  async createRuleCandidateBindingReview(candidateId: string, options: { search?: string; limit?: number } = {}): Promise<RuleCandidateBindingReview> {
    if (!this.#reviewSources) return { ok: false, reason: 'review_source_unavailable', nextAction: 'Connect the persisted candidate review sources.' };
    return createRuleCandidateBindingReview(this.#stateDir, candidateId, { ...options, sources: this.#reviewSources });
  }

  /**
   * SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Step 2 (PRI-1146 continuation):
   * Read-only shadow resolution of one rule candidate's model-declared
   * `principleAssociation` via `resolveSourceDeclaredRelations`.
   *
   * Hard governance invariant (PD-Console-SPEC v0.6 §6.2):
   *   - ALWAYS returns `mode: 'shadow'` and `authorizesGeneration: false`;
   *   - strictly read-only — never writes `ruleCandidateBindings`, never starts
   *     Scribe, and never treats a `proposed` hit as an Owner Identity Receipt.
   */
  resolveRuleCandidateShadowAssociation(input: {
    readonly candidateId: string;
    readonly artifactId: string;
    readonly taskId: string;
    readonly runId: string;
    readonly envelope: unknown;
    readonly runOutput: unknown;
    readonly candidates: readonly {
      readonly candidateId: string;
      readonly artifactId: string;
      readonly recommendationKind: string;
      readonly sourceRecommendationJson: string;
    }[];
    /** Explicit snapshot for callers taking a matched target/version fact. */
    readonly ledgerSnapshot?: ReturnType<typeof readLedgerState>;
  }):
    | {
      readonly mode: 'shadow';
      readonly source: 'source_declared_relation';
      readonly status: 'proposed';
      readonly reason: 'canonical_identity_proposed';
      readonly principleId: string;
      readonly principleText: string | null;
      readonly recommendationRef: string;
      readonly targetCandidateId?: string;
      readonly semanticCorrectness: 'not_evaluated';
      readonly authorizesGeneration: false;
    }
    | {
      readonly mode: 'shadow';
      readonly source: 'source_declared_relation';
      readonly status: 'unresolved';
      readonly reason: string;
      readonly nextAction: string;
      readonly recommendationRef?: string;
      readonly authorizesGeneration: false;
    } {
    const unresolved = (reason: string, nextAction: string, recommendationRef?: string) => ({
      mode: 'shadow' as const,
      source: 'source_declared_relation' as const,
      status: 'unresolved' as const,
      reason,
      nextAction,
      ...(recommendationRef !== undefined ? { recommendationRef } : {}),
      authorizesGeneration: false as const,
    });

    const parsedRows: SourceRelationCandidateRow[] = [];
    let targetRowPresent = false;
    for (const row of input.candidates) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.sourceRecommendationJson);
      } catch {
        if (row.candidateId === input.candidateId) {
          return unresolved(
            'candidate_material_invalid',
            'Inspect persisted candidate sourceRecommendationJson; shadow suggestion remains unresolved.',
          );
        }
        continue;
      }
      if (!Value.Check(DiagnosticianRecommendationV2Schema, parsed)) {
        if (row.candidateId === input.candidateId) {
          return unresolved(
            'candidate_material_invalid',
            'The rule candidate sourceRecommendation is not a valid V2 recommendation; choose the target principle manually.',
          );
        }
        continue;
      }
      if (row.candidateId === input.candidateId) targetRowPresent = true;
      parsedRows.push({
        candidateId: row.candidateId,
        artifactId: row.artifactId,
        recommendationKind: row.recommendationKind,
        sourceRecommendation: parsed,
      });
    }
    if (!targetRowPresent) {
      return unresolved(
        'candidate_material_invalid',
        'Persisted candidate material for this rule candidate could not be reconstructed; choose the target principle manually.',
      );
    }

    const ledgerState = input.ledgerSnapshot ?? readLedgerState(this.#stateDir);
    const resolveCanonicalEligibility = (
      principleId: string,
    ): { eligible: true } | { eligible: false; reason: 'missing' | 'ineligible' | 'ledger_unavailable' | 'ledger_corrupt' } => {
      if (ledgerState.availability.status === 'unreadable') {
        return { eligible: false, reason: ledgerState.availability.corrupt ? 'ledger_corrupt' : 'ledger_unavailable' };
      }
      if (!isCanonicalBindingPrincipleId(principleId)) {
        return { eligible: false, reason: 'ineligible' };
      }
      const entry = Object.hasOwn(ledgerState.ledger.tree.principles, principleId)
        ? ledgerState.ledger.tree.principles[principleId]
        : undefined;
      if (!entry) return { eligible: false, reason: 'missing' };
      if (!['candidate', 'probation', 'active'].includes(entry.status)) return { eligible: false, reason: 'ineligible' };
      return { eligible: true };
    };

    const resolved = resolveSourceDeclaredRelations({
      envelope: input.envelope,
      runOutput: input.runOutput,
      runLineage: { taskId: input.taskId, runId: input.runId },
      candidates: parsedRows,
      taskId: input.taskId,
      runId: input.runId,
      artifactId: input.artifactId,
      resolvePrincipleCandidate: (targetCandidateId) =>
        this.resolveCandidatePrincipleIdentity(targetCandidateId, 'principle', ledgerState),
      resolveCanonicalEligibility,
    });
    if (!resolved.ok) {
      return unresolved(resolved.reason, resolved.nextAction);
    }
    const match = resolved.resolutions.find((entry) => entry.candidateId === input.candidateId);
    if (!match) {
      return unresolved(
        'candidate_mapping_invalid',
        'No shadow association resolution matched this rule candidate; choose the target principle manually.',
      );
    }
    if (match.status === 'proposed') {
      const principleText = ledgerState.availability.status !== 'unreadable'
        && Object.hasOwn(ledgerState.ledger.tree.principles, match.principleId)
        ? (ledgerState.ledger.tree.principles[match.principleId]?.text ?? null)
        : null;
      return {
        mode: 'shadow',
        source: 'source_declared_relation',
        status: 'proposed',
        reason: 'canonical_identity_proposed',
        principleId: match.principleId,
        principleText,
        recommendationRef: match.recommendationRef,
        ...(match.targetCandidateId !== undefined ? { targetCandidateId: match.targetCandidateId } : {}),
        semanticCorrectness: 'not_evaluated',
        authorizesGeneration: false,
      };
    }
    return unresolved(match.reason, match.nextAction, match.recommendationRef);
  }

  async mutateRuleCandidateBinding(input: RuleCandidateBindingMutation): Promise<RuleCandidateBindingMutationResult> {
    // Revocation intentionally never calls candidate sources, even after source deletion.
    return mutateRuleCandidateBinding(this.#stateDir, input, this.#reviewSources ?? { loadCandidateMaterial: async () => null });
  }

  tryAppendExactReuseEvidence(text: string, evidence: ReuseEvidenceEntry): { principleId: string; evidence: ReuseEvidenceEntry } | null {
    return withLedgerConnection(this.#stateDir, connection => tryAppendExactReuseEvidence(connection, text, evidence));
  }

  writeProbationEntry(entry: LedgerPrincipleEntry): LedgerPrincipleEntry {
    const candidateId = extractCandidateIdStatic(entry.sourceRef);
    const existing = this.#entryMap.get(candidateId);
    if (existing) return existing;

    const ledgerPrinciple = expandToLedgerPrincipleStatic(entry, candidateId);
    // Phase 7.2 B1 — addPrincipleToLedger runs the deterministic
    // exact-duplicate guard inside its lock. When an eligible existing
    // principle already carries the same normalized text, NO new entry is
    // registered and the SURVIVING principle comes back. The returned entry
    // view then carries the existing principle's id, so the intake service can
    // detect the dedup (minted id ≠ returned id), resolve this candidate onto
    // the existing principle, and audit the resolution outside the lock.
    //
    // A dedup resolution is deliberately NOT cached in #entryMap: until the
    // audit lands (appendReuseEvidence), the candidate has NO durable ledger
    // relationship — existsForCandidate must keep reporting null so an
    // in-process retry re-runs the full path (write → dedup → audit) instead
    // of short-circuiting at intake step 2 with an unaudited "success". Once
    // the audit lands, findReuseResolutionForCandidate (step 2b) is the
    // durable short-circuit.
    const survivor = addPrincipleToLedger(this.#stateDir, ledgerPrinciple);
    if (survivor.id !== ledgerPrinciple.id) {
      // Phase 7.2 P2-01 — classify the dedup by OWNERSHIP, computed from the
      // survivor the ledger lock returned (never a lock-external re-read):
      //   - the survivor's derivedFromPainIds already contains this
      //     candidateId → a concurrent/retried write of the SAME candidate
      //     landed on its own principle. Idempotent replay: the durable
      //     lineage relationship exists, so the entry IS cacheable exactly
      //     like a fresh write, and the caller must NOT append self-reuse
      //     evidence.
      //   - otherwise → a DIFFERENT candidate's principle survived: a genuine
      //     cross-candidate resolution that stays uncacheable until the
      //     caller's appendReuseEvidence audit lands (findReuseResolutionFor
      //     Candidate is then the durable short-circuit).
      const survivorAlreadyDerivedFromThisCandidate = survivor.derivedFromPainIds.includes(candidateId);
      const dedupView: LedgerPrincipleEntry = {
        ...entry,
        id: survivor.id,
        text: survivor.text,
        ...(survivor.triggerPattern !== '' ? { triggerPattern: survivor.triggerPattern } : {}),
        ...(survivor.action !== '' ? { action: survivor.action } : {}),
        exactDedupResolution: {
          survivingPrincipleId: survivor.id,
          survivorAlreadyDerivedFromThisCandidate,
        },
      };
      if (survivorAlreadyDerivedFromThisCandidate) {
        this.#entryMap.set(candidateId, dedupView);
      }
      return dedupView;
    }
    this.#entryMap.set(candidateId, entry);
    return entry;
  }

  existsForCandidate(candidateId: string): LedgerPrincipleEntry | null {
    const cached = this.#entryMap.get(candidateId);
    if (cached) return cached;

    const { ledger } = readLedgerState(this.#stateDir);
    const found = Object.values(ledger.tree.principles).find((p) =>
      isCanonicalBindingPrincipleId(p.id) && p.derivedFromPainIds.includes(candidateId),
    );
    if (!found) return null;

    return {
      id: found.id,
      title: '',
      status: 'probation' as const,
      sourceRef: `candidate://${candidateId}`,
      artifactRef: '',
      taskRef: '',
      text: found.text,
      triggerPattern: found.triggerPattern,
      action: found.action,
      evaluability: 'weak_heuristic' as const,
      createdAt: found.createdAt,
    };
  }

  /**
   * Owner Decision Experience v1 Phase A (§9.1): plural ledger lookup for
   * identity binding. Governance publication requires a UNIQUE ledger target —
   * `existsForCandidate` intentionally returns the first match (legacy intake
   * idempotency semantics), which cannot distinguish "exactly one" from
   * "several". Returns every ledger principle referencing the candidate.
   */
  listForCandidate(candidateId: string): { id: string }[] {
    const { ledger } = readLedgerState(this.#stateDir);
    return Object.values(ledger.tree.principles)
      .filter((p) => p.derivedFromPainIds.includes(candidateId))
      .map((p) => ({ id: p.id }));
  }

  /**
   * PRI-917 PR3B Phase 2 — the reuse-side resolution lookup (LedgerAdapter
   * contract, see candidate-intake.ts). Scans `reuseEvidence[]` for the
   * candidate; never touches `derivedFromPainIds` / existsForCandidate.
   *
   * Entries on disk were shape-validated by the append writer; a record that
   * fails even the minimal read-side check cannot be a resolution and is
   * skipped rather than trusted (rc-2).
   */
  findReuseResolutionForCandidate(candidateId: string): { principleId: string; evidence: ReuseEvidenceEntry } | null {
    const { ledger } = readLedgerState(this.#stateDir);
    for (const principle of Object.values(ledger.tree.principles)) {
      // Non-UUID legacy rows cannot be canonical reuse targets (consistent with
      // resolveCandidatePrincipleIdentity); skip their stored evidence on replay.
      if (!isCanonicalBindingPrincipleId(principle.id)) continue;
      // rc-1/rc-3/rc-9: read-side defense — the writer validates, but the reader
      // must also guard against externally-modified ledger files. A non-array
      // reuseEvidence field (e.g. number, object) would cause for...of to throw
      // TypeError, which is not a structured error. Skip such entries.
      if (!Array.isArray(principle.reuseEvidence)) continue;
      for (const entry of principle.reuseEvidence) {
        if (isRecord(entry) && entry.candidateId === candidateId) {
          return { principleId: principle.id, evidence: entry };
        }
      }
    }
    return null;
  }

  /**
   * PRI-917 PR3B Phase 2 — persist one reuse resolution (LedgerAdapter
   * contract). Thin delegation to the core writer, which owns the lock, the
   * integrity guards, candidateId idempotency, and append-only semantics.
   */
  appendReuseEvidence(
    principleId: string,
    entry: ReuseEvidenceEntry,
  ): { principleId: string; reuseEvidence: ReuseEvidenceEntry[]; appended: boolean } {
    return appendReuseEvidenceToLedger(this.#stateDir, principleId, entry);
  }

  /**
   * Owner Decision Experience v1 Phase A (§9.1): presence check by principle
   * id. A pre-existing artifact binding is only trusted when its target is a
   * real ledger principle ("验证目标确实存在").
   */
  hasPrinciple(principleId: string): boolean {
    const { ledger } = readLedgerState(this.#stateDir);
    return Object.hasOwn(ledger.tree.principles, principleId);
  }

  /**
   * PRI-915: whether the ledger backing store is decidable right now. When
   * `false`, `hasPrinciple`/`listForCandidate` collapse the unreadable file to
   * an empty ledger, so their `false`/`[]` answers mean "cannot read", not
   * "non-member" — callers that would report data drift MUST consult this
   * first. A missing file is `true` (a true empty ledger), not an outage.
   */
  isAvailable(): boolean {
    return readLedgerState(this.#stateDir).availability.status !== 'unreadable';
  }

  /**
   * PRI-1146 / SPEC v0.6 §5 — assemble the trusted canonical principle
   * exposure for a diagnostician router run, BEFORE the model call.
   *
   * Eligibility matches the identity resolver's target rule
   * (`candidate` | `probation` | `active`); ordering is deterministic
   * (principleId ascending) so the exposure set is byte-stable for receipts.
   * A readable ledger with zero eligible principles is a PROVEN empty
   * exposure (`ok`, `principles: []`) — never silently substituted with the
   * current Ledger at read-back time; consumers re-verify via the receipt's
   * content digests.
   */
  readTrustedPrinciples(): ReturnType<RouterTrustedPrincipleSource['readTrustedPrinciples']> {
    const state = readLedgerState(this.#stateDir);
    if (state.availability.status === 'unreadable') {
      return { status: 'unavailable', reason: state.availability.corrupt ? 'ledger_corrupt' : 'ledger_unavailable' };
    }
    const principles = Object.values(state.ledger.tree.principles)
      .filter((p) => isCanonicalBindingPrincipleId(p.id) && ['candidate', 'probation', 'active'].includes(p.status))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((p): RouterTrustedPrinciple => ({
        principleId: p.id,
        status: p.status,
        version: p.version,
        text: p.text,
        contentDigest: computeTrustedPrincipleDigest({ principleId: p.id, status: p.status, version: p.version, text: p.text }),
      }));
    return { status: 'ok', principles };
  }

  /**
   * PRI-1146 / SPEC v0.6 §6.3 step 6 — current eligibility of a canonical
   * principle target: canonical UUID id, exists AND is in an association-eligible
   * lifecycle state (matching readTrustedPrinciples' canonical target rule).
   * Read-only; used by the shadow source-relation resolver.
   *
   * An unreadable ledger is NOT `missing` (which asserts the principle does
   * not exist): it is `ledger_corrupt` / `ledger_unavailable`, mirroring the
   * identity resolver's classification, so the caller can distinguish "target
   * absent" from "cannot prove the target's state" (rc-9-no-silent-fallback).
   */
  getCanonicalPrincipleEligibility(principleId: string): { eligible: true } | { eligible: false; reason: 'missing' | 'ineligible' | 'ledger_unavailable' | 'ledger_corrupt' } {
    const state = readLedgerState(this.#stateDir);
    if (state.availability.status === 'unreadable') {
      return { eligible: false, reason: state.availability.corrupt ? 'ledger_corrupt' : 'ledger_unavailable' };
    }
    if (!isCanonicalBindingPrincipleId(principleId)) {
      return { eligible: false, reason: 'ineligible' };
    }
    const principle = Object.hasOwn(state.ledger.tree.principles, principleId)
      ? state.ledger.tree.principles[principleId]
      : undefined;
    if (!principle) return { eligible: false, reason: 'missing' };
    if (!['candidate', 'probation', 'active'].includes(principle.status)) return { eligible: false, reason: 'ineligible' };
    return { eligible: true };
  }

  /**
   * Bug-O L3 fix: upgrade a ledger principle's status to 'active' after the
   * corresponding approval+activation has been dispatched successfully.
   *
   * Called by ApprovalsConsoleModel.approve() after the activation is written
   * to SQLite. Returns ok:false (not throw) when the principle is missing or
   * the update fails, so the caller can surface a non-fatal warning without
   * rolling back the already-committed activation (rc-9-no-silent-fallback).
   */
  activatePrinciple(principleId: string): { ok: true } | { ok: false; reason: string } {
    try {
      updatePrinciple(this.#stateDir, principleId, {
        status: 'active',
        updatedAt: new Date().toISOString(),
      });
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `ledger_activate_failed: ${message}` };
    }
  }

  /**
   * Complete the ledger side of an activation that was ALREADY committed — a
   * retry of an approved activation. Nothing was decided just now, so the
   * ledger may only be repaired from a state still waiting for that
   * activation (candidate / probation); `active` is an idempotent no-op.
   * `archived` / `deprecated` are a LATER Owner lifecycle decision: kept, and
   * reported as `{ ok: false, reason }` so the caller surfaces a warning
   * (rc-9) instead of a silent success. The write re-checks the status inside
   * the ledger's single-writer lock, so an archive landing between this read
   * and the write is preserved too. Never throws.
   */
  completeActivation(principleId: string): { ok: true; outcome: 'activated' | 'already_active' } | { ok: false; reason: string } {
    try {
      const state = readLedgerState(this.#stateDir);
      if (state.availability.status === 'unreadable') {
        throw new Error(`ledger_${state.availability.corrupt ? 'corrupt' : 'unavailable'}`);
      }
      const current = Object.hasOwn(state.ledger.tree.principles, principleId)
        ? state.ledger.tree.principles[principleId]
        : undefined;
      if (!current) throw new Error(`Cannot update missing principle "${principleId}".`);
      if (current.status === 'active') return { ok: true, outcome: 'already_active' };
      if (current.status !== 'candidate' && current.status !== 'probation') {
        return { ok: false, reason: `ledger_activate_skipped: principle ${principleId} is ${current.status} — the Owner's later decision is preserved` };
      }
      updatePrinciple(this.#stateDir, principleId,
        { status: 'active', updatedAt: new Date().toISOString() },
        { onlyFromStatus: ['candidate', 'probation'] });
      return { ok: true, outcome: 'activated' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `ledger_activate_failed: ${message}` };
    }
  }
}
export type { CandidatePrincipleIdentityResolution } from '../types/rule-candidate-binding.js';
export { validateCandidateIdentityReceipt } from '../principle-tree/rule-candidate-binding.js';
