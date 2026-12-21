/**
 * Task 2.4 — Feature: rule-policy-continue-observing-enforcement, Property 1: 继续观察不改变有效执行方式
 * Validates: Requirements 1.1, 1.2, 1.3, 1.6, 4.2
 *
 * Real SQLite (fresh workspace per run), the real core writer (SqliteActivationSafetyStore.recordOwnerDecision),
 * the production evaluability check (evaluateRuleActivation) and the production loader (parseActivePolicy)
 * reading through the single latest-decision selector.
 *
 * Model: effective enforcement = enforcement of the latest step that supplied one, else E0.
 * Step (c) writes the legacy bad shape (NULL enforcement, newest row) through the raw writer. While it is the
 * newest row the activation is NOT evaluable (enforcement_missing); the next (a)/(b) step must restore
 * evaluability with the model value, proving inheritance skips NULL rows.
 * recover_to_shadow is out of scope here (needs an isolated live activation).
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { SqliteActivationSafetyStore, computeArtifactDigest, mapPiArtifactRow, type PiArtifactRow } from '@principles/core/runtime';
import { validatePolicyEnforcement, type PolicyEnforcement } from '@principles/core/runtime/internalization/rule-policy-gate';
import { LATEST_APPROVED_DIGEST_DECISION_ROWID_SQL } from '../src/rule-decision-selector.js';
import { evaluateRuleActivation } from '../src/rule-activation-evaluability.js';
import { isPolicyArtifactContent, parseActivePolicy } from '../src/rule-policy-active.js';
import { createWorkspace, removeWorkspace, seedPolicy, type Workspace } from './helpers/rule-policy-gate-fixture.js';

// Valid-enforcement space derived from the real validator: the allowed `start` values are read from its own
// rejection message, and the numeric ranges are a superset filtered by validatePolicyEnforcement itself.
function allowedStarts(): string[] {
  const probe = validatePolicyEnforcement({ start: '__probe__', escalateAfterReminders: null, waiverQuota: 0 });
  if (probe.ok) throw new Error('validator accepted the probe start');
  const message = probe.errors.map((e) => e.message).find((m) => m.includes('must be one of:'));
  if (message === undefined) throw new Error(`cannot derive allowed starts from: ${JSON.stringify(probe.errors)}`);
  return message.slice(message.indexOf('must be one of:') + 'must be one of:'.length).split(',').map((s) => s.trim()).filter((s) => s.length > 0);
}

const validEnforcement: fc.Arbitrary<PolicyEnforcement> = fc
  .record({
    start: fc.constantFrom(...allowedStarts()),
    escalateAfterReminders: fc.option(fc.integer({ min: -1, max: 8 }), { nil: null }),
    waiverQuota: fc.integer({ min: -1, max: 6 }),
  })
  .filter((candidate) => validatePolicyEnforcement(candidate).ok)
  .map((candidate) => {
    const checked = validatePolicyEnforcement(candidate);
    if (!checked.ok) throw new Error('unreachable: filtered to valid');
    return checked.enforcement;
  });

type Step =
  | { kind: 'inherit' }
  | { kind: 'explicit'; enforcement: PolicyEnforcement }
  | { kind: 'legacyNull' };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.constant<Step>({ kind: 'inherit' }),
  validEnforcement.map<Step>((enforcement) => ({ kind: 'explicit', enforcement })),
  fc.constant<Step>({ kind: 'legacyNull' }),
);

function effectiveEnforcement(workspace: Workspace, activationId: string, artifactId: string): unknown {
  const row = workspace.connection.getDb().prepare(`
    SELECT p.content_json, p.source_rule_id, d.enforcement_json
    FROM activations a JOIN pi_artifacts p ON a.artifact_id = p.artifact_id
    LEFT JOIN activation_decisions d ON d.rowid = (${LATEST_APPROVED_DIGEST_DECISION_ROWID_SQL})
    WHERE a.activation_id = ? AND a.artifact_id = ?
  `).get(activationId, artifactId) as { content_json: string; source_rule_id: string | null; enforcement_json: string | null };
  const content: unknown = JSON.parse(row.content_json);
  if (!isPolicyArtifactContent(content)) throw new Error('fixture artifact is not a policy');
  const parsed = parseActivePolicy({ activationId, artifactId, sourceRuleId: row.source_rule_id, mode: 'shadow' }, content, row.enforcement_json);
  if (!parsed.ok) throw new Error(`policy not loadable: ${parsed.fault.reason}`);
  return parsed.active.enforcement;
}

function at(n: number): string {
  return `2026-12-06T00:00:00.${String(n).padStart(3, '0')}Z`;
}

async function runSequence(initial: PolicyEnforcement, steps: readonly Step[]): Promise<void> {
  const workspace = createWorkspace();
  try {
    const { artifactId, activationId } = await seedPolicy(workspace.connection, { ruleId: 'rule-prop', action: 'code_tool_hook_shadow_activate', enforcement: initial });
    const db = workspace.connection.getDb();
    const artifactRow: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(artifactId);
    const digest = computeArtifactDigest(mapPiArtifactRow(artifactRow as PiArtifactRow));
    const store = new SqliteActivationSafetyStore(workspace.connection);

    expect(evaluateRuleActivation(db, activationId, artifactId)).toEqual({ evaluable: true });
    expect(effectiveEnforcement(workspace, activationId, artifactId)).toEqual(initial);

    let expected: PolicyEnforcement = initial;
    for (const [index, current] of steps.entries()) {
      const n = index + 1;
      const decisionId = `decision-step-${n}`;
      if (current.kind === 'legacyNull') {
        db.prepare(`
          INSERT INTO activation_decisions (
            decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
            decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
          ) VALUES (?, 'activation', ?, ?, ?, NULL, 'continue_observing', 'configured_owner', 'owner-test', 'console_token', 'cred-test', 'legacy_null_row', ?)
        `).run(decisionId, activationId, artifactId, digest, at(n));
        const verdict = evaluateRuleActivation(db, activationId, artifactId);
        expect(verdict.evaluable, `step ${n}: a NULL newest row must not be evaluable`).toBe(false);
        continue;
      }
      await store.recordOwnerDecision({
        decisionId,
        subject: { kind: 'activation', activationId, artifactId, artifactDigest: digest },
        decision: 'continue_observing', principal: { kind: 'configured_owner', ownerId: 'owner-test' },
        authentication: { method: 'console_token', credentialId: 'cred-test' },
        reasonCode: 'continue-observing', note: null, evidenceSnapshotId: null, decidedAt: at(n),
        ...(current.kind === 'explicit' ? { enforcement: current.enforcement } : {}),
      }, `key-step-${n}`);
      if (current.kind === 'explicit') expected = current.enforcement;

      const written = db.prepare('SELECT enforcement_json FROM activation_decisions WHERE decision_id = ?').get(decisionId) as { enforcement_json: string | null } | undefined;
      expect(written?.enforcement_json, `step ${n}: written row must carry enforcement_json`).not.toBeNull();
      expect(written?.enforcement_json).toBeDefined();
      expect(evaluateRuleActivation(db, activationId, artifactId), `step ${n}: must be evaluable`).toEqual({ evaluable: true });
      expect(effectiveEnforcement(workspace, activationId, artifactId), `step ${n}: effective enforcement`).toEqual(expected);
    }
  } finally {
    removeWorkspace(workspace);
  }
}

describe('Feature: rule-policy-continue-observing-enforcement, Property 1: 继续观察不改变有效执行方式', () => {
  it('continue_observing never changes the effective enforcement unless it supplies one (Validates: Requirements 1.1, 1.2, 1.3, 1.6, 4.2)', async () => {
    await fc.assert(
      fc.asyncProperty(validEnforcement, fc.array(step, { minLength: 0, maxLength: 8 }), async (initial, steps) => {
        await runSequence(initial, steps);
      }),
      { numRuns: 100 },
    );
  }, 300_000);
});
