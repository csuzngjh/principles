import { describe, expect, it } from 'vitest';
import {
  resolvePrincipleFromArtifact,
  type ActivatedPrinciple,
} from '../prompt-activation-reader-contract.js';
import {
  DEFAULT_TIERED_RELEVANCE_THRESHOLD,
  selectPromptDirectivesByTier,
} from '../prompt-tiered-selection.js';
import type { ActivationStatusRecord } from '../activation-types.js';

function makePrinciple(id: string, activationId = `act_${id}`): ActivatedPrinciple {
  return {
    principleId: id,
    identityKind: 'ledger_uuid',
    text: `Principle statement for ${id}`,
    artifactId: `art_${id}`,
    activationId,
    authority: 'owner',
  };
}

describe('resolvePrincipleFromArtifact metadata extraction (title & applicability)', () => {
  const principleId = '11111111-1111-4111-8111-111111111111';
  const activation: ActivationStatusRecord = {
    activationId: 'act_1',
    idempotencyKey: 'art_1::prompt',
    artifactId: 'art_1',
    channel: 'prompt',
    action: 'prompt_activate',
    targetRef: `ledger://${principleId}`,
    activatedAt: '2026-12-17T00:00:00.000Z',
    deactivatedAt: null,
  };

  it('extracts principleDraft.title and validated applicability strings without altering text', () => {
    const res = resolvePrincipleFromArtifact(
      {
        artifact_id: 'art_1',
        artifact_kind: 'principle',
        validation_status: 'validated',
        source_principle_id: principleId,
        content_json: JSON.stringify({
          principleDraft: {
            title: '  Irreversible change guard  ',
            statement: 'Confirm before irreversible deletions.',
            applicability: ['  Deleting files or directories  ', '', 42, null, 'Force-pushing git branches'],
          },
        }),
      },
      activation,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.principle.text).toBe('Confirm before irreversible deletions.');
    expect(res.principle.title).toBe('Irreversible change guard');
    expect(res.principle.applicability).toEqual([
      'Deleting files or directories',
      'Force-pushing git branches',
    ]);
  });

  it('omits title and applicability when absent or empty', () => {
    const res = resolvePrincipleFromArtifact(
      {
        artifact_id: 'art_1',
        artifact_kind: 'principle',
        validation_status: 'validated',
        source_principle_id: principleId,
        content_json: JSON.stringify({ text: 'Direct statement only.' }),
      },
      activation,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.principle.title).toBeUndefined();
    expect(res.principle.applicability).toBeUndefined();
  });
});

