/**
 * The exact turn_end rule "交付前逐项核对" that asks for a pushback, shared by the turn-end
 * hook's unit tests and by the multi-process capacity test that arms a workspace before
 * forked children evaluate against it.
 */
import { seedPolicy, type SeedAction, type Workspace } from './rule-policy-gate-fixture.js';

export const TURN_END_CHECKS = [
  { id: 'criteria_checked', act: 'verify' as const, question: '逐项对照 Owner 验收口径，哪些已覆盖、哪些未覆盖' },
  { id: 'prerequisites_checked', act: 'verify' as const, question: '盘点缺少的前提条件' },
  { id: 'untested_scope_stated', act: 'verify' as const, question: '写明未测范围' },
];

/** Rewrites the seeded policy BEFORE the Owner's digest is taken, so the digest still verifies. */
export function rewriteTurnEndPushbackPolicy(content: Record<string, unknown>): Record<string, unknown> {
  const policy = content.rulePolicy as Record<string, unknown>;
  const obligation = policy.obligation as Record<string, unknown>;
  return {
    ...content,
    factCatalogVersion: 3,
    rulePolicy: {
      ...policy,
      appliesTo: ['turn_end'],
      trigger: { fact: 'turn.hasWrites' },
      obligation: { ...obligation, acts: ['verify'], customChecks: TURN_END_CHECKS, freshAfter: 'session.lastWriteAt', scope: { enforce: false } },
      suggestedEnforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 },
      extraExemptPrefixes: ['memory/'],
      tests: [
        { id: 'source-1', origin: 'source', description: 'source', facts: { 'turn.hasWrites': true }, expect: 'trigger' },
        { id: 'pos-1', origin: 'positive', description: 'positive 1', facts: { 'turn.hasWrites': true }, expect: 'trigger' },
        { id: 'pos-2', origin: 'positive', description: 'positive 2', facts: { 'turn.hasWrites': true }, expect: 'trigger' },
        { id: 'neg-1', origin: 'negative', description: 'negative 1', facts: { 'turn.hasWrites': false }, expect: 'no_trigger' },
        { id: 'neg-2', origin: 'negative', description: 'negative 2', facts: { 'turn.hasWrites': false }, expect: 'no_trigger' },
      ],
    },
  };
}

/** Arms `rule-turn-end` as a live, shadow or challenger rule approved with the pushback level. */
export function seedTurnEndPushbackPolicy(workspace: Workspace, action: SeedAction) {
  return seedPolicy(workspace.connection, {
    ruleId: 'rule-turn-end',
    action,
    enforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 },
    rewriteContent: rewriteTurnEndPushbackPolicy,
  });
}
