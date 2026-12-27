import { writeLedgerFixture } from '../ledger-fixture.js';
import { seedCohort, expected } from '../../../principles-core/tests/fixtures/follow-up-fixture.js';
import { SqliteConnection } from '@principles/core/runtime';
import { parseFollowUp } from '../../src/ui/pages/principles/FollowUp.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SqliteDecisionLedgerStore, SqliteModeDeclarationStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { handleRulePolicyRoute } from '../../src/server/routes/rule-policy.js';

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'pd-rule-policy-route-'));
  mkdirSync(path.join(dir, '.pd'), { recursive: true });
  writeFileSync(path.join(dir, '.pd', 'config.yaml'), [
    'version: 1',
    'workspace:',
    `  default: ${dir.replaceAll(path.sep, '/')}`,
    '  strictness: medium',
    'runtimeProfiles:',
    '  openclaw.default:',
    '    type: openclaw',
    '    source: default',
    'internalAgents:',
    '  defaultRuntime: openclaw.default',
    '  agents:',
    '    diagnostician:',
    '      enabled: true',
    '    dreamer:',
    '      enabled: true',
    '    scribe:',
    '      enabled: true',
    'features: {}',
    '',
  ].join('\n'), 'utf8');
  return dir;
}

async function invoke(route: string, method: string, body?: unknown, rawBody = false, dir = workspace()): Promise<{ status: number; json: Record<string, unknown> }> {
  const server: Server = createServer((req, res) => {
    void handleRulePolicyRoute(req, res, { workspaceDir: dir, subPath: route.split("?")[0]!, ownerActor: null });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}${route}`, {
      method,
      ...(body === undefined ? {} : { body: rawBody ? String(body) : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    return { status: response.status, json: await response.json() as Record<string, unknown> };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('rule-policy production route boundary', () => {
  it('T19 reads independent synthetic opportunities through HTTP and the principle detail parser', async () => {
    const dir = workspace();
    const id = '11111111-1111-4111-8111-111111111111';
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    writeLedgerFixture(path.join(dir, '.state'), {
      _tree: { principles: { [id]: { id, status: 'active', version: 1, text: 'verify first', triggerPattern: 'delivery',
        action: 'verify', derivedFromPainIds: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } },
        rules: {}, implementations: {}, metrics: {}, lastUpdated: new Date().toISOString() },
    });
    const connection = new SqliteConnection({ workspaceDir: dir });
    connection.getDb();
    connection.close();
    try {
      seedCohort(dir, id);
      const route = '/follow-up?principleId=' + id;
      const result = await invoke(route, 'GET', undefined, false, dir);
      expect(result.json.data, JSON.stringify(result.json.data)).toMatchObject(expected);
      expect(parseFollowUp(result.json.data, id)).toMatchObject({ first: { yes: 1, n: 2 }, missed: { yes: 1, n: 1 } });
      expect(parseFollowUp(result.json.data, 'different')).toBeNull();
      expect((await invoke(route + '&workspaceDir=other', 'GET')).status).toBe(400);
    } finally { vi.unstubAllEnvs(); }
  });

  it('returns an honest unavailable overview when state.db is missing', async () => {
    const result = await invoke('/overview', 'GET');
    expect(result.status).toBe(200);
    expect(result.json.success).toBe(true);
    const data = result.json.data as Record<string, unknown>;
    expect(Array.isArray(data.unavailable)).toBe(true);
    expect(JSON.stringify(data.unavailable)).toContain('state.db missing');
    // The route must not hand the UI a zero-count summary it would render as "no declarations yet".
    expect(data.decisionBasisSummary).toBeNull();
  });

  it('exposes enriched V2 declaration DTO and 7-day decisionBasisSummary on /overview', async () => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    const connection = new SqliteConnection(dir);
    const now = new Date();
    new SqliteDecisionLedgerStore(connection).recordDecision({
      ruleId: 'policy_route_1', ruleLineageId: 'lineage-route', artifactId: 'artifact-route', activationId: 'activation-route',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-route', toolCallId: 'call-1',
      exprResult: 'true', conclusion: 'remind', missing: { acts: ['scope'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.tool': 'Write' }, advisoryDelivered: true,
    }, new Date(now.getTime() - 60_000));
    new SqliteModeDeclarationStore(connection).declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-route', now,
      crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
      declaration: {
        version: 2,
        situation: { class: 'routine', reason: 'route dto check' },
        mode: 'plan',
        acts: { scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] } },
        decisionBasis: { principles: [], rationale: 'Checking route DTO projection for V2 declaration.' },
      },
    });
    connection.close();

    const result = await invoke('/overview', 'GET', undefined, false, dir);
    expect(result.status).toBe(200);
    expect(result.json.success).toBe(true);
    const data = result.json.data as Record<string, unknown>;
    expect(data.decisionBasisSummary).toMatchObject({ totalDeclarations: 1 });
    const sessions = data.sessions as Array<Record<string, unknown>>;
    const declarations = sessions[0]?.declarations as Array<Record<string, unknown>>;
    expect(declarations[0]).toMatchObject({
      hasAssociatedRule: true,
      associatedRuleLineageId: 'lineage-route',
      decisionBasis: { rationale: 'Checking route DTO projection for V2 declaration.' },
      principleCrossCheck: { status: 'checked', entries: [] },
      resolvedPrinciples: [],
      consistency: { derivedPosture: 'scoped_write' },
    });
  });

  it('refuses strictness writes without Owner authentication with a structured nextAction', async () => {
    const result = await invoke('/strictness', 'POST', { strictness: 'strict' });
    expect(result.status).toBe(403);
    expect(result.json.success).toBe(false);
    expect(result.json.error).toBe('owner_authentication_required');
    expect(typeof result.json.nextAction).toBe('string');
  });
  it('logs malformed JSON bodies with structured reason and nextAction', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const result = await invoke('/strictness', 'POST', '{not-json', true);
      expect(result.status).toBe(400);
      const line = warn.mock.calls.map((call) => String(call[0])).find((entry) => entry.includes('request_body_invalid'));
      expect(line).toBeTruthy();
      expect(line).toContain('nextAction');
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects /labels/missed server-side when action has no matching applicable rule decision', async () => {
    const dir = workspace();
    const ownerActor = {
      principal: { kind: 'configured_owner' as const, ownerId: 'owner-route-test' },
      authentication: { method: 'console_token' as const, credentialId: 'cred-route-test' },
    };
    const connection = new SqliteConnection(dir);
    connection.getDb().prepare(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES ('art-missing', 'rule', 't1', 'p1', 'r1', '[]', 'validated', '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')
    `).run();
    connection.close();

    const server: Server = createServer((req, res) => {
      void handleRulePolicyRoute(req, res, { workspaceDir: dir, subPath: '/labels/missed', ownerActor });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/labels/missed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-x', artifactId: 'art-missing', toolCallId: 1 }),
      });
      const json = await response.json() as Record<string, unknown>;
      expect(response.status).toBe(400);
      expect(json.success).toBe(false);
      expect(typeof json.nextAction).toBe('string');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
