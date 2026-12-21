/**
 * Spec rule-policy-continue-observing-enforcement, task 5.3 (Requirements 3.1, 3.3): the model payload
 * carries `evaluability` for BOTH shadow and live RulePolicy activations, omits it elsewhere, and evaluates
 * each eligible activation exactly once per request (no repeated heavy work). The real evaluateRuleActivation
 * runs; it is only wrapped to count calls.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const calls = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('@principles/host-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@principles/host-runtime')>();
  return {
    ...actual,
    evaluateRuleActivation: (db: never, activationId: string, artifactId: string) => {
      calls.ids.push(activationId);
      return actual.evaluateRuleActivation(db, activationId, artifactId);
    },
  };
});
import { ActivationsConsoleModel } from '../../src/server/models/ActivationsConsoleModel.js';
import {
  seedApprovedRulePolicyShadow, seedArtifact, seedBareActivation, withWritableDb, SEED_NOW,
} from '../helpers/evaluability-seed.js';

let workspaceDir = '';
async function listed() {
  const model = new ActivationsConsoleModel(workspaceDir);
  try {
    return (await model.getActivations()).activations;
  } finally {
    model.dispose();
  }
}
async function makeLive(activationId: string): Promise<void> {
  await withWritableDb(workspaceDir, (db) => {
    db.prepare("UPDATE activations SET action = 'code_tool_hook_live_activate', promoted_at = ? WHERE activation_id = ?").run(SEED_NOW, activationId);
  });
}
async function nullLatestDecision(activationId: string, artifactId: string): Promise<void> {
  await withWritableDb(workspaceDir, (db) => {
    const approved = db.prepare('SELECT artifact_digest FROM activation_decisions WHERE activation_id = ?').get(activationId) as { artifact_digest: string };
    db.prepare(`INSERT INTO activation_decisions
      (decision_id, idempotency_key, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json, decision,
       principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at)
      VALUES (?, ?, 'activation', ?, ?, ?, NULL, 'continue_observing',
       'configured_owner', 'owner-evaluability-test', 'local_owner_session', 'credential-evaluability-test', 'collect_more_evidence', '2026-12-10T00:00:00.000Z')`)
      .run(`dec-null-${activationId}`, `dec-null-key-${activationId}`, activationId, artifactId, approved.artifact_digest);
  });
}
beforeEach(() => {
  calls.ids.length = 0;
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-evaluability-coverage-'));
});
afterEach(() => {
  fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('ActivationsConsoleModel evaluability coverage (task 5.3)', () => {
  it('computes evaluability for a LIVE RulePolicy activation (true, and enforcement_missing for a NULL latest decision)', async () => {
    await seedApprovedRulePolicyShadow(workspaceDir, 'act-live-ok', 'pi-art-live-ok');
    await seedApprovedRulePolicyShadow(workspaceDir, 'act-live-null', 'pi-art-live-null');
    await makeLive('act-live-ok');
    await makeLive('act-live-null');
    await nullLatestDecision('act-live-null', 'pi-art-live-null');
    const byId = new Map((await listed()).map(a => [a.activationId, a]));
    expect(byId.get('act-live-ok')).toMatchObject({ action: 'code_tool_hook_live_activate', evaluability: { evaluable: true } });
    expect(byId.get('act-live-null')).toMatchObject({
      action: 'code_tool_hook_live_activate', evaluability: { evaluable: false, reasonCode: 'enforcement_missing' },
    });
  });

  it('computes it for a shadow RulePolicy activation as well (same verdict source)', async () => {
    await seedApprovedRulePolicyShadow(workspaceDir, 'act-shadow-null', 'pi-art-shadow-null');
    await nullLatestDecision('act-shadow-null', 'pi-art-shadow-null');
    const record = (await listed()).find(a => a.activationId === 'act-shadow-null');
    expect(record).toMatchObject({ action: 'code_tool_hook_shadow_activate', evaluability: { evaluable: false, reasonCode: 'enforcement_missing' } });
  });

  it('evaluates each eligible activation exactly once per request; ineligible ones are never evaluated', async () => {
    await seedApprovedRulePolicyShadow(workspaceDir, 'act-s1', 'pi-art-s1');
    await seedApprovedRulePolicyShadow(workspaceDir, 'act-s2', 'pi-art-s2');
    await seedApprovedRulePolicyShadow(workspaceDir, 'act-s3', 'pi-art-s3');
    await seedApprovedRulePolicyShadow(workspaceDir, 'act-l1', 'pi-art-l1');
    await makeLive('act-l1');
    await seedApprovedRulePolicyShadow(workspaceDir, 'act-dead', 'pi-art-dead');
    await withWritableDb(workspaceDir, (db) => {
      db.prepare('UPDATE activations SET deactivated_at = ? WHERE activation_id = ?').run(SEED_NOW, 'act-dead');
    });
    await seedArtifact(workspaceDir, 'pi-art-legacy', { kind: 'legacy-hook' });
    await seedBareActivation(workspaceDir, { activationId: 'act-legacy', artifactId: 'pi-art-legacy', channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate' });
    await seedArtifact(workspaceDir, 'pi-art-prompt', { text: 'prompt body' });
    await seedBareActivation(workspaceDir, { activationId: 'act-prompt', artifactId: 'pi-art-prompt', channel: 'prompt', action: 'prompt_activate' });

    calls.ids.length = 0;
    const activations = await listed();
    expect(activations).toHaveLength(7);
    expect([...calls.ids].sort()).toEqual(['act-l1', 'act-s1', 'act-s2', 'act-s3']);
    for (const id of ['act-dead', 'act-legacy', 'act-prompt']) {
      expect(activations.find(a => a.activationId === id)).not.toHaveProperty('evaluability');
    }
  });
});
