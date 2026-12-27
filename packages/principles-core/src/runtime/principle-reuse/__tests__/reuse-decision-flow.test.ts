import { corruptSqliteLedger } from '../../__tests__/sqlite-ledger-fixture.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'path';
import { mkdirSync, rmSync } from 'fs';
import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { PrincipleTreeLedgerAdapter } from '../../adapter/principle-tree-ledger-adapter.js';
import { addPrincipleToLedger, loadLedger, readLedgerState, updatePrinciple } from '../../../principle-tree-ledger.js';
import { buildOwnerDecisionIntent } from '../../store/candidate/admission-document.js';
import type { LedgerPrinciple } from '../../../principle-tree-ledger.js';
import { CandidateIntakeService } from '../../candidate-intake-service.js';
import type { CandidateIntakeServiceOptions } from '../../candidate-intake-service.js';import { INTAKE_ERROR_CODES } from '../../candidate-intake.js';
import type { ReuseDecision, ReuseProposal } from '../reuse-proposal.js';
import { PainSignalBridge } from '../../pain-signal-bridge.js';
import { evaluateAndPersistAdmissionFromStore } from '../../pain-signal-admission-persistence.js';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqliteDiagnosticianCommitter } from '../../store/commit/diagnostician-committer.js';
import type { DiagnosticianOutputV2 } from '../../diagnostician-output.js';

/**
 * PRI-917 Slice 2 — the reuse gate inside `CandidateIntakeService.intake()`.
 *
 * The gate sits between "we know what the candidate claims" and "we mint a new
 * canonical identity". These tests drive the REAL service against a REAL
 * state.db and a REAL ledger document; only the decision function is injected.
 */

let workspaceDir: string;
let stateManager: RuntimeStateManager;

const CANDIDATE_TEXT = '任何结论必须由可观察证据背书，无查验则显式降级为推断。';
const CANDIDATE_TRIGGER = '在没有外部证据就做出确定性结论时';
const CANDIDATE_ACTION = '先核验可观察状态再断言';

