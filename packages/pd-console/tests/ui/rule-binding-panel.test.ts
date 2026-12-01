import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deriveRuleBindingCardState, groupRuleBindingQueue, canOfferRuleBindingResume, canOfferSourceCorrection,
  deriveInitialSelectedTargetId, resolveSelectedTargetAfterSearch,
  RULE_BINDING_CARD_STATE_KEY, RULE_BINDING_CARD_STATE_CLASS, PAIN_SOURCE_KEY,
  type RuleBindingCardState,
} from '../../src/ui/pages/focus/RuleCandidateBindingPanel.js';
import { SHADOW_AMBIGUITY_OR_DANGLING_REASONS } from '../../src/server/models/RuleCandidateBindingConsoleModel.js';
import type { RuleBindingQueueItem, RuleBindingReviewView } from '../../src/shared/rule-candidate-binding-contract.js';
import { parseJsonRecord } from './i18n-test-helper.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const I18N_ROOT = join(__dirname, '..', '..', 'src', 'ui', 'i18n');

function makeItem(overrides: Partial<RuleBindingQueueItem> = {}): RuleBindingQueueItem {
  return {
    candidateId: 'c-1',
    text: '要求先交付设计确认。',
    pain: { painId: 'pain-1', text: 'Owner 原话。', source: 'manual', createdAt: '2026-10-26T00:00:00.000Z' },
    diagnosisStatus: 'succeeded',
    binding: { status: 'unlinked' },
    generation: null,
    resume: null,
    sourceCorrection: null,
    ...overrides,
  };
}

const bound = (generation: RuleBindingQueueItem['generation'], resume: RuleBindingQueueItem['resume']): RuleBindingQueueItem =>
  makeItem({
    binding: { status: 'bound', principle: { principleId: '11111111-2222-4222-8222-222222222222', text: '设计确认门禁。', status: 'candidate', version: 1, revision: 1, decidedAt: '2026-10-26T00:00:00.000Z' } },
    generation,
    resume,
  });