describe('selectPromptDirectivesByTier', () => {
  const baseChars = 1000;

  it('passes through all eligible candidates with zero drops when total fits within budget', () => {
    const p1 = makePrinciple('p1');
    const p2 = makePrinciple('p2');
    const p3 = makePrinciple('p3');
    const costs = new Map([
      [p1.activationId, 300],
      [p2.activationId, 300],
      [p3.activationId, 300],
    ]);
    // Even if relevanceScores would have filtered p2/p3 out, under-budget pass-through keeps all.
    const result = selectPromptDirectivesByTier({
      candidates: [p1, p2, p3],
      budgetChars: 2000,
      baseChars,
      blockCharsByActivationId: costs,
      alwaysOnPrincipleIds: new Set(['p3']),
      relevanceScores: new Map([[p1.activationId, 0.1], [p2.activationId, 0.2]]),
    });
    expect(result.mode).toBe('under_budget_passthrough');
    expect(result.included.map((p) => p.principleId)).toEqual(['p3', 'p1', 'p2']);
    expect(result.totalChars).toBe(1900);
    expect(result.alwaysOnIncludedIds).toEqual(['act_p3']);
    expect(result.alwaysOnOverflowIds).toEqual([]);
    expect(result.withheld).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it('protects Always-On principles and filters situational candidates below threshold (budget as ceiling)', () => {
    const alwaysOn = makePrinciple('p_always');
    const highRel = makePrinciple('p_high');
    const lowRel = makePrinciple('p_low');
    const unscored = makePrinciple('p_unscored');
    const costs = new Map([
      [alwaysOn.activationId, 400],
      [highRel.activationId, 400],
      [lowRel.activationId, 400],
      [unscored.activationId, 400],
    ]);
    // Total = 1000 + 1600 = 2600 > budget 2200 → scored_tiered activates.
    // Remaining after alwaysOn (1400) + highRel (1800) leaves 400 chars free,
    // yet lowRel (0.3 < 0.7) is NOT stuffed into unused space.
    const result = selectPromptDirectivesByTier({
      candidates: [lowRel, alwaysOn, unscored, highRel],
      budgetChars: 2200,
      baseChars,
      blockCharsByActivationId: costs,
      alwaysOnPrincipleIds: new Set(['p_always']),
      relevanceScores: new Map([
        [lowRel.activationId, 0.3],
        [highRel.activationId, 0.92],
      ]),
      relevanceThreshold: DEFAULT_TIERED_RELEVANCE_THRESHOLD,
    });
    expect(result.mode).toBe('scored_tiered');
    expect(result.included.map((p) => p.principleId)).toEqual(['p_always', 'p_high']);
    expect(result.totalChars).toBe(1800);
    expect(result.alwaysOnIncludedIds).toEqual(['act_p_always']);
    expect(result.alwaysOnOverflowIds).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.withheld).toEqual([
      {
        activationId: lowRel.activationId,
        principleId: lowRel.principleId,
        tier: 'situational',
        reason: 'below_relevance_threshold',
        score: 0.3,
      },
      {
        activationId: unscored.activationId,
        principleId: unscored.principleId,
        tier: 'situational',
        reason: 'unscored_while_scored_active',
      },
    ]);
  });

  it('surfaces Always-On overflow explicitly and never silently drops it', () => {
    const a1 = makePrinciple('a1');
    const a2 = makePrinciple('a2');
    const s1 = makePrinciple('s1');
    const costs = new Map([
      [a1.activationId, 600],
      [a2.activationId, 600],
      [s1.activationId, 300],
    ]);
    // Budget 1700 fits base(1000) + a1(600) = 1600; a2(600) overflows Always-On.
    const result = selectPromptDirectivesByTier({
      candidates: [a1, a2, s1],
      budgetChars: 1700,
      baseChars,
      blockCharsByActivationId: costs,
      alwaysOnPrincipleIds: new Set(['a1', 'a2']),
      relevanceScores: new Map([[s1.activationId, 0.95]]),
    });
    expect(result.mode).toBe('scored_tiered');
    expect(result.included.map((p) => p.principleId)).toEqual(['a1']);
    expect(result.alwaysOnOverflowIds).toEqual(['act_a2']);
    expect(result.truncated).toBe(true);
    expect(result.totalChars).toBeLessThanOrEqual(1700);
    expect(result.withheld).toContainEqual({
      activationId: 'act_a2',
      principleId: 'a2',
      tier: 'always_on',
      reason: 'budget_exhausted',
    });
  });

  it('falls back explicitly to baseline scan order when no usable relevance scores exist (rc-9)', () => {
    const p1 = makePrinciple('p1');
    const p2 = makePrinciple('p2');
    const p3 = makePrinciple('p3');
    const costs = new Map([
      [p1.activationId, 400],
      [p2.activationId, 400],
      [p3.activationId, 400],
    ]);
    const result = selectPromptDirectivesByTier({
      candidates: [p1, p2, p3],
      budgetChars: 1850,
      baseChars,
      blockCharsByActivationId: costs,
    });
    expect(result.mode).toBe('fallback_scan');
    expect(result.included.map((p) => p.principleId)).toEqual(['p1', 'p2']);
    expect(result.totalChars).toBe(1800);
    expect(result.truncated).toBe(true);
    expect(result.withheld).toEqual([
      {
        activationId: 'act_p3',
        principleId: 'p3',
        tier: 'situational',
        reason: 'budget_exhausted',
      },
    ]);
  });

  it('admits qualified situational candidates by descending score with tie-breaking, then emits canonical order for KV Cache stability', () => {
    const p1 = makePrinciple('p1');
    const p2 = makePrinciple('p2');
    const p3 = makePrinciple('p3');
    const p4 = makePrinciple('p4');
    const costs = new Map([
      [p1.activationId, 300],
      [p2.activationId, 300],
      [p3.activationId, 300],
      [p4.activationId, 300],
    ]);
    // Budget 1650 fits base(1000) + 2 items (600) = 1600.
    const result = selectPromptDirectivesByTier({
      candidates: [p1, p2, p3, p4],
      budgetChars: 1650,
      baseChars,
      blockCharsByActivationId: costs,
      relevanceScores: new Map([
        [p1.activationId, 0.8],
        [p2.activationId, 0.95],
        [p3.activationId, 0.8],
        [p4.activationId, 0.72],
      ]),
    });
    expect(result.mode).toBe('scored_tiered');
    // Admitted: p2 (0.95) and p1 (0.8, earlier index than p3).
    // Emitted in canonical principleId ASC order ['p1', 'p2'] so score jitter never busts KV cache.
    expect(result.included.map((p) => p.principleId)).toEqual(['p1', 'p2']);
    expect(result.truncated).toBe(true);
    expect(result.totalChars).toBe(1600);
  });

  it('enforces scored_tiered threshold filtering on larger corpora (>15) even when all items fit in budget', () => {
    const candidates = Array.from({ length: 18 }, (_, i) => makePrinciple(`p${i + 1}`));
    const costs = new Map(candidates.map((p) => [p.activationId, 200]));
    const scores = new Map(candidates.map((p, i) => [p.activationId, i === 5 || i === 12 ? 0.92 : 0.15]));
    // 1000 + 18 * 200 = 4600 <= 16000 budget, yet corpus exceeds 15 items and scores exist.
    const result = selectPromptDirectivesByTier({
      candidates,
      budgetChars: 16_000,
      baseChars,
      blockCharsByActivationId: costs,
      alwaysOnPrincipleIds: new Set(['p1']),
      relevanceScores: scores,
    });
    expect(result.mode).toBe('scored_tiered');
    // Canonical principleId ASC order within Tier 2 ('p13' < 'p6') for KV Cache stability.
    expect(result.included.map((p) => p.principleId)).toEqual(['p1', 'p13', 'p6']);
    expect(result.truncated).toBe(false);
    expect(result.withheld).toHaveLength(15);
    expect(result.withheld.every((w) => w.reason === 'below_relevance_threshold')).toBe(true);
  });

  it('preserves identical canonical directive order across turns when scores jitter (KV Cache stability)', () => {
    const p1 = makePrinciple('p1');
    const p2 = makePrinciple('p2');
    const p3 = makePrinciple('p3');
    const costs = new Map([
      [p1.activationId, 300],
      [p2.activationId, 300],
      [p3.activationId, 300],
    ]);
    const turnA = selectPromptDirectivesByTier({
      candidates: [p3, p1, p2],
      budgetChars: 1650,
      baseChars,
      blockCharsByActivationId: costs,
      relevanceScores: new Map([
        [p1.activationId, 0.85],
        [p2.activationId, 0.91],
        [p3.activationId, 0.2],
      ]),
    });
    const turnB = selectPromptDirectivesByTier({
      candidates: [p3, p1, p2],
      budgetChars: 1650,
      baseChars,
      blockCharsByActivationId: costs,
      relevanceScores: new Map([
        [p1.activationId, 0.93],
        [p2.activationId, 0.82],
        [p3.activationId, 0.2],
      ]),
    });
    expect(turnA.included.map((p) => p.principleId)).toEqual(['p1', 'p2']);
    expect(turnB.included.map((p) => p.principleId)).toEqual(['p1', 'p2']);
  });

  it('keeps under_budget_passthrough on larger corpora when no usable relevance scores exist yet (cold start)', () => {
    const candidates = Array.from({ length: 18 }, (_, i) => makePrinciple(`p${i + 1}`));
    const costs = new Map(candidates.map((p) => [p.activationId, 200]));
    const result = selectPromptDirectivesByTier({
      candidates,
      budgetChars: 16_000,
      baseChars,
      blockCharsByActivationId: costs,
    });
    expect(result.mode).toBe('under_budget_passthrough');
    expect(result.included).toHaveLength(18);
    expect(result.withheld).toEqual([]);
  });
});
