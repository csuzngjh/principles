/**
 * Shadow approval digest binding at the CLI level (no mocks, real SQLite).
 *
 * `pd runtime activation approve` on a RulePolicy approval must end with the
 * Owner's digest-binding decision row and an evaluable rule, and refuse
 * BEFORE any write when no Owner identity exists. `pd activation list --json`
 * reports `evaluable` / `reason` from the same verdict source the gate uses.
 * No decision row is seeded anywhere in this file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  RuntimeStateManager,
  SqliteApprovalQueueStore,
} from '@principles/core/runtime';
import { saveHostToolDeclaration } from '@principles/host-runtime';
import { handleActivationApprove, handleRuntimeActivationList } from '../../src/commands/runtime-activation.js';
import { validPolicyArtifact } from '../helpers/policy-artifact.js';
import { seedScribeIdentityLineage } from '../helpers/candidate-identity-fixture.js';

const PRINCIPLE_ID = 'a1100000-0000-4000-8000-000000000099';
const NOW = '2026-12-12T00:00:00.000Z';
const ARTIFACT_ID = 'pi-art-cli-shadow-owner';

let workspace = '';
let stdout: string[] = [];
let savedExitCode: typeof process.exitCode;
const savedEnv: Record<string, string | undefined> = {};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function seedApproval(): Promise<string> {
  const manager = new RuntimeStateManager({ workspaceDir: workspace });
  await manager.initialize();
  try {
    // Real ledger principle + candidate/dreamer lineage, so the activation identity gate passes for real.
    await seedScribeIdentityLineage(manager, workspace, 'cand-cli-shadow', PRINCIPLE_ID, 'scribe-cli-lineage', 'pi-art-scribe-cli-lineage');
    await manager.piArtifactStore.upsertArtifact({
      artifactId: ARTIFACT_ID, artifactKind: 'rule', sourceTaskId: 'scribe-cli-shadow-owner',
      sourcePrincipleId: PRINCIPLE_ID, sourceRuleId: 'rule-policy-console',
      lineageArtifactIds: ['pi-art-dreamer-cand-cli-shadow'], validationStatus: 'validated', contentJson: JSON.stringify(validPolicyArtifact()),
      createdAt: NOW, updatedAt: NOW,
    });
    const approval = await new SqliteApprovalQueueStore(manager.connection).enqueue({
      artifactId: ARTIFACT_ID, channel: 'code_tool_hook', riskLevel: 'high', confidence: 0.9,
      summary: 'Activate the RulePolicy in shadow.', triggerReason: 'CLI shadow owner binding regression',
    }, NOW);
    return approval.approvalId;
  } finally {
    await manager.close();
  }
}

function withDb<T>(fn: (db: ReturnType<RuntimeStateManager['connection']['getDb']>) => T): Promise<T> {
  const manager = new RuntimeStateManager({ workspaceDir: workspace, bootstrapIfMissing: false });
  return manager.initialize().then(async () => {
    try { return fn(manager.connection.getDb()); } finally { await manager.close(); }
  });
}

async function listHook(): Promise<Record<string, unknown>> {
  stdout = [];
  await handleRuntimeActivationList({ workspace, channel: 'code_tool_hook', json: true });
  const parsed: unknown = JSON.parse(stdout.join('\n'));
  if (!isRecord(parsed) || !Array.isArray(parsed.activations) || !isRecord(parsed.activations[0])) {
    throw new Error(`unexpected list output: ${stdout.join('\n')}`);
  }
  return parsed.activations[0];
}

function lastJson(): Record<string, unknown> {
  const parsed: unknown = JSON.parse(stdout[stdout.length - 1] ?? 'null');
  if (!isRecord(parsed)) throw new Error(`unexpected output: ${stdout.join('\n')}`);
  return parsed;
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cli-shadow-owner-'));
  stdout = [];
  savedExitCode = process.exitCode;
  for (const key of ['PD_OWNER_ID', 'PD_OWNER_CREDENTIAL_ID']) savedEnv[key] = process.env[key];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const declared = saveHostToolDeclaration(workspace, {
    version: 1, hostKind: 'openclaw',
    mappings: [{ rawToolName: 'exec', canonicalKind: 'execute' }, { rawToolName: 'write', canonicalKind: 'write' }, { rawToolName: 'edit', canonicalKind: 'write' }],
    declaredAt: NOW,
  });
  if (!declared.ok) throw new Error(`host declaration save failed: ${declared.reason}`);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = savedExitCode;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('pd runtime activation approve (RulePolicy → shadow) writes the Owner digest binding', () => {
  it('registered Owner: approval ends with a continue_observing decision row and `pd activation list` reports evaluable', async () => {
    process.env.PD_OWNER_ID = 'owner-cli-test';
    process.env.PD_OWNER_CREDENTIAL_ID = 'credential-cli-test';
    const approvalId = await seedApproval();

    await handleActivationApprove({ workspace, approvalId, json: true });
    expect(lastJson(), stdout.join('\n')).toMatchObject({ ok: true });

    const rows = await withDb((db) => db.prepare(
      'SELECT decision, principal_kind, owner_id, credential_id, authentication_method, reason_code, artifact_digest, enforcement_json FROM activation_decisions',
    ).all());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      decision: 'continue_observing', principal_kind: 'configured_owner', owner_id: 'owner-cli-test',
      credential_id: 'credential-cli-test', authentication_method: 'cli_owner_credential', reason_code: 'initial_shadow_approval',
    });
    expect(String(Reflect.get(rows[0] as object, 'artifact_digest'))).toMatch(/^sha256:/);

    const entry = await listHook();
    expect(entry).toMatchObject({ channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate', evaluable: true });
    expect(Object.hasOwn(entry, 'reason')).toBe(false);
  });

  it('list reports evaluable=false with the gate reason: unbound (no decision row) and digest mismatch (content changed)', async () => {
    process.env.PD_OWNER_ID = 'owner-cli-test';
    process.env.PD_OWNER_CREDENTIAL_ID = 'credential-cli-test';
    const approvalId = await seedApproval();
    await handleActivationApprove({ workspace, approvalId, json: true });
    expect(await listHook()).toMatchObject({ evaluable: true });

    // Content changed after the Owner approved it.
    await withDb((db) => db.prepare(
      "UPDATE pi_artifacts SET content_json = json_replace(content_json, '$.rulePolicy.messages.why', 'tampered') WHERE artifact_id = ?",
    ).run(ARTIFACT_ID));
    expect(await listHook()).toMatchObject({ evaluable: false, reason: 'artifact_digest_mismatch' });

  });

  it('list reports evaluable=false / policy_digest_unbound for the legacy shape: a shadow activation created without any Owner decision row', async () => {
    await seedApproval();
    // Decision rows are immutable (trigger), so build the pre-fix shape directly:
    // an activation row written by the plain store path, no decision.
    await withDb((db) => db.prepare(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
      VALUES ('act-legacy-unbound', ?, ?, 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://rule-policy-console', ?, NULL, NULL)
    `).run(`${ARTIFACT_ID}::code_tool_hook`, ARTIFACT_ID, NOW));
    expect(await listHook()).toMatchObject({ activationId: 'act-legacy-unbound', evaluable: false, reason: 'policy_digest_unbound' });
  });

  it('no Owner identity: refused BEFORE any write (approval stays pending, no activation, no decision), structured reason + nextAction', async () => {
    delete process.env.PD_OWNER_ID;
    delete process.env.PD_OWNER_CREDENTIAL_ID;
    const approvalId = await seedApproval();

    await handleActivationApprove({ workspace, approvalId, json: true });

    expect(process.exitCode).toBe(1);
    const result = lastJson();
    expect(result).toMatchObject({ ok: false, approvalId });
    expect(String(result.reason)).toContain('owner_identity_required');
    expect(typeof result.nextAction).toBe('string');
    const state = await withDb((db) => ({
      approval: db.prepare('SELECT status FROM approvals WHERE approval_id = ?').get(approvalId),
      activations: db.prepare('SELECT COUNT(*) AS n FROM activations').get(),
      decisions: db.prepare('SELECT COUNT(*) AS n FROM activation_decisions').get(),
    }));
    expect(state).toEqual({ approval: { status: 'pending' }, activations: { n: 0 }, decisions: { n: 0 } });
  });
});