function makePrinciple(overrides: Partial<LedgerPrinciple> = {}): LedgerPrinciple {
  return {
    id: randomUUID(),
    version: 1,
    // Phase 7.2 B1: addPrincipleToLedger now guards against exact-text
    // duplicates, and the candidate below carries CANDIDATE_TEXT verbatim —
    // so the seeded EXISTING principles must stay lexically near-identical
    // (to keep the shortlist credible) while never byte-equal to the
    // candidate or to each other, or CREATE-path fixtures would silently
    // turn into dedup resolutions.
    text: `${CANDIDATE_TEXT}（既有原则 ${randomUUID().slice(0, 8)}）`,
    triggerPattern: CANDIDATE_TRIGGER,
    action: CANDIDATE_ACTION,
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

async function seedPrincipleCandidate(
  opts: { text?: string; trigger?: string; action?: string; kind?: string; painId?: string } = {},
): Promise<string> {
  const candidateId = randomUUID();
  const artifactId = randomUUID();
  const now = new Date().toISOString();

  // PRI-1146 (V2 Only): intake enforces the full DiagnosticianOutputV2
  // provenance for candidates owned by `diagnostician` / `diag_router` tasks.
  // Seed the production shape: run.outputPayload = bare V2 output,
  // artifact.contentJson = the router envelope, sourceRecommendationJson =
  // the exact V2 recommendation.
  const recommendation = {
    kind: opts.kind ?? 'principle',
    description: opts.text ?? CANDIDATE_TEXT,
    // P1-3: kind:"principle" requires abstractedPrinciple structurally.
    abstractedPrinciple: opts.text ?? CANDIDATE_TEXT,
    triggerPattern: opts.trigger ?? CANDIDATE_TRIGGER,
    action: opts.action ?? CANDIDATE_ACTION,
    recommendationRef: 'principle-1',
  };
  const v2Output = {
    schemaVersion: 'diagnostician-output-v2',
    valid: true,
    diagnosisId: `diag-${candidateId}`,
    summary: 'Seeded reuse candidate',
    rootCause: 'People: seeded diagnosis',
    violatedPrinciples: [],
    evidence: [{ sourceRef: 'input', note: 'Seeded evidence' }],
    recommendations: [recommendation],
    confidence: 0.9,
  };

  // principle_candidates has real FKs on tasks and runs, so seed both.
  const taskId = randomUUID();
  if (opts.painId !== undefined) {
    // Real production write path (Pain Diagnosis Persistence SPEC): the reuse
    // evidence resolves its painId through this table (PR3B Phase 2).
    await stateManager.recordPainDiagnosis({
      painId: opts.painId,
      taskId,
      diagnosisId: `diag-${candidateId}`,
      category: 'People',
      rootCause: 'People: seeded diagnosis for reuse evidence',
      evidence: [],
      confidence: 0.9,
      artifactId,
    });
  }
  await stateManager.taskStore.createTask({
    taskId,
    taskKind: 'diagnostician',
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 3,
    leaseOwner: undefined,
    leaseExpiresAt: undefined,
    lastError: undefined,
    inputRef: '',
    resultRef: '',
    diagnosticJson: undefined,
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

  const db = new Database(join(workspaceDir, '.pd', 'state.db'));
  try {
    // `artifacts` is the table intake reads from and the one
    // principle_candidates has an FK on (not pi_artifacts).
    db.prepare(`
      INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      artifactId,
      runId,
      taskId,
      'diagnostician_output',
      JSON.stringify({ ...v2Output, trustedContextReceipt: { schemaVersion: 'router-context-v2' } }),
      now,
    );
    db.prepare(`
      INSERT INTO principle_candidates
        (candidate_id, artifact_id, task_id, source_run_id, title, description, confidence,
         source_recommendation_json, idempotency_key, status, created_at, recommendation_kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(
      candidateId,
      artifactId,
      taskId,
      runId,
      '测试候选',
      opts.text ?? CANDIDATE_TEXT,
      0.9,
      JSON.stringify(recommendation),
      `${artifactId}::prompt`,
      now,
      opts.kind ?? 'principle',
    );
  } finally {
    db.close();
  }
  return candidateId;
}

function service(opts: {
  decision?: (p: ReuseProposal) => ReuseDecision;
  /** PRI-917 v0.3.3 — auto-path Reuse Review Gate recommendation hook. */
  recommendation?: NonNullable<CandidateIntakeServiceOptions['reuseRecommendation']>;
  stateDir?: string;
  /** Pass `false` to omit reuseStateDir entirely (partial configuration). */
  omitStateDir?: boolean;
} = {}): CandidateIntakeService {
  const adapter = new PrincipleTreeLedgerAdapter({ stateDir: join(workspaceDir, '.state') });
  return new CandidateIntakeService({
    stateManager,
    ledgerAdapter: adapter,
    ...(opts.decision ? { reuseDecision: opts.decision } : {}),
    ...(opts.recommendation ? { reuseRecommendation: opts.recommendation } : {}),
    ...(opts.omitStateDir ? {} : { reuseStateDir: opts.stateDir ?? join(workspaceDir, '.state') }),
  });
}


/**
 * A SPEC §11-shaped reuse decision (PR3B Phase 2): the verdict now carries the
 * accountability fields that are materialised verbatim into reuseEvidence.
 */
function reuseOf(
  principleId: string,
  overrides: Partial<Extract<ReuseDecision, { decision: 'reuse' }>> = {},
): ReuseDecision {
  return {
    decision: 'reuse',
    selectedPrincipleId: principleId,
    actor: { kind: 'owner', id: 'owner-1' },
    reason: 'existing principle already covers this behavioral demand',
    decidedAt: '2026-09-29T00:00:00.000Z',
    ...overrides,
  };
}

/** Answers `reuse` on the top proposal entry; throws if the proposal is empty. */
function reuseFirstProposal(p: ReuseProposal): ReuseDecision {
  const [first] = p.candidates;
  if (!first) throw new Error('expected at least one reuse candidate in the proposal');
  return reuseOf(first.principleId);
}

beforeEach(async () => {
  workspaceDir = join(process.env.TEMP ?? '.', `pd-reuse-pr2-${randomUUID()}`);
  mkdirSync(join(workspaceDir, '.pd'), { recursive: true });
  stateManager = new RuntimeStateManager({ workspaceDir });
  await stateManager.initialize();
});

afterEach(() => {
  try { stateManager.close(); } catch { /* best effort */ }
  try { rmSync(workspaceDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

function ledgerEntryCount(): number {
  return Object.keys(loadLedger(join(workspaceDir, '.state')).tree.principles).length;
}
function ledgerBytes(): string {
  return JSON.stringify(readLedgerState(join(workspaceDir, '.state')));
}
function ledgerExists(): boolean { return ledgerEntryCount() !== 0; }

// ---------------------------------------------------------------------------
// T1 — no credible existing principle: intake proceeds to create
// ---------------------------------------------------------------------------

describe('T1 — no matching principle still creates', () => {
  it('writes exactly one new Principle when the ledger holds nothing credible', async () => {
    addPrincipleToLedger(join(workspaceDir, '.state'), makePrinciple({
      text: '视频导出后比对音轨波形峰值与时间轴偏移量。',
      triggerPattern: '渲染收尾阶段',
      action: '导出后统计偏移',
    }));
    const candidateId = await seedPrincipleCandidate();

    const result = await service({ decision: () => ({ decision: 'create' }) }).intake(candidateId);

    expect(result.outcome).toBe('ledger_entry');
    if (result.outcome !== 'ledger_entry') throw new Error('expected a ledger write');
    expect(result.written).toBe(true);
    expect(result.reuseCheck).toBe('no_candidates');
  });

  it('an empty ledger creates without ever asking for a decision', async () => {
    const candidateId = await seedPrincipleCandidate();
    let asked = false;
    const result = await service({
      decision: () => { asked = true; return { decision: 'create' }; },
    }).intake(candidateId);
    expect(asked).toBe(false);
    if (result.outcome !== 'ledger_entry') throw new Error('expected a ledger write');
    expect(result.reuseCheck).toBe('no_candidates');
  });
});

// ---------------------------------------------------------------------------
// T2 — a credible proposal is surfaced to the decision function
// ---------------------------------------------------------------------------

describe('T2 — the proposal is visible to the Owner', () => {
  it('presents a bounded, explainable proposal of existing principles', async () => {
    addPrincipleToLedger(join(workspaceDir, '.state'), makePrinciple());
    addPrincipleToLedger(join(workspaceDir, '.state'), makePrinciple());
    const candidateId = await seedPrincipleCandidate();

    const seen: ReuseProposal[] = [];
    await service({
      decision: (p) => { seen.push(p); return { decision: 'create' }; },
    }).intake(candidateId);

    expect(seen).toHaveLength(1);
    const [proposal] = seen;
    if (!proposal) throw new Error('expected the decision function to receive a proposal');
    expect(proposal.candidateId).toBe(candidateId);
    expect(proposal.status).toBe('pending');
    expect(proposal.candidates.length).toBeGreaterThan(0);
    expect(proposal.candidates.length).toBeLessThanOrEqual(3);
    for (const entry of proposal.candidates) {
      expect(entry.principleId).toMatch(/^[0-9a-f-]{36}$/);
      expect(entry.score).toBeGreaterThan(0);
      expect(entry.reasons.length).toBeGreaterThan(0);
    }
  });

  it('does not build a proposal at all when no decision function is injected (today\'s production shape)', async () => {
    addPrincipleToLedger(join(workspaceDir, '.state'), makePrinciple());
    const candidateId = await seedPrincipleCandidate();

    const result = await new CandidateIntakeService({
      stateManager,
      ledgerAdapter: new PrincipleTreeLedgerAdapter({ stateDir: join(workspaceDir, '.state') }),
    }).intake(candidateId);

    expect(result.outcome).toBe('ledger_entry');
    if (result.outcome !== 'ledger_entry') throw new Error('expected a ledger write');
    // Observable, so "no gate" can never be mistaken for "no duplicate found".
    expect(result.reuseCheck).toBe('not_configured');
  });
});

// ---------------------------------------------------------------------------
// T3 — Owner chooses create: behaviour identical to the old flow
// ---------------------------------------------------------------------------

describe('T3 — create decision matches the previous behaviour', () => {
  it('writes a new Principle and reports the decision explicitly', async () => {
    addPrincipleToLedger(join(workspaceDir, '.state'), makePrinciple());
    const candidateId = await seedPrincipleCandidate();

    const result = await service({ decision: () => ({ decision: 'create' }) }).intake(candidateId);

    expect(result.outcome).toBe('ledger_entry');
    if (result.outcome !== 'ledger_entry') throw new Error('expected a ledger write');
    expect(result.written).toBe(true);
    expect(result.reuseCheck).toBe('create_decided');
    // Same entry shape as before the gate existed.
    expect(result.entry.sourceRef).toBe(`candidate://${candidateId}`);
    expect(result.entry.status).toBe('probation');
  });
});

// ---------------------------------------------------------------------------
// T4 — Owner chooses reuse: no new Principle is created
// ---------------------------------------------------------------------------

describe('T4 — reuse decision creates nothing', () => {
  it('returns an explicit reuse refusal and writes no ledger entry', async () => {
    const existing = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const before = ledgerEntryCount();
    const candidateId = await seedPrincipleCandidate({ painId: 'pain-t4' });

    const result = await service({
      decision: (p) => {
        const [first] = p.candidates;
        if (!first) throw new Error('expected at least one reuse candidate');
        return reuseOf(first.principleId);
      },
    }).intake(candidateId);

    expect(result.outcome).toBe('refused');
    if (result.outcome !== 'refused') throw new Error('expected a reuse refusal');
    expect(result.reason).toBe('reuse_selected');
    expect(result.selectedPrincipleId).toBe(existing.id);
    expect(result.reuseProposal?.status).toBe('pending');
    expect(result.message).toContain(existing.id);
    // PR3B Phase 2: the verdict is durably materialised as evidence.
    expect(result.reuseEvidence).toMatchObject({ candidateId, decision: 'reuse' });

    // The ledger is untouched — no new UUID, no new entry.
    expect(ledgerEntryCount()).toBe(before);
  });

  it('fails closed when the decision selects a principle outside the proposal (never degrades to create)', async () => {
    addPrincipleToLedger(join(workspaceDir, '.state'), makePrinciple());
    const candidateId = await seedPrincipleCandidate();
    const before = ledgerEntryCount();

    await expect(
      service({ decision: () => reuseOf(randomUUID()) }).intake(candidateId),
    ).rejects.toMatchObject({
      code: INTAKE_ERROR_CODES.REUSE_CHECK_FAILED,
      context: { reason: 'selected_principle_not_in_proposal' },
    });

    expect(ledgerEntryCount()).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// T5 — a failed reuse check must not silently create
// ---------------------------------------------------------------------------

describe('T5 — retrieval failure never manufactures a duplicate', () => {
  it('throws reuse_check_failed instead of writing when the ledger cannot be read', async () => {
    const candidateId = await seedPrincipleCandidate();
    // A CORRUPT ledger is the real unavailability case: the corpus exists but
    // cannot be read, so "no candidates" would be a lie.
    mkdirSync(join(workspaceDir, '.state'), { recursive: true });
    corruptSqliteLedger(join(workspaceDir, '.state'));

    await expect(
      service({ decision: () => ({ decision: 'create' }) }).intake(candidateId),
    ).rejects.toMatchObject({ code: INTAKE_ERROR_CODES.REUSE_CHECK_FAILED });
  });

  it('writes nothing after a failed check — the ledger is unchanged', async () => {
    const candidateId = await seedPrincipleCandidate();
    mkdirSync(join(workspaceDir, '.state'), { recursive: true });
    corruptSqliteLedger(join(workspaceDir, '.state'));
    const beforeCorrupt = ledgerBytes();
    await expect(
      service({ decision: () => ({ decision: 'create' }) }).intake(candidateId),
    ).rejects.toMatchObject({ code: INTAKE_ERROR_CODES.REUSE_CHECK_FAILED });
    // Untouched: the failed check neither repaired nor extended the ledger.
    expect(ledgerBytes()).toBe(beforeCorrupt);
  });

  it('treats a MISSING ledger as an empty corpus, not a failure (nothing to reuse → create)', async () => {
    const candidateId = await seedPrincipleCandidate();
    expect(ledgerExists()).toBe(false);
    const result = await service({ decision: () => ({ decision: 'create' }) }).intake(candidateId);
    expect(result.outcome).toBe('ledger_entry');
    if (result.outcome !== 'ledger_entry') throw new Error('expected a ledger write');
    expect(result.reuseCheck).toBe('no_candidates');
  });
});

// ---------------------------------------------------------------------------
// PRI-917 hardening: the decision boundary and the configuration boundary
// must both fail closed. Every case below previously either wrote a duplicate
// or reported a disabled gate while running one.
// ---------------------------------------------------------------------------

describe('H1 — a malformed decision never becomes a create', () => {
  const malformed: [string, unknown][] = [
    ['null', null],
    ['undefined', undefined],
    ['empty object', {}],
    ['bare string', 'create'],
    ['wrong-cased value', { decision: 'REUSE' }],
    ['unknown decision', { decision: 'maybe' }],
    ['reuse without id', { decision: 'reuse' }],
    ['reuse with non-string id', { decision: 'reuse', selectedPrincipleId: 42 }],
    ['reuse without actor', { decision: 'reuse', selectedPrincipleId: 'some-id' }],
    ['reuse with invalid actor kind', { decision: 'reuse', selectedPrincipleId: 'some-id', actor: { kind: 'robot', id: 'x' } }],
    ['reuse without reason', { decision: 'reuse', selectedPrincipleId: 'some-id', actor: { kind: 'owner', id: 'o' } }],
    ['reuse with unparsable decidedAt', { decision: 'reuse', selectedPrincipleId: 'some-id', actor: { kind: 'owner', id: 'o' }, reason: 'r', decidedAt: 'not-a-date' }],
    ['array', []],
  ];

  it.each(malformed)('rejects %s with reuse_check_failed and writes nothing', async (_label, value) => {
    const existing = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const candidateId = await seedPrincipleCandidate();
    const before = ledgerEntryCount();

    await expect(
      service({ decision: () => value as ReuseDecision }).intake(candidateId),
    ).rejects.toMatchObject({ code: INTAKE_ERROR_CODES.REUSE_CHECK_FAILED });

    // The whole point: no new Principle, and the existing one untouched.
    expect(ledgerEntryCount()).toBe(before);
  });

  it('wraps a throwing decision function as reuse_check_failed', async () => {
    addPrincipleToLedger(join(workspaceDir, '.state'), makePrinciple());
    const candidateId = await seedPrincipleCandidate();
    const before = ledgerEntryCount();

    await expect(
      service({
        decision: () => { throw new Error('AI Owner timeout'); },
      }).intake(candidateId),
    ).rejects.toMatchObject({ code: INTAKE_ERROR_CODES.REUSE_CHECK_FAILED });

    expect(ledgerEntryCount()).toBe(before);
  });
});

describe('H2 — a half-configured gate is a configuration error, not a disabled one', () => {
  it('refuses when a decision function is supplied without a state dir', async () => {
    const existing = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const candidateId = await seedPrincipleCandidate();
    const before = ledgerEntryCount();

    await expect(
      service({ decision: () => ({ decision: 'create' }), omitStateDir: true }).intake(candidateId),
    ).rejects.toMatchObject({ code: INTAKE_ERROR_CODES.REUSE_CHECK_FAILED, context: { reason: 'reuse_gate_misconfigured' } });

    expect(ledgerEntryCount()).toBe(before);
  });

  it('still reports not_configured when the gate is genuinely absent', async () => {
    addPrincipleToLedger(join(workspaceDir, '.state'), makePrinciple());
    const candidateId = await seedPrincipleCandidate();

    const bare = new CandidateIntakeService({
      stateManager,
      ledgerAdapter: new PrincipleTreeLedgerAdapter({ stateDir: join(workspaceDir, '.state') }),
    });
    const result = await bare.intake(candidateId);
    expect(result.outcome).toBe('ledger_entry');
    if (result.outcome !== 'ledger_entry') throw new Error('expected the unchanged path');
    expect(result.reuseCheck).toBe('not_configured');
  });
});

describe('H3 — the reuse refusal tells the operator the truth', () => {
  it('never claims the candidate does not target the Principle Ledger', async () => {
    const existing = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const candidateId = await seedPrincipleCandidate({ painId: 'pain-h3' });

    const result = await service({
      decision: (p) => {
        const [first] = p.candidates;
        if (!first) throw new Error('expected a proposal');
        return reuseOf(first.principleId);
      },
    }).intake(candidateId);

    expect(result.outcome).toBe('refused');
    if (result.outcome !== 'refused') throw new Error('expected a reuse refusal');
    expect(result.reason).toBe('reuse_selected');
    expect(result.rawRecommendationKind).toBe('principle');
    // The decision is valid, so nothing is thrown and nothing is written.
    const lower = result.message.toLowerCase();
    expect(lower).not.toContain('does not target');
    expect(lower).not.toContain('non principle kind');
    expect(lower).toContain('no new principle was created');
    expect(result.message).toContain(existing.id);
  });

  it('reads the kind from the persisted candidate, not from caller configuration', async () => {
    // The service exposes NO reuseRecommendationKind option any more: a caller
    // cannot inject a second, drifting notion of the candidate's kind.
    const opts: CandidateIntakeServiceOptions = {
      stateManager,
      ledgerAdapter: new PrincipleTreeLedgerAdapter({ stateDir: join(workspaceDir, '.state') }),
      reuseDecision: () => ({ decision: 'create' }),
      reuseStateDir: join(workspaceDir, '.state'),
    };
    expect(Object.keys(opts)).not.toContain('reuseRecommendationKind');

    // ...and the gate still runs for a genuine principle candidate.
    const existing = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const candidateId = await seedPrincipleCandidate();
    const result = await new CandidateIntakeService(opts).intake(candidateId);
    expect(result.outcome).toBe('ledger_entry');
    if (result.outcome !== 'ledger_entry') throw new Error('expected a ledger write');
    expect(result.reuseCheck).toBe('create_decided');
  });
});

// ---------------------------------------------------------------------------
// PRI-917 PR3B Phase 2 — the reuse verdict is durable evidence
// ---------------------------------------------------------------------------

describe('PR3B Phase 2 — reuse_selected writes durable evidence', () => {
  it('Pain → candidate → REUSE: the evidence entry lands on the selected Principle', async () => {
    const existing = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const before = ledgerEntryCount();
    const candidateId = await seedPrincipleCandidate({ painId: 'pain-phase2-1' });

    const result = await service({ decision: reuseFirstProposal }).intake(candidateId);

    expect(result.outcome).toBe('refused');
    if (result.outcome !== 'refused' || result.reason !== 'reuse_selected') throw new Error('expected a reuse refusal');
    expect(result.reuseEvidence).toEqual({
      painId: 'pain-phase2-1',
      candidateId,
      decision: 'reuse',
      actor: { kind: 'owner', id: 'owner-1' },
      reason: 'existing principle already covers this behavioral demand',
      decidedAt: '2026-09-29T00:00:00.000Z',
    });

    // Persisted on the Principle, exactly as returned.
    const stored = loadLedger(join(workspaceDir, '.state')).tree.principles[existing.id];
    expect(stored?.reuseEvidence).toHaveLength(1);
    expect(stored?.reuseEvidence?.[0]).toEqual(result.reuseEvidence);
    // No new Principle, and the corpus itself unchanged in size.
    expect(ledgerEntryCount()).toBe(before);
  });

  it('replaying the same candidate returns the recorded resolution without re-asking the decision', async () => {
    const existing = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const candidateId = await seedPrincipleCandidate({ painId: 'pain-phase2-2' });

    let decisions = 0;
    const decisionService = service({
      decision: (p) => {
        decisions += 1;
        return reuseFirstProposal(p);
      },
    });

    const first = await decisionService.intake(candidateId);
    expect(decisions).toBe(1);
    if (first.outcome !== 'refused' || first.reason !== 'reuse_selected') throw new Error('expected a reuse refusal');

    const replay = await decisionService.intake(candidateId);
    // The decision function was NOT consulted again (INV-R07).
    expect(decisions).toBe(1);
    expect(replay.outcome).toBe('refused');
    if (replay.outcome !== 'refused' || replay.reason !== 'reuse_selected') throw new Error('expected a reuse refusal');
    expect(replay.selectedPrincipleId).toBe(existing.id);
    expect(replay.reuseEvidence).toEqual(first.reuseEvidence);
    expect(replay.message).toContain('INV-R07 replay');

    // Still exactly one evidence entry — the replay appended nothing.
    const stored = loadLedger(join(workspaceDir, '.state')).tree.principles[existing.id];
    expect(stored?.reuseEvidence).toHaveLength(1);
  });

  it('a replay is honoured even when the gate is not configured (no duplicate create)', async () => {
    const existing = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const candidateId = await seedPrincipleCandidate({ painId: 'pain-phase2-3' });

    const first = await service({ decision: reuseFirstProposal }).intake(candidateId);
    if (first.outcome !== 'refused') throw new Error('expected the first intake to resolve by reuse');

    // Gate absent entirely — the resolution is durable state, so the replay
    // must still return it instead of silently creating a Principle.
    const bare = new CandidateIntakeService({
      stateManager,
      ledgerAdapter: new PrincipleTreeLedgerAdapter({ stateDir: join(workspaceDir, '.state') }),
    });
    const replay = await bare.intake(candidateId);

    expect(replay.outcome).toBe('refused');
    if (replay.outcome !== 'refused' || replay.reason !== 'reuse_selected') throw new Error('expected a reuse replay');
    expect(replay.selectedPrincipleId).toBe(existing.id);
    expect(ledgerEntryCount()).toBe(1);
  });

  it('a different candidate reusing the same Principle appends a second evidence entry', async () => {
    const existing = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const candidate1 = await seedPrincipleCandidate({ painId: 'pain-phase2-4' });
    const candidate2 = await seedPrincipleCandidate({ painId: 'pain-phase2-5' });

    await service({ decision: reuseFirstProposal }).intake(candidate1);
    await service({ decision: reuseFirstProposal }).intake(candidate2);

    const stored = loadLedger(join(workspaceDir, '.state')).tree.principles[existing.id];
    expect(stored?.reuseEvidence).toHaveLength(2);
    expect(stored?.reuseEvidence?.map((e) => e.candidateId)).toEqual([candidate1, candidate2]);
    expect(stored?.reuseEvidence?.map((e) => e.painId)).toEqual(['pain-phase2-4', 'pain-phase2-5']);
  });

  it('reuse evidence never touches derivedFromPainIds (SPEC v0.2.1 §12)', async () => {
    const existing = makePrinciple({ derivedFromPainIds: ['untouched-provenance-candidate'] });
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const candidateId = await seedPrincipleCandidate({ painId: 'pain-phase2-6' });

    await service({ decision: reuseFirstProposal }).intake(candidateId);

    const stored = loadLedger(join(workspaceDir, '.state')).tree.principles[existing.id];
    expect(stored?.derivedFromPainIds).toEqual(['untouched-provenance-candidate']);
    // And no ledger principle claimed this candidate through the create-path
    // idempotency field either.
    const ledger = loadLedger(join(workspaceDir, '.state'));
    for (const principle of Object.values(ledger.tree.principles)) {
      expect(principle.derivedFromPainIds).not.toContain(candidateId);
    }
  });

  it('fails closed when the candidate has no persisted pain diagnosis (no fabricated painId)', async () => {
    const existing = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const before = ledgerEntryCount();
    const candidateId = await seedPrincipleCandidate(); // NO painId seeded

    await expect(
      service({ decision: reuseFirstProposal }).intake(candidateId),
    ).rejects.toMatchObject({
      code: INTAKE_ERROR_CODES.REUSE_CHECK_FAILED,
      context: { reason: 'reuse_pain_unresolvable' },
    });

    // Nothing recorded, nothing created.
    const stored = loadLedger(join(workspaceDir, '.state')).tree.principles[existing.id];
    expect(stored?.reuseEvidence).toBeUndefined();
    expect(ledgerEntryCount()).toBe(before);
  });

  it('an append failure at write time surfaces as reuse_check_failed and never repairs a corrupt file', async () => {
    const existing = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), existing);
    const candidateId = await seedPrincipleCandidate({ painId: 'pain-phase2-7' });

    // Sabotage the ledger at append time only (proposal and retrieval already
    // succeeded against the readable file): the append must fail loud, the
    // candidate must stay pending, and the corrupt file must NOT be replaced
    // by a near-empty ledger write.
    let corruptedSnapshot = '';
    const realAdapter = new PrincipleTreeLedgerAdapter({ stateDir: join(workspaceDir, '.state') });
    const sabotagingService = new CandidateIntakeService({
      stateManager,
      ledgerAdapter: {
        writeProbationEntry: (entry) => realAdapter.writeProbationEntry(entry),
        existsForCandidate: (id) => realAdapter.existsForCandidate(id),
        findReuseResolutionForCandidate: (id) => realAdapter.findReuseResolutionForCandidate(id),
        appendReuseEvidence: (principleId, entry) => {
          corruptSqliteLedger(join(workspaceDir, '.state'));
          corruptedSnapshot = ledgerBytes();
          return realAdapter.appendReuseEvidence(principleId, entry);
        },
      },
      reuseDecision: reuseFirstProposal,
      reuseStateDir: join(workspaceDir, '.state'),
    });

    await expect(sabotagingService.intake(candidateId)).rejects.toMatchObject({
      code: INTAKE_ERROR_CODES.REUSE_CHECK_FAILED,
    });
    expect(ledgerBytes()).toBe(corruptedSnapshot);
  });
});

// ---------------------------------------------------------------------------
// PRI-917 v0.3.3 (OD-PRI917-05) — auto-path Reuse Review Gate (SPEC T8-T13).
// The gate runs the recommendation hook on the auto path (no Owner decision
// function): `reuse` parks, everything else creates.
// ---------------------------------------------------------------------------

function recommendationOf(
  principleId: string,
  overrides: { confidence?: number; rationale?: string } = {},
): { status: 'recommended'; recommendation: 'reuse'; selectedPrincipleId: string; rationale: string; confidence: number } {
  return {
    status: 'recommended',
    recommendation: 'reuse',
    selectedPrincipleId: principleId,
    rationale: overrides.rationale ?? 'candidate expresses the same experience as this principle',
    confidence: overrides.confidence ?? 0.93,
  };
}

async function candidateStatus(candidateId: string): Promise<string | undefined> {
  return (await stateManager.getCandidate(candidateId))?.status;
}

describe('v0.3.3 T8 — recommendation=reuse parks the candidate for the Owner', () => {
  it('refuses reuse_pending_owner: no ledger write, no evidence, candidate stays pending', async () => {
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const candidateId = await seedPrincipleCandidate();
    const before = ledgerEntryCount();

    const result = await service({
      recommendation: async () => recommendationOf(principle.id),
    }).intake(candidateId);

    expect(result.outcome).toBe('refused');
    if (result.outcome !== 'refused' || result.reason !== 'reuse_pending_owner') {
      throw new Error('expected a reuse_pending_owner refusal');
    }
    expect(result.reuseRecommendation).toEqual(recommendationOf(principle.id));
    expect(result.reuseProposal?.candidates.map((c) => c.principleId) ?? []).toContain(principle.id);
    // No new Principle...
    expect(ledgerEntryCount()).toBe(before);
    // ...and NO evidence on the targeted one (the park writes nothing — T7).
    const stored = loadLedger(join(workspaceDir, '.state')).tree.principles[principle.id];
    expect(stored?.reuseEvidence ?? []).toHaveLength(0);
    // The candidate stays PENDING for the Owner — no consumed marking here
    // (marking is a caller duty, and callers skip it for parked candidates).
    expect(await candidateStatus(candidateId)).toBe('pending');
  });

  it('never consults the hook when the lexical shortlist is empty (Rule 5)', async () => {
    addPrincipleToLedger(join(workspaceDir, '.state'), makePrinciple({
      text: '视频导出后比对音轨波形峰值与时间轴偏移量。',
      triggerPattern: '渲染收尾阶段',
      action: '导出后统计偏移',
    }));
    const candidateId = await seedPrincipleCandidate();
    let hookCalls = 0;

    const result = await service({
      recommendation: async () => {
        hookCalls += 1;
        throw new Error('hook must not run without a credible proposal');
      },
    }).intake(candidateId);

    // No credible candidate → create WITHOUT calling the LLM (cost control).
    expect(result.outcome).toBe('ledger_entry');
    expect(hookCalls).toBe(0);
  });
});

describe('v0.3.3 T9 — recommendation create/uncertain keeps creating (Rules 2/3)', () => {
  it.each(['create', 'uncertain'] as const)('recommendation=%s → normal CREATE', async (recommendation) => {
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const candidateId = await seedPrincipleCandidate();

    const result = await service({
      recommendation: async (claim, proposal) => {
        // The hook receives the same claim/proposal the review surface shows.
        expect(claim.text).toContain('可观察证据');
        expect(proposal.candidates.length).toBeGreaterThan(0);
        return {
          status: 'recommended',
          recommendation,
          rationale: 'not the same experience',
          confidence: 0.7,
        };
      },
    }).intake(candidateId);

    expect(result.outcome).toBe('ledger_entry');
    if (result.outcome !== 'ledger_entry') throw new Error('expected a ledger write');
    expect(result.reuseCheck).toBe('recommended_create');
  });
});

describe('v0.3.3 T10 — evaluation failure degrades to CREATE (Rule 4)', () => {
  it('unavailable recommendation → CREATE', async () => {
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const candidateId = await seedPrincipleCandidate();

    const result = await service({
      recommendation: async () => ({ status: 'unavailable', reason: 'reuse_evaluation_timeout' }),
    }).intake(candidateId);

    expect(result.outcome).toBe('ledger_entry');
    if (result.outcome !== 'ledger_entry') throw new Error('expected a ledger write');
    expect(result.reuseCheck).toBe('recommended_create');
  });

  it('throwing hook → CREATE (never blocks learning)', async () => {
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const candidateId = await seedPrincipleCandidate();

    const result = await service({
      recommendation: async () => {
        throw new Error('adapter crashed');
      },
    }).intake(candidateId);

    expect(result.outcome).toBe('ledger_entry');
  });

  it('hallucinated selectedPrincipleId (outside the proposal) → CREATE', async () => {
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const candidateId = await seedPrincipleCandidate();

    const result = await service({
      recommendation: async () => recommendationOf(randomUUID()),
    }).intake(candidateId);

    expect(result.outcome).toBe('ledger_entry');
    if (result.outcome !== 'ledger_entry') throw new Error('expected a ledger write');
    expect(result.reuseCheck).toBe('recommended_create');
    // PRI-939 review fix (CodeRabbit): SPEC v0.3.3 treats a hallucinated id as
    // unavailable — the observability projection must say so, not `recommended`.
    expect(result.reuseRecommendation).toMatchObject({ status: 'unavailable' });
    expect((result.reuseRecommendation as { reason: string }).reason).toContain('not in the proposal');
  });
});

describe('v0.3.3 T11 — disabled capability restores the exact pre-v0.3.3 behavior', () => {
  it.each(['reuse', 'create'] as const)('projects real router dispositions without re-evaluating, including Owner %s', async (decision) => {
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir: join(workspaceDir, '.state') });
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const topId = randomUUID();
    const routerId = randomUUID();
    const runId = randomUUID();
    await stateManager.createTask({ taskId: topId, taskKind: 'diagnostician', status: 'succeeded', inputRef: 'pain-replay', attemptCount: 1, maxAttempts: 3, diagnosticJson: JSON.stringify({ provenance: 'owner_reported_no_host_trace', evidence: [{ sourceRef: 'input', note: 'Owner evidence' }] }) });
    await stateManager.createTask({ taskId: routerId, taskKind: 'diag_router', status: 'succeeded', inputRef: topId, attemptCount: 1, maxAttempts: 3 });
    const output: DiagnosticianOutputV2 = { schemaVersion: 'diagnostician-output-v2', valid: true, diagnosisId: topId, summary: 'Replay diagnosis', rootCause: 'People: evidence was ignored', violatedPrinciples: [], evidence: [{ sourceRef: 'input', note: 'Owner evidence' }], confidence: 0.9, recommendations: [{ kind: 'principle', description: CANDIDATE_TEXT, abstractedPrinciple: CANDIDATE_TEXT, triggerPattern: CANDIDATE_TRIGGER, action: CANDIDATE_ACTION, recommendationRef: 'principle-1' }] };
    await stateManager.runStore.createRun({ runId, taskId: routerId, runtimeKind: 'openclaw', attemptNumber: 1, executionStatus: 'succeeded', startedAt: new Date().toISOString(), outputPayload: JSON.stringify(output) });
    const connection = new SqliteConnection(workspaceDir);
    try {
      await new SqliteDiagnosticianCommitter(connection).commit({ runId, taskId: routerId, output, idempotencyKey: runId });
      const candidates = await stateManager.getCandidatesByTaskId(topId);
      expect(candidates).toHaveLength(1);
      const [candidate] = candidates;
      if (!candidate) throw new Error('expected the committed router candidate');
      const { candidateId } = candidate;
      const before = ledgerBytes();
      let evaluations = 0;
      const intake = service({ recommendation: async () => { evaluations += 1; return recommendationOf(principle.id); } });
      const runner = { run: async (): Promise<never> => { throw new Error('replay must not diagnose again'); } };
      const bridge = new PainSignalBridge({ stateManager, runner, intakeService: intake, ledgerAdapter: adapter, autoIntakeEnabled: true });
      const fresh = await bridge.onDiagnosisComplete({ taskId: topId, painId: 'pain-replay', diagnosticianOutput: output, provenance: 'owner_reported_no_host_trace', inputEvidenceCount: 1 });
      expect(fresh.candidateOutcomes?.[0]?.reason).toBe('reuse_review_required');
      const replay = await bridge.executePendingDiagnosis({ taskId: topId });
      expect(replay.status).toBe('degraded');
      expect(replay.candidateOutcomes?.[0]?.reason).toBe('reuse_review_required');
      expect(evaluations).toBe(1);
      expect(ledgerBytes()).toBe(before);
      expect(await candidateStatus(candidateId)).toBe('pending');
      const disabled = new PainSignalBridge({ stateManager, runner, intakeService: service({}), ledgerAdapter: adapter, autoIntakeEnabled: true });
      expect((await disabled.executePendingDiagnosis({ taskId: topId })).status).toBe('degraded');
      await stateManager.updateCandidateStatus(candidateId, { status: 'expired' });
      const expired = await bridge.executePendingDiagnosis({ taskId: topId });
      expect(expired.status).toBe('failed');
      expect(expired.candidateOutcomes).toBeUndefined();
      await stateManager.updateCandidateStatus(candidateId, { status: 'pending' });
      for (const rejected of [{ ...output, confidence: 0.3 }, { ...output, evidence: [] }]) {
        await stateManager.runStore.updateRun(runId, { outputPayload: JSON.stringify(rejected), executionStatus: 'succeeded', reason: 'output_captured', endedAt: new Date().toISOString() });
        const result = await bridge.executePendingDiagnosis({ taskId: topId });
        expect(result.status).toBe('failed');
        expect(result.candidateOutcomes).toBeUndefined();
      }
      expect(evaluations).toBe(1);
      expect(ledgerBytes()).toBe(before);

      await stateManager.runStore.updateRun(runId, { outputPayload: JSON.stringify(output), executionStatus: 'succeeded', reason: 'output_captured', endedAt: new Date().toISOString() });
      await stateManager.recordPainDiagnosis({ painId: 'pain-replay', taskId: topId, diagnosisId: topId, category: 'People', rootCause: output.rootCause, evidence: [], confidence: output.confidence, artifactId: candidate.artifactId });
      const intent = buildOwnerDecisionIntent({ candidateId, decision, ...(decision === 'reuse' ? { selectedPrincipleId: principle.id } : {}), ownerId: 'owner-test', identitySource: 'env', reason: 'same observed mechanism' });
      expect((await stateManager.recordOwnerDecision(candidateId, intent)).status).toBe('appended');
      const pending = await disabled.executePendingDiagnosis({ taskId: topId });
      expect(pending.candidateOutcomes?.[0]?.reason).toBe('owner_decision_pending');
      const applied = await service({}).intake(candidateId, { ownerDecision: { decisionId: intent.decisionId } });
      if (decision === 'create') {
        if (applied.outcome !== 'ledger_entry') throw new Error('expected a newly-bound principle');
        expect((await stateManager.completeOwnerDecision(candidateId, intent.decisionId, { resultingPrincipleId: applied.entry.id, queueCreateTail: true })).status).toBe('completed');
        const tail = await bridge.executePendingDiagnosis({ taskId: topId });
        expect(tail.status).toBe('degraded');
        expect(tail.candidateOutcomes?.[0]?.reason).toBe('owner_create_tail_pending');
        expect(evaluations).toBe(1);
        expect(await candidateStatus(candidateId)).toBe('pending');
        await stateManager.updateAdmissionProcessing(candidateId, {
          state: 'exhausted', attempts: 3, ownerCreateTailDecisionId: intent.decisionId,
          lastFailure: { at: new Date().toISOString(), reason: 'test bounded failure', nextAction: 'Resume the same authorized Owner creation after repairing the failed step.' },
        });
        const exhausted = await bridge.executePendingDiagnosis({ taskId: topId });
        expect(exhausted.status).toBe('degraded');
        expect(exhausted.candidateOutcomes?.[0]?.nextAction).toBe('Resume the same authorized Owner creation after repairing the failed step.');
        expect(evaluations).toBe(1);
        return;
      }
      expect(applied).toMatchObject({ outcome: 'refused', reason: 'reuse_selected' });
      expect((await stateManager.completeOwnerDecision(candidateId, intent.decisionId, { resultingPrincipleId: principle.id })).status).toBe('completed');
      await stateManager.updateCandidateStatus(candidateId, { status: 'consumed' });
      const beforeRead = ledgerBytes();
      const resolved = await bridge.executePendingDiagnosis({ taskId: topId });
      expect(resolved.status).toBe('succeeded');
      expect(resolved.ledgerEntryIds).toEqual([]); // not a second principle
      expect(evaluations).toBe(1);
      expect(ledgerBytes()).toBe(beforeRead);
    } finally {
      connection.close();
    }
  });

  it.each(['pending-evidence', 'owner-statement', 'owner-tail', 'persisted-refusal'] as const)('reads real durable %s without rerunning or writing', async mode => {
    const stateDir = join(workspaceDir, '.state');
    const adapter = new PrincipleTreeLedgerAdapter({stateDir});
    const p = makePrinciple(mode === 'pending-evidence' ? {text:CANDIDATE_TEXT} : {});
    addPrincipleToLedger(stateDir,p);
    const topId=randomUUID(), routerId=randomUUID(), runId=randomUUID();
    const ownerStatement = mode === 'owner-statement' || mode === 'owner-tail';
    const ownerCorrection = {text:'I observed the missing verification personally.',classification:'owner_statement',channel:'cli_owner_statement'};
    const ingress = { provenance: ownerStatement ? 'automatic_hook' : 'host_context_bound',
      evidence: ownerStatement ? [] : [{sourceRef:'artifact://observed-report.txt',note:'observed input support'},{sourceRef:topId,note:'lineage'}],
      ...(ownerStatement ? {correctionEvidence:ownerCorrection} : {}) };
    await stateManager.createTask({taskId:topId,taskKind:'diagnostician',status:'succeeded',inputRef:'pain-review',attemptCount:1,maxAttempts:3,diagnosticJson:JSON.stringify(ingress)});
    await stateManager.createTask({taskId:routerId,taskKind:'diag_router',status:'succeeded',inputRef:topId,attemptCount:1,maxAttempts:3});
    const output: DiagnosticianOutputV2 = {
      schemaVersion:'diagnostician-output-v2',valid:true,diagnosisId:topId,summary:'Replay diagnosis',rootCause:'People: evidence ignored',
      violatedPrinciples:[],evidence:[{sourceRef:ownerStatement?'owner_reported:cli':topId,note:'source observation'}],confidence:.9,
      recommendations:[{kind:'principle',description:CANDIDATE_TEXT,abstractedPrinciple:CANDIDATE_TEXT,triggerPattern:CANDIDATE_TRIGGER,action:CANDIDATE_ACTION,recommendationRef:'principle-1'}],
    };
    await stateManager.runStore.createRun({runId,taskId:routerId,runtimeKind:'openclaw',attemptNumber:1,executionStatus:'succeeded',startedAt:new Date().toISOString(),outputPayload:JSON.stringify(output)});
    const connection = new SqliteConnection(workspaceDir);
    try {
      await new SqliteDiagnosticianCommitter(connection).commit({runId,taskId:routerId,output,idempotencyKey:runId});
      const [candidate]=await stateManager.getCandidatesByTaskId(topId);
      if (!candidate) throw new Error('missing real candidate');
      const {candidateId}=candidate;
      await stateManager.recordPainDiagnosis({painId:'pain-review',taskId:topId,diagnosisId:topId,category:'People',rootCause:output.rootCause,evidence:[],confidence:.9,artifactId:candidate.artifactId});
      const first = await evaluateAndPersistAdmissionFromStore(stateManager,[candidateId],{taskId:routerId});
      expect(first.ok && first.decisions.get(candidateId)?.decision).toBe('admitted');
      let calls=0;
      const intake=service({recommendation:async()=>{calls++;return mode==='pending-evidence'?{status:'recommended',recommendation:'create',confidence:.9,rationale:'fixture'}:recommendationOf(p.id);}});
      const bridge=new PainSignalBridge({stateManager,runner:{run:async()=>{throw Error('must not rediagnose')}},intakeService:intake,ledgerAdapter:adapter,autoIntakeEnabled:true});
      const initial=await intake.intake(candidateId);
      if(mode==='pending-evidence'){
        // #3306: an exact normalized-text duplicate never reaches the semantic
        // hook — exact reuse appends the same durable evidence against the
        // existing principle and refuses with reuse_selected, so the replay
        // still reads the resolution without rerunning the model.
        expect(initial).toMatchObject({outcome:'refused',reason:'reuse_selected',selectedPrincipleId:p.id});
        expect(loadLedger(stateDir).tree.principles[p.id]?.reuseEvidence).toHaveLength(1);
      } else {
        expect(initial).toMatchObject({outcome:'refused',reason:'reuse_pending_owner'});
        const decision=mode==='owner-tail'?'create':'reuse';
        const intent=buildOwnerDecisionIntent({candidateId,decision,...(decision==='reuse'?{selectedPrincipleId:p.id}:{}),ownerId:'owner-review',identitySource:'env',reason:'fixture decision'});
        expect((await stateManager.recordOwnerDecision(candidateId,intent)).status).toBe('appended');
        if(mode!=='owner-statement'){
          const applied=await service({}).intake(candidateId,{ownerDecision:{decisionId:intent.decisionId}});
          const resultingPrincipleId=applied.outcome==='ledger_entry'?applied.entry.id:applied.selectedPrincipleId;
          if (!resultingPrincipleId) throw Error('missing resulting principle');
          expect((await stateManager.completeOwnerDecision(candidateId,intent.decisionId,{resultingPrincipleId,...(mode==='owner-tail'?{queueCreateTail:true}:{})})).status).toBe('completed');
        }
        if(mode==='persisted-refusal'){
          await stateManager.updateCandidateStatus(candidateId,{status:'consumed'});
          expect((await bridge.executePendingDiagnosis({taskId:topId})).status).toBe('succeeded');
          await stateManager.updateTaskDiagnosticJson(topId,JSON.stringify({...ingress,evidence:[{sourceRef:topId,note:'lineage'}]}));
          const reevaluated=await evaluateAndPersistAdmissionFromStore(stateManager,[candidateId],{taskId:routerId});
          expect(reevaluated.ok && reevaluated.decisions.get(candidateId)).toMatchObject({decision:'needs_evidence',reason:'claim_evidence_insufficient',nextAction:'attach_resolvable_real_behavior_sources_or_narrow_the_claim_scope'});
        }
      }
      const before=await stateManager.getAdmissionDocument(candidateId);
      const stateBefore=await stateManager.getCandidate(candidateId);
      const ledgerBefore=ledgerBytes();
      const read=await bridge.executePendingDiagnosis({taskId:topId});
      expect(read.status).toBe('degraded');
      const expected=mode==='pending-evidence'?'reuse_resolution_pending':mode==='owner-statement'?'owner_decision_pending':mode==='owner-tail'?'owner_create_tail_pending':'claim_evidence_insufficient';
      expect(read.candidateOutcomes?.[0]?.reason).toBe(expected);
      expect(read.message).not.toContain('Task already succeeded');
      if(mode==='persisted-refusal')expect(read.candidateOutcomes?.[0]).toMatchObject({decision:'needs_evidence',nextAction:'attach_resolvable_real_behavior_sources_or_narrow_the_claim_scope'});
      expect(calls).toBe(mode==='pending-evidence'?0:1);
      expect(await stateManager.getAdmissionDocument(candidateId)).toEqual(before);
      expect(await stateManager.getCandidate(candidateId)).toEqual(stateBefore);
      expect(ledgerBytes()).toBe(ledgerBefore);
    } finally { connection.close(); }
  });

  it('read-only replay never writes a Principle for create/uncertain/unavailable outcomes', async () => {
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const candidateId = await seedPrincipleCandidate();
    const before = ledgerBytes();
    for (const outcome of [
      { status: 'recommended', recommendation: 'create', confidence: 0.8, rationale: 'new experience' },
      { status: 'recommended', recommendation: 'uncertain', confidence: 0.4, rationale: 'ambiguous' },
      { status: 'unavailable', reason: 'timeout' },
    ] as const) {
      const intake = service({ recommendation: async () => outcome });
      expect(await intake.reviewReuse(candidateId)).toBeNull();
      expect(ledgerBytes()).toBe(before);
      expect(await candidateStatus(candidateId)).toBe('pending');
    }
  });

  it('read-only replay confirms reuse without evidence or consumed writes', async () => {
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const candidateId = await seedPrincipleCandidate();
    const before = ledgerBytes();
    let explicitEvaluations = 0;
    const intake = service({ recommendation: async () => { explicitEvaluations++; return recommendationOf(principle.id); } });
    expect(intake.reuseReviewEnabled).toBe(true);
    expect(await intake.reviewReuse(candidateId)).toMatchObject({ outcome: 'refused', reason: 'reuse_pending_owner' });
    expect(explicitEvaluations).toBe(1); // explicitly request a new proposal, unlike reading the saved diagnosis
    expect(ledgerBytes()).toBe(before);
    expect(await candidateStatus(candidateId)).toBe('pending');
    const disabled = service({});
    expect(disabled.reuseReviewEnabled).toBe(false);
    expect(await disabled.reviewReuse(candidateId)).toBeNull();
    expect(ledgerBytes()).toBe(before);
  });
  it('no recommendation hook injected → not_configured gate, plain CREATE', async () => {
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const candidateId = await seedPrincipleCandidate();

    const result = await service({}).intake(candidateId);

    expect(result.outcome).toBe('ledger_entry');
    if (result.outcome !== 'ledger_entry') throw new Error('expected a ledger write');
    expect(result.reuseCheck).toBe('not_configured');
  });

  it('a recommendation hook without a state dir is a hard misconfiguration', async () => {
    const candidateId = await seedPrincipleCandidate();
    await expect(
      service({
        recommendation: async () => recommendationOf(randomUUID()),
        omitStateDir: true,
      }).intake(candidateId),
    ).rejects.toMatchObject({ code: INTAKE_ERROR_CODES.REUSE_CHECK_FAILED });
  });

  it.each(['create', 'reuse'] as const)('rejects mixed channels before a %s decision or any mutation', async (decision) => {
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const candidateId = await seedPrincipleCandidate();
    const before = ledgerBytes();
    let decisionCalls = 0;
    let hookCalls = 0;
    expect(() => service({
      decision: () => {
        decisionCalls += 1;
        return decision === 'reuse' ? reuseOf(principle.id) : { decision: 'create' };
      },
      recommendation: async () => { hookCalls += 1; return recommendationOf(principle.id); },
    })).toThrowError(expect.objectContaining({
      code: INTAKE_ERROR_CODES.REUSE_CHECK_FAILED,
      context: { reason: 'reuse_gate_misconfigured' },
      message: expect.stringMatching(/mutually exclusive.*nextAction:/),
    }));
    expect(decisionCalls).toBe(0);
    expect(hookCalls).toBe(0);
    expect(ledgerBytes()).toBe(before);
    expect(await candidateStatus(candidateId)).toBe('pending');
  });
});

describe('v0.3.3 T13 — park → Owner decide closes the loop on the REAL ledger', () => {
  it('parked candidate, decided reuse → evidence +1; replay is durable (INV-R07)', async () => {
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const candidateId = await seedPrincipleCandidate({ painId: 'pain_r6_replay_1' });

    // 1. Auto path parks (no Principle, no evidence).
    const parked = await service({
      recommendation: async () => recommendationOf(principle.id),
    }).intake(candidateId);
    expect(parked.outcome).toBe('refused');
    if (parked.outcome !== 'refused' || parked.reason !== 'reuse_pending_owner') {
      throw new Error('expected a reuse_pending_owner refusal');
    }

    // 2. Owner resolves reuse — Phase 7.2 P1-01 production shape: a typed
    // decision INTENT is persisted (Phase A), executed through the
    // ownerDecision channel (Phase B — a bare decision callback no longer
    // passes a park, see candidate-intake-park-persistence), and completed
    // transactionally (Phase C).
    const intent = buildOwnerDecisionIntent({
      candidateId,
      decision: 'reuse',
      selectedPrincipleId: principle.id,
      ownerId: 'owner-t13',
      identitySource: 'env',
      reason: 'T13 owner reuse verdict',
    });
    const recorded = await stateManager.recordOwnerDecision(candidateId, intent);
    expect(recorded.status).toBe('appended');
    const decided = await service({}).intake(candidateId, { ownerDecision: { decisionId: intent.decisionId } });
    expect(decided.outcome).toBe('refused');
    if (decided.outcome !== 'refused' || decided.reason !== 'reuse_selected') {
      throw new Error('expected a reuse_selected resolution');
    }
    expect(decided.selectedPrincipleId).toBe(principle.id);
    expect(decided.reuseEvidence?.candidateId).toBe(candidateId);
    expect(decided.reuseEvidence?.decisionId).toBe(intent.decisionId);

    // 2b. Phase C completes the decision AND lifts the park in one write —
    // mirroring `pd candidate review --decide reuse`.
    const completed = await stateManager.completeOwnerDecision(candidateId, intent.decisionId, {
      resultingPrincipleId: principle.id,
    });
    expect(completed.status).toBe('completed');

    // 3. Durable: evidence is ON the principle; a replay never re-asks.
    const stored = loadLedger(join(workspaceDir, '.state')).tree.principles[principle.id];
    expect(stored?.reuseEvidence).toHaveLength(1);
    const replay = await service({}).intake(candidateId);
    expect(replay.outcome).toBe('refused');
    if (replay.outcome !== 'refused' || replay.reason !== 'reuse_selected') {
      throw new Error('expected a durable reuse replay');
    }
    // The principle text itself is untouched (T6: evidence is append-only).
    const after = loadLedger(join(workspaceDir, '.state'));
    const storedAfter = after.tree.principles[principle.id];
    expect(storedAfter?.text).toBe(stored?.text);
    expect(storedAfter?.reuseEvidence).toHaveLength(1);
  });
});

describe('v0.3.3 T15 — router-subtask candidates resolve their painId through the top diagnostician task', () => {
  it('a production-shaped candidate (minted on the diag_router sub-task) completes the reuse decision', async () => {
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const now = new Date().toISOString();
    const painId = 'pain_r6_router_1';

    // Top diagnostician task + the persisted diagnosis (where pain_diagnoses
    // rows live in production).
    const topTaskId = randomUUID();
    await stateManager.taskStore.createTask({
      taskId: topTaskId,
      taskKind: 'diagnostician',
      status: 'succeeded',
      attemptCount: 1,
      maxAttempts: 3,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      lastError: undefined,
      inputRef: '',
      resultRef: '',
      diagnosticJson: JSON.stringify({ sourcePainId: painId }),
    });
    await stateManager.recordPainDiagnosis({
      painId,
      taskId: topTaskId,
      diagnosisId: `diag-${topTaskId}`,
      category: 'People',
      rootCause: 'People: top-level diagnosis for router lineage',
      evidence: [],
      confidence: 0.9,
      artifactId: randomUUID(),
    });

    // Router sub-task + run carrying the validated diagnosisId (production
    // SplitDiagnosticianRunner shape). The canonical parent link is inputRef.
    const routerTaskId = randomUUID();
    await stateManager.taskStore.createTask({
      taskId: routerTaskId,
      taskKind: 'diag_router',
      status: 'succeeded',
      attemptCount: 1,
      maxAttempts: 3,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      lastError: undefined,
      inputRef: topTaskId,
      resultRef: '',
      diagnosticJson: undefined,
    });
    // PRI-1146 (V2 Only): the router run and artifact must carry a legal
    // DiagnosticianOutputV2 for intake to accept the candidate provenance.
    const routerRecommendation = {
      kind: 'principle' as const,
      description: CANDIDATE_TEXT,
      abstractedPrinciple: CANDIDATE_TEXT,
      triggerPattern: CANDIDATE_TRIGGER,
      action: CANDIDATE_ACTION,
      recommendationRef: 'principle-1',
    };
    const routerOutput = {
      schemaVersion: 'diagnostician-output-v2',
      valid: true,
      diagnosisId: topTaskId,
      summary: 'Router lineage candidate',
      rootCause: 'People: top-level diagnosis for router lineage',
      violatedPrinciples: [],
      evidence: [],
      recommendations: [routerRecommendation],
      confidence: 0.9,
    };
    const routerRunId = randomUUID();
    await stateManager.runStore.createRun({
      runId: routerRunId,
      taskId: routerTaskId,
      runtimeKind: 'openclaw',
      attemptNumber: 1,
      executionStatus: 'succeeded',
      startedAt: now,
      endedAt: now,
      outputPayload: JSON.stringify(routerOutput),
    });

    // Candidate minted on the ROUTER sub-task — the production shape that the
    // R6 reality replay proved unresolvable before the lineage walk.
    const candidateId = randomUUID();
    const artifactId = randomUUID();
    const db = new Database(join(workspaceDir, '.pd', 'state.db'));
    try {
      db.prepare(`
        INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        artifactId,
        routerRunId,
        routerTaskId,
        'diagnostician_output',
        JSON.stringify({ ...routerOutput, trustedContextReceipt: { schemaVersion: 'router-context-v2' } }),
        now,
      );
      db.prepare(`
        INSERT INTO principle_candidates
          (candidate_id, artifact_id, task_id, source_run_id, title, description, confidence,
           source_recommendation_json, idempotency_key, status, created_at, recommendation_kind)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 'principle')
      `).run(
        candidateId,
        artifactId,
        routerTaskId,
        routerRunId,
        '测试候选（router 子任务）',
        CANDIDATE_TEXT,
        0.78,
        JSON.stringify(routerRecommendation),
        `${artifactId}::prompt`,
        now,
      );
    } finally {
      db.close();
    }

    // Owner decides reuse — the painId must resolve through the router chain.
    const decided = await service({ decision: () => reuseOf(principle.id) }).intake(candidateId);
    expect(decided.outcome).toBe('refused');
    if (decided.outcome !== 'refused' || decided.reason !== 'reuse_selected') {
      throw new Error('expected a reuse_selected resolution');
    }
    expect(decided.reuseEvidence?.painId).toBe(painId);
    expect(decided.reuseEvidence?.candidateId).toBe(candidateId);
  });
});

// ---------------------------------------------------------------------------
// PRI-939 Option A — the degradation reason rides out of the gate on the
// CREATE result instead of dying at the intake boundary.
// ---------------------------------------------------------------------------

describe('PRI-939 Option A — unavailable evaluation is visible on the CREATE result', () => {
  it('unavailable → CREATE proceeds AND the result carries the degradation reason; ledger semantics unchanged', async () => {
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const candidateId = await seedPrincipleCandidate();
    const reason = 'LLM execution failed: 404 No endpoints found';

    const result = await service({
      recommendation: async () => ({ status: 'unavailable', reason }),
    }).intake(candidateId);

    expect(result.outcome).toBe('ledger_entry');
    if (result.outcome !== 'ledger_entry') throw new Error('expected a ledger write');
    expect(result.reuseCheck).toBe('recommended_create');
    // Before Option A the reason was silently dropped here.
    expect(result.reuseRecommendation).toEqual({ status: 'unavailable', reason });
    // Ledger semantics unchanged: the create is exactly the pre-Option-A write.
    expect(ledgerEntryCount()).toBe(2); // seeded principle + the created one
    const store = loadLedger(join(workspaceDir, '.state'));
    const created = Object.values(store.tree.principles).find((p) => p.id !== principle.id);
    expect(created?.text).toBe(CANDIDATE_TEXT);
  });

  it('recommended→create verdict carries {status: recommended} on the CREATE result', async () => {
    const principle = makePrinciple();
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const candidateId = await seedPrincipleCandidate();

    const result = await service({
      recommendation: async () => ({ status: 'recommended', recommendation: 'create', rationale: 'new experience', confidence: 0.8 }),
    }).intake(candidateId);

    expect(result.outcome).toBe('ledger_entry');
    if (result.outcome !== 'ledger_entry') throw new Error('expected a ledger write');
    // The intake result carries the full hook outcome; the CLI/bridge output layers narrow it to {status, reason?}.
    expect(result.reuseRecommendation).toEqual({ status: 'recommended', recommendation: 'create', rationale: 'new experience', confidence: 0.8 });
  });

  it('gate-not-configured keeps reuseRecommendation undefined (flag-off = zero effective surface, T11)', async () => {
    const candidateId = await seedPrincipleCandidate();
    const result = await service({}).intake(candidateId);
    expect(result.outcome).toBe('ledger_entry');
    if (result.outcome !== 'ledger_entry') throw new Error('expected a ledger write');
    expect(result.reuseCheck).toBe('not_configured');
    expect(result.reuseRecommendation).toBeUndefined();
  });

  it('bridge: the unavailable outcome lands on candidateOutcomes and observabilityWarnings (reason bounded)', async () => {
    // Seed the corpus: an empty ledger means no_candidates (the hook never runs).
    addPrincipleToLedger(join(workspaceDir, '.state'), makePrinciple());
    const adapter = new PrincipleTreeLedgerAdapter({ stateDir: join(workspaceDir, '.state') });
    const topId = randomUUID();
    const routerId = randomUUID();
    const runId = randomUUID();
    await stateManager.createTask({ taskId: topId, taskKind: 'diagnostician', status: 'succeeded', inputRef: 'pain-degradation', attemptCount: 1, maxAttempts: 3, diagnosticJson: JSON.stringify({ provenance: 'owner_reported_no_host_trace', evidence: [{ sourceRef: 'input', note: 'Owner evidence' }] }) });
    await stateManager.createTask({ taskId: routerId, taskKind: 'diag_router', status: 'succeeded', inputRef: topId, attemptCount: 1, maxAttempts: 3 });
    const output: DiagnosticianOutputV2 = { schemaVersion: 'diagnostician-output-v2', valid: true, diagnosisId: topId, summary: 'Degradation visibility', rootCause: 'People: evidence was ignored', violatedPrinciples: [], evidence: [{ sourceRef: 'input', note: 'Owner evidence' }], confidence: 0.9, recommendations: [{ kind: 'principle', description: CANDIDATE_TEXT, abstractedPrinciple: CANDIDATE_TEXT, triggerPattern: CANDIDATE_TRIGGER, action: CANDIDATE_ACTION, recommendationRef: 'principle-1' }] };
    await stateManager.runStore.createRun({ runId, taskId: routerId, runtimeKind: 'openclaw', attemptNumber: 1, executionStatus: 'succeeded', startedAt: new Date().toISOString(), outputPayload: JSON.stringify(output) });
    const connection = new SqliteConnection(workspaceDir);
    try {
      await new SqliteDiagnosticianCommitter(connection).commit({ runId, taskId: routerId, output, idempotencyKey: runId });
      const longReason = 'x'.repeat(500);
      const intake = service({ recommendation: async () => ({ status: 'unavailable', reason: longReason }) });
      const runner = { run: async (): Promise<never> => { throw new Error('degradation replay must not diagnose again'); } };
      // PRI-939 review fix (Codex P1): capture the mapped bridge telemetry —
      // the degradation must be EMITTED so an injected workspace sink can
      // persist it (before this fix the auto path never produced the event).
      const emittedEvents: { eventType: string; traceId: string; payload: Record<string, unknown> }[] = [];
      const bridge = new PainSignalBridge({
        stateManager, runner, intakeService: intake, ledgerAdapter: adapter, autoIntakeEnabled: true,
        eventEmitter: {
          emitTelemetry: (event) => {
            emittedEvents.push({ eventType: event.eventType, traceId: event.traceId, payload: event.payload });
          },
        },
      });
      const result = await bridge.onDiagnosisComplete({ taskId: topId, painId: 'pain-degradation', diagnosticianOutput: output, provenance: 'owner_reported_no_host_trace', inputEvidenceCount: 1 });
      const outcome = result.candidateOutcomes?.[0];
      // Rule 4 held: CREATE proceeded.
      expect(outcome?.ledgerEntryId).toBeDefined();
      // The degradation is visible on the outcome, reason bounded to 200.
      expect(outcome?.reuseRecommendation).toEqual({ status: 'unavailable', reason: 'x'.repeat(200) });
      expect(result.observabilityWarnings).toHaveLength(1);
      expect(result.observabilityWarnings?.[0]).toContain('semantic reuse evaluation unavailable');
      expect(result.observabilityWarnings?.[0]).toContain('Rule 4');
      // The degradation event is emitted (mapper forwards it verbatim; an
      // injected WorkspaceTelemetryEmitter would persist it to
      // critical-events.jsonl — see workspace-telemetry-reuse-events.test.ts).
      const unavailableEvent = emittedEvents.find((e) => e.eventType === 'reuse_evaluation_unavailable');
      expect(unavailableEvent).toBeDefined();
      expect(unavailableEvent?.traceId).toBe(outcome?.candidateId);
      expect(unavailableEvent?.payload).toMatchObject({ candidateId: outcome?.candidateId, reason: 'x'.repeat(200) });
    } finally {
      connection.close();
    }
  });
});



describe('B1 before B2: existing exact-match authority', () => {
  it.each([
    {mode:'exact-create', text:CANDIDATE_TEXT, status:'active', verdict:'create'},
    {mode:'exact-reuse', text:CANDIDATE_TEXT, status:'active', verdict:'reuse'},
    {mode:'whitespace', text:'  '+ CANDIDATE_TEXT +'  ', status:'active', verdict:'create'},
    {mode:'near', text:CANDIDATE_TEXT+'（补充限制）', status:'active', verdict:'create'},
    {mode:'archived', text:CANDIDATE_TEXT, status:'archived', verdict:'create'},
    {mode:'deprecated', text:CANDIDATE_TEXT, status:'deprecated', verdict:'create'},
  ] as const)('$mode', async ({mode, text, status, verdict}) => {
    const p = makePrinciple({text, status});
    addPrincipleToLedger(join(workspaceDir,'.state'), p);
    const candidateId = await seedPrincipleCandidate({painId:'pain-'+mode});
    let calls = 0;
    const intake = service({ recommendation: async () => {
      calls++;
      return verdict === 'reuse' ? recommendationOf(p.id) : {status:'recommended', recommendation:'create', confidence:.9, rationale:'synthetic create'};
    }});
    const result = await intake.intake(candidateId);
    const replay = await intake.intake(candidateId);
    const ledger = loadLedger(join(workspaceDir,'.state')).tree.principles;
    expect(ledger[p.id]?.status).toBe(status);
    if (mode === 'near' || mode === 'archived' || mode === 'deprecated') {
      expect(calls).toBe(mode === 'near' ? 1 : 0);
      expect(result).toMatchObject({ outcome: 'ledger_entry', written: true });
      expect(Object.keys(ledger)).toHaveLength(2);
      expect(ledger[p.id]?.reuseEvidence ?? []).toHaveLength(0);
    } else {
      expect(calls).toBe(0);
      expect(result).toMatchObject({ outcome: 'refused', reason: 'reuse_selected', selectedPrincipleId: p.id });
      expect(replay).toMatchObject({ outcome: 'refused', reason: 'reuse_selected', selectedPrincipleId: p.id });
      expect(Object.keys(ledger)).toHaveLength(1);
      expect(ledger[p.id]?.reuseEvidence).toHaveLength(1);
      const admission = await stateManager.getAdmissionDocument(candidateId);
      expect(admission.ok).toBe(true);
      if (!admission.ok) throw new Error(admission.reason);
      expect(admission.document?.processing?.state).not.toBe('awaiting_owner');
    }
  });

  it('two simultaneous intakes resolve once without invoking the model', async () => {
    const principle = makePrinciple({text: CANDIDATE_TEXT});
    addPrincipleToLedger(join(workspaceDir, '.state'), principle);
    const candidateId = await seedPrincipleCandidate({painId:'pain-concurrent-exact'});
    let calls = 0;
    const recommendation = async () => { calls++; return recommendationOf(principle.id); };
    const results = await Promise.all([service({ recommendation }).intake(candidateId), service({ recommendation }).intake(candidateId)]);
    expect(calls).toBe(0);
    expect(results.every(result => result.outcome === 'refused' && result.reason === 'reuse_selected')).toBe(true);
    expect(loadLedger(join(workspaceDir,'.state')).tree.principles[principle.id]?.reuseEvidence).toHaveLength(1);
  });

  it('an existing Owner park and selected reuse intent still outrank an exact match', async () => {
    const near = makePrinciple();
    addPrincipleToLedger(join(workspaceDir,'.state'), near);
    const candidateId = await seedPrincipleCandidate({painId:'pain-owner-exact'});
    let calls = 0;
    const intake = service({recommendation: async () => { calls++; return recommendationOf(near.id); }});
    expect(await intake.intake(candidateId)).toMatchObject({outcome:'refused', reason:'reuse_pending_owner'});
    const exact = makePrinciple({text:CANDIDATE_TEXT});
    addPrincipleToLedger(join(workspaceDir,'.state'), exact);
    const read = await intake.intake(candidateId);
    expect(read).toMatchObject({outcome:'refused', reason:'reuse_pending_owner'});
    const intent = buildOwnerDecisionIntent({ candidateId, decision:'reuse', selectedPrincipleId:near.id, ownerId:'owner-exact', identitySource:'env', reason:'Owner selected the near principle' });
    expect((await stateManager.recordOwnerDecision(candidateId,intent)).status).toBe('appended');
    expect(await intake.intake(candidateId)).toMatchObject({outcome:'refused', reason:'reuse_pending_owner'});
    expect(await service({}).intake(candidateId,{ownerDecision:{decisionId:intent.decisionId}})).toMatchObject({outcome:'refused',reason:'reuse_selected', selectedPrincipleId:near.id});
    expect(calls).toBe(1);
    const ledger=loadLedger(join(workspaceDir,'.state')).tree.principles;
    expect(ledger[near.id]?.reuseEvidence).toHaveLength(1);
    expect(ledger[exact.id]?.reuseEvidence ?? []).toHaveLength(0);
  });

  it('a match retired before the SQLite write is not reused, and live near matches still get evaluated', async () => {
    const stateDir = join(workspaceDir, '.state');
    const exact = makePrinciple({text:CANDIDATE_TEXT});
    const near = makePrinciple();
    addPrincipleToLedger(stateDir, exact);
    addPrincipleToLedger(stateDir, near);
    const candidateId = await seedPrincipleCandidate({painId:'pain-raced-retirement'});
    const adapter = new PrincipleTreeLedgerAdapter({stateDir});
    const original = adapter.tryAppendExactReuseEvidence.bind(adapter);
    adapter.tryAppendExactReuseEvidence = (text, evidence) => {
      updatePrinciple(stateDir, exact.id, {status:'archived'});
      return original(text, evidence);
    };
    let calls = 0;
    const intake = new CandidateIntakeService({stateManager, ledgerAdapter:adapter, reuseStateDir:stateDir,
      reuseRecommendation: async () => { calls++; return recommendationOf(near.id); }});
    expect(await intake.intake(candidateId)).toMatchObject({outcome:'refused',reason:'reuse_pending_owner'});
    expect(calls).toBe(1);
    const ledger = loadLedger(stateDir).tree.principles;
    expect(ledger[exact.id]?.status).toBe('archived');
    expect(ledger[exact.id]?.reuseEvidence ?? []).toHaveLength(0);
  });

  it('Owner create stays on the existing B1 audited write path despite the exact-match optimization', async () => {
    const stateDir = join(workspaceDir,'.state');
    const near = makePrinciple();
    addPrincipleToLedger(stateDir, near);
    const candidateId = await seedPrincipleCandidate({painId:'pain-owner-create'});
    let calls = 0;
    const intake = service({recommendation:async () => { calls++; return recommendationOf(near.id); }});
    expect(await intake.intake(candidateId)).toMatchObject({outcome:'refused',reason:'reuse_pending_owner'});
    const exact = makePrinciple({text:CANDIDATE_TEXT});
    addPrincipleToLedger(stateDir,exact);
    const intent = buildOwnerDecisionIntent({candidateId,decision:'create',ownerId:'owner-create',identitySource:'env',reason:'Owner approved creation'});
    expect((await stateManager.recordOwnerDecision(candidateId,intent)).status).toBe('appended');
    expect(await intake.intake(candidateId)).toMatchObject({outcome:'refused',reason:'reuse_pending_owner'});
    const result = await service({}).intake(candidateId,{ownerDecision:{decisionId:intent.decisionId}});
    expect(result).toMatchObject({outcome:'ledger_entry',written:false,deduplicatedAgainst:exact.id});
    expect((await stateManager.completeOwnerDecision(candidateId,intent.decisionId,{resultingPrincipleId:exact.id})).status).toBe('completed');
    expect(calls).toBe(1);
    expect(loadLedger(stateDir).tree.principles[exact.id]?.reuseEvidence).toHaveLength(1);
  });

});