describe('RuleCandidateBindingPanel pure display logic (PRI-1048)', () => {
  it('derives every card state exhaustively from binding × generation', () => {
    expect(deriveRuleBindingCardState(makeItem())).toBe('awaiting_owner');
    expect(deriveRuleBindingCardState(makeItem({ binding: { status: 'binding_revoked' } }))).toBe('revoked');
    expect(deriveRuleBindingCardState(makeItem({ binding: { status: 'attention', reason: 'ledger_unavailable' } }))).toBe('attention');
    expect(deriveRuleBindingCardState(bound(null, null))).toBe('bound_not_built');
    expect(deriveRuleBindingCardState(bound({ stage: 'not_built', stageKind: null, reasonCode: null, detail: null }, null))).toBe('bound_not_built');
    expect(deriveRuleBindingCardState(bound({ stage: 'in_progress', stageKind: 'scribe', reasonCode: null, detail: null }, null))).toBe('bound_generating');
    expect(deriveRuleBindingCardState(bound({ stage: 'blocked', stageKind: 'artificer', reasonCode: 'textual_basis_unanchored', detail: 'd' }, null))).toBe('bound_blocked');
    expect(deriveRuleBindingCardState(bound({ stage: 'advanced', stageKind: 'scribe', reasonCode: null, detail: null }, null))).toBe('bound_advanced');
    expect(deriveRuleBindingCardState(bound({ stage: 'ambiguous', stageKind: null, reasonCode: null, detail: null }, null))).toBe('bound_ambiguous');
  });

  it('groups by pain signal; unattributable candidates get their own group, never merged', () => {
    const items = [
      makeItem(),
      makeItem({ candidateId: 'c-2' }),
      makeItem({ candidateId: 'c-3', pain: { painId: '', text: null, source: 'unknown', createdAt: null } }),
      makeItem({ candidateId: 'c-4', pain: { painId: 'pain-2', text: '另一次反馈。', source: 'manual', createdAt: null } }),
    ];
    const groups = groupRuleBindingQueue(items);
    expect(groups.map(group => group.key)).toEqual(['pain-1', 'candidate:c-3', 'pain-2']);
    expect(groups[0]?.items.map(item => item.candidateId)).toEqual(['c-1', 'c-2']);
    expect(groups[1]?.items).toHaveLength(1);
  });

  it('offers the resume action only on real backend readiness and never during a run', () => {
    const ready = { status: 'ready' as const, reason: null, scribeTaskId: 's-1', taskRevisionEpoch: 0 };
    expect(canOfferRuleBindingResume(bound({ stage: 'blocked', stageKind: 'artificer', reasonCode: 'x', detail: null }, ready))).toBe(true);
    expect(canOfferRuleBindingResume(bound({ stage: 'advanced', stageKind: 'scribe', reasonCode: null, detail: null }, ready))).toBe(true);
    expect(canOfferRuleBindingResume(bound({ stage: 'in_progress', stageKind: 'scribe', reasonCode: null, detail: null }, ready))).toBe(false);
    expect(canOfferRuleBindingResume(bound({ stage: 'ambiguous', stageKind: null, reasonCode: null, detail: null }, ready))).toBe(false);
    expect(canOfferRuleBindingResume(bound({ stage: 'blocked', stageKind: 'artificer', reasonCode: 'x', detail: null }, { status: 'refused', reason: 'revision_budget_exhausted', scribeTaskId: 's-1', taskRevisionEpoch: 1 }))).toBe(false);
    expect(canOfferRuleBindingResume(makeItem({ resume: ready }))).toBe(false);
  });

  it('offers the source-correction entry only on a bound+blocked chain with a server-ready preview (R6 #4)', () => {
    const ready = { status: 'ready' as const, reason: null, scribeTaskId: 's-1', artificerTaskId: 'a-1', scribeArtifactDigest: `sha256:${'a'.repeat(64)}`, expectedBindingRevision: 1 };
    const blockedBound = bound({ stage: 'blocked', stageKind: 'artificer', reasonCode: 'textual_basis_unanchored', detail: null }, null);
    expect(canOfferSourceCorrection({ ...blockedBound, sourceCorrection: ready })).toBe(true);
    // unavailable preview (e.g. budget already spent) → no entry.
    expect(canOfferSourceCorrection({ ...blockedBound, sourceCorrection: { status: 'unavailable', reason: 'source_correction_budget_exhausted', scribeTaskId: null, artificerTaskId: null, scribeArtifactDigest: null, expectedBindingRevision: null } })).toBe(false);
    // not blocked / not bound / no preview → never.
    expect(canOfferSourceCorrection({ ...bound({ stage: 'advanced', stageKind: 'scribe', reasonCode: null, detail: null }, null), sourceCorrection: ready })).toBe(false);
    expect(canOfferSourceCorrection({ ...blockedBound, sourceCorrection: null })).toBe(false);
    expect(canOfferSourceCorrection({ ...makeItem({ sourceCorrection: ready }) })).toBe(false);
  });

  it('maps every card state to an i18n key present in BOTH locales (EP-11/ERR-106)', () => {
    const zh = parseJsonRecord(readFileSync(join(I18N_ROOT, 'zh-CN.json'), 'utf8'));
    const en = parseJsonRecord(readFileSync(join(I18N_ROOT, 'en.json'), 'utf8'));
    const states: RuleBindingCardState[] = ['awaiting_owner', 'bound_generating', 'bound_blocked', 'bound_advanced', 'bound_not_built', 'bound_ambiguous', 'revoked', 'attention'];
    const resolve = (root: Record<string, unknown>, key: string): unknown =>
      key.split('.').reduce<unknown>((acc, part) => (acc && typeof acc === 'object' && Object.hasOwn(acc as Record<string, unknown>, part) ? (acc as Record<string, unknown>)[part] : undefined), root);
    for (const state of states) {
      const key = RULE_BINDING_CARD_STATE_KEY[state];
      expect(resolve(zh, key), `zh missing ${key}`).toBeTypeOf('string');
      expect(resolve(en, key), `en missing ${key}`).toBeTypeOf('string');
      expect(RULE_BINDING_CARD_STATE_CLASS[state]).toMatch(/border-/);
    }
  });

  it('localizes every pain-source label in BOTH locales, including the model-synthesized fallbacks (CodeRabbit PRI-1048)', () => {
    const zh = parseJsonRecord(readFileSync(join(I18N_ROOT, 'zh-CN.json'), 'utf8'));
    const en = parseJsonRecord(readFileSync(join(I18N_ROOT, 'en.json'), 'utf8'));
    const resolve = (root: Record<string, unknown>, key: string): unknown =>
      key.split('.').reduce<unknown>((acc, part) => (acc && typeof acc === 'object' && Object.hasOwn(acc as Record<string, unknown>, part) ? (acc as Record<string, unknown>)[part] : undefined), root);
    // RuleCandidateBindingConsoleModel synthesizes these sources when the pain
    // row is missing or the trajectory store is unreadable — each must map to a
    // localized key, never fall through to raw English in the group header.
    for (const code of ['unknown', 'unreadable'] as const) {
      expect(PAIN_SOURCE_KEY[code], `synthesized source '${code}' must be mapped`).toBeTypeOf('string');
    }
    for (const key of Object.values(PAIN_SOURCE_KEY)) {
      expect(resolve(zh, key), `zh missing ${key}`).toBeTypeOf('string');
      expect(resolve(en, key), `en missing ${key}`).toBeTypeOf('string');
    }
  });

  it('keeps technical identifiers collapsed and the long text out of the button (source contract)', () => {
    const source = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'pages', 'focus', 'RuleCandidateBindingPanel.tsx'), 'utf8');
    expect(source).not.toContain('item.text.slice');
    expect(source).toContain('aria-expanded={open}');
    expect(source).toContain('techDetails');
    expect(source).toContain('canOfferRuleBindingResume(');
    // The resume CTA must be gated on real eligibility, not rendered unconditionally.
    expect(source).toMatch(/canOfferRuleBindingResume\(\{ \.\.\.item, resume: review\.resume \}\)/);
    expect(source).toContain('data-testid="rule-binding-counts"');
    // Step 2: form pre-fill goes through deriveInitialSelectedTargetId, search preserves manual choice, radio names are scoped per candidate.
    expect(source).toContain('deriveInitialSelectedTargetId(result.data)');
    expect(source).toContain('resolveSelectedTargetAfterSearch(current, result.data)');
    expect(source).toContain('name={`binding-target-${review.candidateId}`}');
    expect(source).toContain('data-testid="rule-binding-suggested-target"');
    expect(source).toContain('data-testid="rule-binding-suggested-target-warning"');
  });

  it('Step 2 shadow suggestedTarget pre-fills ONLY unique eligible proposed hits and NEVER pre-fills on ambiguity, dangling targets, or revoked candidates', () => {
    const targetA = { principleId: '11111111-2222-4222-8222-222222222222', text: 'Protect scope.', status: 'active', version: 1, digest: `sha256:${'a'.repeat(64)}` };
    const targetB = { principleId: '33333333-4444-4444-8444-444444444444', text: 'Verify output.', status: 'candidate', version: 1, digest: `sha256:${'b'.repeat(64)}` };
    const baseReview: Pick<RuleBindingReviewView, 'currentBinding' | 'suggestedTarget' | 'eligibleTargets'> = {
      currentBinding: null,
      eligibleTargets: [targetA, targetB],
      suggestedTarget: {
        mode: 'shadow',
        source: 'source_declared_relation',
        authorizesGeneration: false,
        status: 'proposed',
        reason: 'canonical_identity_proposed',
        nextAction: null,
        principleId: targetA.principleId,
        principleText: targetA.text,
        recommendationRef: 'rule-1',
        targetCandidateId: 'cand-p1',
        ambiguityWarning: false,
      },
    };

    // Unique eligible proposed hit -> pre-fills radio selection.
    expect(deriveInitialSelectedTargetId(baseReview)).toBe(targetA.principleId);

    // Revoked candidate -> NEVER pre-fills the revoked/suggested target (prevents accidental one-click re-bind, P1-2).
    expect(deriveInitialSelectedTargetId({
      ...baseReview,
      currentBinding: { action: 'revoke', principleId: targetA.principleId, reason: 'Withdrawn.', revision: 2 },
    })).toBe('');

    // Search reload preserves Owner's manual choice (P2-2 / CR-2) instead of snapping back to suggested target.
    expect(resolveSelectedTargetAfterSearch(targetB.principleId, baseReview)).toBe(targetB.principleId);
    expect(resolveSelectedTargetAfterSearch(targetB.principleId, { eligibleTargets: [targetA] })).toBe('');

    // Ambiguous / dangling / unresolved -> NEVER pre-fills.
    expect(deriveInitialSelectedTargetId({
      ...baseReview,
      suggestedTarget: {
        mode: 'shadow',
        source: 'source_declared_relation',
        authorizesGeneration: false,
        status: 'unresolved',
        reason: 'ambiguous',
        nextAction: 'Review manually.',
        principleId: null,
        principleText: null,
        recommendationRef: 'rule-1',
        targetCandidateId: null,
        ambiguityWarning: true,
      },
    })).toBe('');

    expect(deriveInitialSelectedTargetId({
      ...baseReview,
      suggestedTarget: {
        mode: 'shadow',
        source: 'source_declared_relation',
        authorizesGeneration: false,
        status: 'unresolved',
        reason: 'target_missing',
        nextAction: 'Target principle missing from ledger.',
        principleId: null,
        principleText: null,
        recommendationRef: 'rule-1',
        targetCandidateId: null,
        ambiguityWarning: true,
      },
    })).toBe('');

    // Proposed target not present in current eligibleTargets (e.g. search filter) -> does NOT pre-fill.
    expect(deriveInitialSelectedTargetId({
      ...baseReview,
      eligibleTargets: [targetB],
    })).toBe('');

    // Already bound -> does NOT pre-fill.
    expect(deriveInitialSelectedTargetId({
      ...baseReview,
      currentBinding: { action: 'bind', principleId: targetA.principleId, reason: 'Bound.', revision: 1 },
    })).toBe('');

    // Null suggestion -> does NOT pre-fill.
    expect(deriveInitialSelectedTargetId({ ...baseReview, suggestedTarget: null })).toBe('');
  });

  it('Step 2 localizes every shadow suggestion label and every ambiguity/unresolved reason code in BOTH zh-CN and en', () => {
    const zh = parseJsonRecord(readFileSync(join(I18N_ROOT, 'zh-CN.json'), 'utf8'));
    const en = parseJsonRecord(readFileSync(join(I18N_ROOT, 'en.json'), 'utf8'));
    const resolve = (root: Record<string, unknown>, key: string): unknown =>
      key.split('.').reduce<unknown>((acc, part) => (acc && typeof acc === 'object' && Object.hasOwn(acc as Record<string, unknown>, part) ? (acc as Record<string, unknown>)[part] : undefined), root);
    const keys = [
      'pages.focus.ruleBinding.suggestedTargetTitle',
      'pages.focus.ruleBinding.suggestedStatusProposed',
      'pages.focus.ruleBinding.suggestedStatusUnresolved',
      'pages.focus.ruleBinding.suggestedTargetReadonlyNote',
      'pages.focus.ruleBinding.suggestedTargetNotInList',
      'pages.focus.ruleBinding.suggestedTargetBadge',
      'pages.focus.ruleBinding.suggestedTargetAmbiguityTitle',
      'pages.focus.ruleBinding.suggestedTargetUnresolvedTitle',
      'pages.focus.ruleBinding.suggestedTargetUnresolvedReason',
      'pages.focus.ruleBinding.suggestionReason.missing',
      'pages.focus.ruleBinding.suggestionReason.context_receipt_missing',
      'pages.focus.ruleBinding.suggestionReason.no_supported_target',
      'pages.focus.ruleBinding.suggestionReason.insufficient_evidence',
      'pages.focus.ruleBinding.suggestionReason.ledger_unavailable',
      'pages.focus.ruleBinding.suggestionReason.ledger_corrupt',
      'pages.focus.ruleBinding.suggestionReason.identity_source_unavailable',
      ...[...SHADOW_AMBIGUITY_OR_DANGLING_REASONS].map(reason => `pages.focus.ruleBinding.suggestionReason.${reason}`),
    ];
    for (const key of keys) {
      expect(resolve(zh, key), `zh missing ${key}`).toBeTypeOf('string');
      expect(resolve(en, key), `en missing ${key}`).toBeTypeOf('string');
    }
  });
});
