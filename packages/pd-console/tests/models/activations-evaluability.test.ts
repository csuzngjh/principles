/**
 * Spec rule-policy-continue-observing-enforcement, task 5.1 (Requirements 3.1, 3.3):
 * the Console activation record carries `evaluability` for RulePolicy code_tool_hook activations only,
 * computed with the gate's own verdict (evaluateRuleActivation). reasonCode is the text before the first ':'.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { ActivationsConsoleModel } from '../../src/server/models/ActivationsConsoleModel.js';
import { closeServices, handleRequest, initServices } from '../../src/server/index.js';
import {
  seedApprovedRulePolicyShadow, seedArtifact, seedBareActivation, withWritableDb, SEED_NOW,
} from '../helpers/evaluability-seed.js';

const ACTIVATION_ID = 'act-evaluability';
const ARTIFACT_ID = 'pi-art-evaluability';
let workspaceDir = '';

async function evaluabilityOf(activationId: string): Promise<unknown> {
  const model = new ActivationsConsoleModel(workspaceDir);
  try {
    const response = await model.getActivations();
    const record = response.activations.find(a => a.activationId === activationId);
    expect(record, `activation ${activationId} listed`).toBeDefined();
    return record ? ('evaluability' in record ? record.evaluability : 'FIELD_OMITTED') : undefined;
  } finally {
    model.dispose();
  }
}

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-evaluability-model-'));
});
afterEach(async () => {
  await closeServices();
  fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('ActivationsConsoleModel evaluability (task 5.1)', () => {
  it('RulePolicy shadow activation with valid enforcement is evaluable', async () => {
    await seedApprovedRulePolicyShadow(workspaceDir, ACTIVATION_ID, ARTIFACT_ID);
    expect(await evaluabilityOf(ACTIVATION_ID)).toEqual({ evaluable: true });
  });

  it('a legacy NULL-enforcement latest decision reports enforcement_missing (code only, no prose)', async () => {
    await seedApprovedRulePolicyShadow(workspaceDir, ACTIVATION_ID, ARTIFACT_ID);
    await withWritableDb(workspaceDir, (db) => {
      const approved = db.prepare('SELECT artifact_digest FROM activation_decisions WHERE activation_id = ?').get(ACTIVATION_ID) as { artifact_digest: string };
      db.prepare(`INSERT INTO activation_decisions
        (decision_id, idempotency_key, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json, decision,
         principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at)
        VALUES ('dec-legacy-null', 'dec-legacy-null-key', 'activation', ?, ?, ?, NULL, 'continue_observing',
         'configured_owner', 'owner-evaluability-test', 'local_owner_session', 'credential-evaluability-test', 'collect_more_evidence', '2026-12-10T00:00:00.000Z')`)
        .run(ACTIVATION_ID, ARTIFACT_ID, approved.artifact_digest);
    });
    expect(await evaluabilityOf(ACTIVATION_ID)).toEqual({ evaluable: false, reasonCode: 'enforcement_missing' });
  });

  it('a tampered artifact reports artifact_digest_mismatch', async () => {
    await seedApprovedRulePolicyShadow(workspaceDir, ACTIVATION_ID, ARTIFACT_ID);
    await withWritableDb(workspaceDir, (db) => {
      const row = db.prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?').get(ARTIFACT_ID) as { content_json: string };
      const tampered = JSON.stringify({ ...JSON.parse(row.content_json) as object, tamperedAfterApproval: true });
      db.prepare('UPDATE pi_artifacts SET content_json = ? WHERE artifact_id = ?').run(tampered, ARTIFACT_ID);
    });
    expect(await evaluabilityOf(ACTIVATION_ID)).toEqual({ evaluable: false, reasonCode: 'artifact_digest_mismatch' });
  });

  it('a RulePolicy activation with no approved digest reports policy_digest_unbound', async () => {
    await seedArtifact(workspaceDir, ARTIFACT_ID, (await import('../helpers/policy-artifact.js')).validPolicyArtifact());
    await seedBareActivation(workspaceDir, { activationId: ACTIVATION_ID, artifactId: ARTIFACT_ID, channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate' });
    expect(await evaluabilityOf(ACTIVATION_ID)).toEqual({ evaluable: false, reasonCode: 'policy_digest_unbound' });
  });

  it('a non-RulePolicy code_tool_hook activation omits the field', async () => {
    await seedArtifact(workspaceDir, ARTIFACT_ID, { kind: 'legacy-hook', body: 'not a rulePolicy artifact' });
    await seedBareActivation(workspaceDir, { activationId: ACTIVATION_ID, artifactId: ARTIFACT_ID, channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate' });
    expect(await evaluabilityOf(ACTIVATION_ID)).toBe('FIELD_OMITTED');
  });

  it('a prompt-channel activation omits the field', async () => {
    await seedArtifact(workspaceDir, ARTIFACT_ID, { text: 'prompt body' });
    await seedBareActivation(workspaceDir, { activationId: ACTIVATION_ID, artifactId: ARTIFACT_ID, channel: 'prompt', action: 'prompt_activate' });
    expect(await evaluabilityOf(ACTIVATION_ID)).toBe('FIELD_OMITTED');
  });

  it('a deactivated RulePolicy activation omits the field (nothing to warn about)', async () => {
    await seedApprovedRulePolicyShadow(workspaceDir, ACTIVATION_ID, ARTIFACT_ID);
    await withWritableDb(workspaceDir, (db) => {
      db.prepare('UPDATE activations SET deactivated_at = ? WHERE activation_id = ?').run(SEED_NOW, ACTIVATION_ID);
    });
    expect(await evaluabilityOf(ACTIVATION_ID)).toBe('FIELD_OMITTED');
  });

  it('GET /api/activations carries evaluability unchanged', async () => {
    await seedApprovedRulePolicyShadow(workspaceDir, ACTIVATION_ID, ARTIFACT_ID);
    const services = await initServices(workspaceDir);
    const server = http.createServer(handleRequest(services));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no server address');
      const response = await fetch(`http://127.0.0.1:${address.port}/api/activations`);
      const body: unknown = await response.json();
      expect(response.status).toBe(200);
      const activations = (body as { data: { activations: { activationId: string; evaluability?: unknown }[] } }).data.activations;
      expect(activations.find(a => a.activationId === ACTIVATION_ID)?.evaluability).toEqual({ evaluable: true });
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    }
  });
});
