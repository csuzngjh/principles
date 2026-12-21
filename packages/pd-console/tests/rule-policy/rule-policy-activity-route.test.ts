/**
 * Task 3.6 (rule-policy-owner-visibility): GET /api/rule-policy/activity through the
 * real route handler over real HTTP, with a real SQLite workspace for the success case.
 * Requirements: 1.12 (read-only), 1.13 (non-GET -> 405, model failure -> 500 + nextAction).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SqliteActivationStateStore,
  SqliteConnection,
  computeArtifactDigest,
  mapPiArtifactRow,
  type PiArtifactRow,
} from '@principles/core/runtime';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { RulePolicyConsoleModel } from '../../src/server/models/RulePolicyConsoleModel.js';
import { handleRulePolicyRoute } from '../../src/server/routes/rule-policy.js';
import { validPolicyArtifact } from '../helpers/policy-artifact.js';

const RULE_ID = 'rule-route-live';

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected an object');
  return Object.fromEntries(Object.entries(value));
}

function emptyWorkspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'pd-rule-activity-route-'));
  mkdirSync(path.join(dir, '.pd'), { recursive: true });
  writeFileSync(path.join(dir, '.pd', 'config.yaml'), [
    'version: 1',
    'workspace:',
    `  default: ${dir.replaceAll(path.sep, '/')}`,
    '  strictness: medium',
    'features: {}',
    '',
  ].join('\n'), 'utf8');
  return dir;
}

/** One live activation (artifact + activation + Owner decision with enforcement) and one in-window ledger row. */
async function seededWorkspace(): Promise<string> {
  const dir = emptyWorkspace();
  const project = path.join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const connection = new SqliteConnection({ workspaceDir: dir });
  connection.getDb();
  try {
    const artifactId = `art-${RULE_ID}`;
    const activationId = `act-${RULE_ID}`;
    const base = validPolicyArtifact();
    const rulePolicy = asRecord(base.rulePolicy);
    const obligation = asRecord(rulePolicy.obligation);
    const content = {
      ...base,
      ruleId: RULE_ID,
      ruleLineageId: `lineage-${RULE_ID}`,
      meta: { ruleId: RULE_ID, versionSequence: 1, ruleLineageId: `lineage-${RULE_ID}` },
      rulePolicy: { ...rulePolicy, obligation: { ...obligation, label: 'Investigate before the live write' } },
    };
    const row: PiArtifactRow = {
      artifact_id: artifactId,
      artifact_kind: 'rule',
      source_task_id: `task-${artifactId}`,
      source_principle_id: 'P-HAND-1',
      source_rule_id: RULE_ID,
      lineage_artifact_ids: '[]',
      validation_status: 'validated',
      content_json: JSON.stringify(content),
      created_at: '2026-12-05T00:00:00.000Z',
      updated_at: '2026-12-05T00:00:00.000Z',
    };
    connection.getDb().prepare(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
    await new SqliteActivationStateStore(connection).recordActivation({
      activationId,
      idempotencyKey: `${artifactId}::code_tool_hook`,
      artifactId,
      channel: 'code_tool_hook',
      action: 'code_tool_hook_live_activate',
      targetRef: `impl://${RULE_ID}`,
      activatedAt: new Date().toISOString(),
      deactivatedAt: null,
    });
    const digest = computeArtifactDigest(mapPiArtifactRow(row));
    connection.getDb().prepare(`
      INSERT INTO activation_decisions (
        decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
        decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
      ) VALUES (?, 'activation', ?, ?, ?, ?, 'promote_live', 'configured_owner', 'owner-test', 'console_token', 'cred-test', 'test_policy_gate', ?)
    `).run(`dec-${activationId}`, activationId, artifactId, digest,
      JSON.stringify({ start: 'remind', escalateAfterReminders: null, waiverQuota: 1 }), '2026-12-05T00:00:01.000Z');
    new SqliteDecisionLedgerStore(connection).recordApplicable({
      ruleId: RULE_ID,
      ruleLineageId: `lineage-${RULE_ID}`,
      artifactId,
      activationId,
      mode: 'live',
      hostKind: 'codex',
      projectWorkspacePath: project,
      hostSessionId: 'sess-route-1',
      toolCallId: 'call-route-1',
      exprResult: 'true',
      conclusion: 'remind',
      missing: { acts: ['investigate'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] },
      facts: { 'action.kind': 'write', 'action.targets': [path.join(project, 'report.ts')] },
      advisoryDelivered: true,
    }, new Date(Date.now() - 60 * 60 * 1000));
  } finally {
    connection.close();
  }
  return dir;
}

interface Result { readonly status: number; readonly json: Record<string, unknown> }

async function invoke(dir: string, route: string, method: string): Promise<Result> {
  const server: Server = createServer((req, res) => {
    void handleRulePolicyRoute(req, res, { workspaceDir: dir, subPath: route, ownerActor: null });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}${route}`, { method });
    return { status: response.status, json: await response.json() as Record<string, unknown> };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/rule-policy/activity route boundary', () => {
  it('Req 1.12: returns the activity summary shape for a real seeded workspace, without an Owner actor', async () => {
    const dir = await seededWorkspace();
    const result = await invoke(dir, '/activity', 'GET');
    expect(result.status).toBe(200);
    expect(result.json.success).toBe(true);
    const data = asRecord(result.json.data);
    expect(typeof data.generatedAt).toBe('string');
    expect(Number.isNaN(Date.parse(String(data.generatedAt)))).toBe(false);
    expect(data.windowDays).toBe(7);
    expect(Array.isArray(data.entries)).toBe(true);
    expect(Array.isArray(data.unavailable)).toBe(true);
    const entries = data.entries as unknown[];
    expect(entries.length).toBeGreaterThanOrEqual(1);
    const entry = asRecord(entries[0]);
    expect(entry.ruleId).toBe(RULE_ID);
    expect(entry.runningState).toBeDefined();
    expect(asRecord(entry.runningState).state).toBe('running');
    const activity = asRecord(entry.activity);
    expect(activity.status).toBe('ok');
    expect(activity.checkedCount).toBe(1);
    expect(asRecord(activity.digest).latestAt).toEqual(expect.any(String));
  });

  it('Req 1.12: a workspace without state.db yields 200 with no entries and one unavailable item', async () => {
    const result = await invoke(emptyWorkspace(), '/activity', 'GET');
    expect(result.status).toBe(200);
    expect(result.json.success).toBe(true);
    const data = asRecord(result.json.data);
    expect(data.entries).toEqual([]);
    const unavailable = data.unavailable as unknown[];
    expect(unavailable).toHaveLength(1);
    const item = asRecord(unavailable[0]);
    expect(item.reason).toBe('state.db missing');
    expect(typeof item.nextAction).toBe('string');
    expect((item.nextAction as string).length).toBeGreaterThan(0);
  });

  it.each(['POST', 'PUT', 'DELETE'])('Req 1.13: %s /activity returns 405 and writes nothing', async (method) => {
    const dir = await seededWorkspace();
    const dbPath = path.join(dir, '.pd', 'state.db');
    const bytesBefore = readFileSync(dbPath);
    const mtimeBefore = statSync(dbPath).mtimeMs;
    const result = await invoke(dir, '/activity', method);
    expect(result.status).toBe(405);
    expect(result.json.success).toBe(false);
    expect(result.json.error).toBe('method_not_allowed');
    expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
    expect(statSync(dbPath).mtimeMs).toBe(mtimeBefore);
  });

  it('Req 1.13: a model failure returns 500 rule_activity_summary_failed with nextAction and a structured log line', async () => {
    const dir = emptyWorkspace();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(RulePolicyConsoleModel.prototype, 'getActivitySummary').mockImplementation(() => {
      throw new Error('boom: secret internal detail');
    });
    const result = await invoke(dir, '/activity', 'GET');
    expect(result.status).toBe(500);
    expect(result.json.success).toBe(false);
    expect(result.json.error).toBe('rule_activity_summary_failed');
    expect(typeof result.json.nextAction).toBe('string');
    expect((result.json.nextAction as string).length).toBeGreaterThan(0);
    expect(JSON.stringify(result.json)).not.toContain('secret internal detail');
    const line = error.mock.calls.map((call) => String(call[0])).find((entry) => entry.startsWith('[rule-policy]'));
    expect(line).toBeTruthy();
    expect(line).toContain('rule_activity_summary_failed');
    expect(line).toContain('nextAction');
  });

  it('does not prefix-match an unknown sub-path such as /activity/extra', async () => {
    const result = await invoke(emptyWorkspace(), '/activity/extra', 'GET');
    expect(result.status).toBe(404);
    expect(result.json.error).toBe('not_found');
  });
});
