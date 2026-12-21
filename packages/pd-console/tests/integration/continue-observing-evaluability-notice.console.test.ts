/**
 * Spec rule-policy-continue-observing-enforcement, task 5.3 end to end (Requirements 3.1, 3.2, 1.1):
 * a RulePolicy shadow whose latest decision has NULL enforcement is served by the REAL GET /api/activations
 * (real route, real model), run through the REAL UI validator and notice projection, and reads as
 * not_running/enforcement_missing. After the REAL POST continue-observing it reads as no notice.
 * This ties the Owner-visible notice to the write-side fix.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { closeServices, handleRequest, initServices } from '../../src/server/index.js';
import { projectEvaluabilityNotice, type EvaluabilityNotice } from '../../src/ui/pages/activation/activation-evaluability-notice.js';
import { validateActivations } from '../../src/ui/utils/validators.js';
import { seedApprovedRulePolicyShadow, withWritableDb } from '../helpers/evaluability-seed.js';

const ACTIVATION_ID = 'act-e2e-notice';
const ARTIFACT_ID = 'pi-art-e2e-notice';
let workspaceDir = '';
let priorOwnerId: string | undefined;
let priorCredentialId: string | undefined;

async function withServer<T>(run: (base: string) => Promise<T>): Promise<T> {
  const services = await initServices(workspaceDir);
  const server = http.createServer(handleRequest(services));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no server address');
    return await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  }
}
async function noticeFromRoute(base: string): Promise<EvaluabilityNotice> {
  const response = await fetch(`${base}/api/activations`);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { data: unknown };
  const parsed = validateActivations(body.data);
  const record = parsed?.activations.find(a => a.activationId === ACTIVATION_ID);
  expect(record, 'activation survives the validator').toBeDefined();
  return projectEvaluabilityNotice(record?.evaluability, record?.action);
}

beforeEach(async () => {
  priorOwnerId = process.env.PD_OWNER_ID;
  priorCredentialId = process.env.PD_OWNER_CREDENTIAL_ID;
  process.env.PD_OWNER_ID = 'owner-evaluability-test';
  process.env.PD_OWNER_CREDENTIAL_ID = 'credential-evaluability-test';
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-continue-notice-e2e-'));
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
});
afterEach(async () => {
  if (priorOwnerId === undefined) delete process.env.PD_OWNER_ID; else process.env.PD_OWNER_ID = priorOwnerId;
  if (priorCredentialId === undefined) delete process.env.PD_OWNER_CREDENTIAL_ID; else process.env.PD_OWNER_CREDENTIAL_ID = priorCredentialId;
  await closeServices();
  fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('notice projection of the real GET /api/activations around a real continue-observing', () => {
  it('shows not_running/enforcement_missing for a NULL-enforcement latest decision, and nothing after continue-observing', async () => {
    await withServer(async (base) => {
      const before = await noticeFromRoute(base);
      expect(before).toMatchObject({
        kind: 'not_running',
        reasonKey: 'pages.activation.evaluability.reason.enforcementMissing',
        nextActionKey: 'pages.activation.evaluability.next.enforcementMissing',
      });
      const post = await fetch(`${base}/api/activations/${ACTIVATION_ID}/continue-observing`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: 'continue-e2e-notice-1', reasonCode: 'collect_more_evidence' }),
      });
      expect(post.status, await post.text()).toBe(200);
      expect(await noticeFromRoute(base)).toEqual({ kind: 'none' });
    });
  });
});
