import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import type { AppServices } from '../../src/server/index.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { BINDING_REVISION_HEADER, WORKSPACE_REF_HEADER } from '../../src/server/console-targets.js';
import { SqliteConnection } from '@principles/core/runtime';
import { ADAPTIVE_ACTIVATION_SERVICE_PRESET } from '../../src/server/config/pd-config-store.js';
import {
  cleanupConsoleFixtures,
  createAggregateFixture,
  INSTALLATION,
  sameDir,
  send,
  type AggregateConsoleFixture,
  type TestRequest,
} from './helpers/aggregate-console-fixture.js';

const { healthWorkspaces } = vi.hoisted(() => ({ healthWorkspaces: [] as string[] }));
vi.mock('../../src/server/models/HealthCheckModel.js', () => ({
  HealthCheckModel: class {
    constructor(private readonly workspaceDir: string) {}
    async checkSystemHealth() {
      healthWorkspaces.push(this.workspaceDir);
      return { overall: 'healthy' };
    }
    dispose() { /* nothing to dispose in the stub */ }
  },
}));
vi.mock('../../src/server/models/CodexGovernanceHealthModel.js', () => ({
  CodexGovernanceHealthModel: class {
    async collect() {
      return { status: 'ok' as const, health: { status: 'ok', ready: true } };
    }
  },
}));

// The feedback channels route is replaced by a recorder: it is the cheapest
// route that receives the workspace's OWN feedback settings, which is what the
// "config follows the target" tests are about — not the probe itself.
vi.mock('../../src/server/routes/feedback-reports.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/server/routes/feedback-reports.js')>();
  return { ...original, handleFeedbackChannelsRoute: vi.fn() };
});

// The pain inbox is the merged list read the all-hosts tests send: its handler
// is replaced by a recorder that answers from a file INSIDE the workspace it
// was served against — which directory the read reached is the fact under
// test, not the inbox itself. The real routes are exercised by
// merged-read-registry.test.ts, which mocks nothing.
vi.mock('../../src/server/routes/pain-inbox.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/server/routes/pain-inbox.js')>();
  return { ...original, handlePainInboxRoute: vi.fn() };
});

import { sendJson } from '../../src/server/utils/response.js';
import { handleFeedbackChannelsRoute } from '../../src/server/routes/feedback-reports.js';
import { handlePainInboxRoute } from '../../src/server/routes/pain-inbox.js';
import { SCOPE_ALL, SCOPE_HEADER, SINGLE_SOURCE_TIMEOUT_MS } from '../../src/server/merged-read.js';

const startFixture = createAggregateFixture;
type Fixture = AggregateConsoleFixture;

const errorOf = (body: string): string => (JSON.parse(body) as { error: string }).error;


/** The directory a /api/config/summary response was served from (the identity the shell reads). */
const servedDir = (body: string): string => (JSON.parse(body) as { data: { workspace: { dir: string } } }).data.workspace.dir;

/** The bytes of a workspace's PD config — what "written" or "untouched" is measured on. */
const configBytes = (dir: string): string | null => (fs.existsSync(path.join(dir, '.pd', 'config.yaml')) ? fs.readFileSync(path.join(dir, '.pd', 'config.yaml'), 'utf8') : null);

/** Gives a workspace one feedback setting of its own (`feedback.maintainer_email`). */
function setMaintainerEmail(dir: string, email: string): void {
  const configPath = path.join(dir, '.pd', 'config.yaml');
  const parsed = yaml.load(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(configPath, yaml.dump({ ...parsed, feedback: { maintainer_email: email } }), 'utf8');
}

const ADAPTIVE_WRITE: TestRequest = {
  method: 'PATCH',
  url: '/api/config/adaptive-activation',
  body: JSON.stringify({ service: ADAPTIVE_ACTIVATION_SERVICE_PRESET.id }),
};

const cleanup = cleanupConsoleFixtures;

/** Config bytes of every workspace of the fixture, to tell "written" from "untouched". */
function snapshotConfigs(f: Fixture): Map<string, string | null> {
  return new Map([f.alpha, f.beta, f.primary].map((dir) => [dir, configBytes(dir)] as const));
}

function unchangedConfigs(f: Fixture, before: Map<string, string | null>): string[] {
  return [f.alpha, f.beta, f.primary].filter((dir) => configBytes(dir) === before.get(dir));
}

describe('console server — request-level target dispatch', () => {
  let f: Fixture | undefined;

  afterEach(() => {
    f?.catalog.stop();
    f = undefined;
    cleanup();
  });

  it('an aggregate instance refuses an unaddressed business request and names the readable targets — the startup workspace is not served in their place', async () => {
    f = await startFixture();
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/config/summary' });
    expect(status).toBe(428);
    const payload = JSON.parse(body) as { error: string; message: string; nextAction: string; targets: { workspaceRef: string; name: string }[] };
    expect(payload.error).toBe('target_required');
    expect(payload.message).toMatch(/several workspaces/);
    expect(payload.nextAction).toMatch(/api\/console\/targets/);
    expect(payload.targets.map((target) => target.name).sort()).toEqual([path.basename(f.alpha), path.basename(f.beta)].sort());
    expect(body).not.toContain(os.tmpdir());
  });

  it('an addressed read is served from the TARGET directory, whichever host started the instance', async () => {
    f = await startFixture();
    const beta = f.target(f.beta);
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/config/summary', headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef } });
    expect(status, body).toBe(200);
    expect(sameDir(servedDir(body), f.beta)).toBe(true);
    expect(sameDir(servedDir(body), f.primary)).toBe(false);
  });

  it('the same route addresses two targets in turn — a read of one never returns the other', async () => {
    f = await startFixture();
    const alpha = f.target(f.alpha);
    const beta = f.target(f.beta);
    const first = await send(f.handler, { method: 'GET', url: `/api/config/summary?workspaceRef=${alpha.workspaceRef}` });
    const second = await send(f.handler, { method: 'GET', url: `/api/config/summary?workspaceRef=${beta.workspaceRef}` });
    expect(first.status, first.body).toBe(200);
    expect(second.status, second.body).toBe(200);
    expect(sameDir(servedDir(first.body), f.alpha)).toBe(true);
    expect(sameDir(servedDir(second.body), f.beta)).toBe(true);
    expect(sameDir(servedDir(first.body), servedDir(second.body))).toBe(false);
  });

  it('a write lands in the addressed target only — the other targets stay untouched', async () => {
    f = await startFixture();
    const beta = f.target(f.beta);
    const before = snapshotConfigs(f);
    const { status, body } = await send(f.handler, {
      ...ADAPTIVE_WRITE,
      headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef, [BINDING_REVISION_HEADER]: beta.bindingRevision },
    });
    expect(status, body).toBe(200);
    expect((JSON.parse(body) as { success: boolean }).success).toBe(true);
    // Persisted in the target …
    expect(configBytes(f.beta)).not.toBe(before.get(f.beta));
    // … and nowhere else: the other target and the startup workspace are byte-identical to before.
    expect(configBytes(f.alpha)).toBe(before.get(f.alpha));
    expect(configBytes(f.primary)).toBe(before.get(f.primary));
  });

  // ── §9.1 line 284 — the same business ID in three workspaces ──────────────

  /** One live activation in the workspace's OWN state.db; `label` only distinguishes the lineage rows. */
  function seedSameActivation(dir: string, label: string): void {
    const conn = new SqliteConnection({ workspaceDir: dir, readonly: false });
    const db = conn.getDb();
    const now = '2026-12-29T09:00:00.000Z';
    db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES (?, 'diagnosis', 'completed', ?, ?)").run(`task-${label}`, now, now);
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at) VALUES (?, 'rule', ?, '[]', 'validated', '{}', ?, ?)`).run(`artifact-${label}`, `task-${label}`, now, now);
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at) VALUES ('act-collide', ?, ?, 'code_tool_hook', 'code_tool_hook_live_activate', ?, ?, NULL)`).run(`idem-${label}`, `artifact-${label}`, `impl://rule-${label}`, now);
    db.prepare(`INSERT INTO activation_control_states (activation_id, enforcement, version, updated_at) VALUES ('act-collide', 'eligible', 1, ?)`).run(now);
    conn.close();
  }

  /** The persisted deactivation timestamp of `act-collide` in this workspace (null = still live). */
  function deactivatedAt(dir: string): string | null {
    const conn = new SqliteConnection({ workspaceDir: dir, readonly: true });
    try {
      const row: unknown = conn.getDb().prepare('SELECT deactivated_at FROM activations WHERE activation_id = ?').get('act-collide');
      if (row === null || typeof row !== 'object' || !Object.hasOwn(row, 'deactivated_at')) return null;
      const value: unknown = (row as { deactivated_at: unknown }).deactivated_at;
      return typeof value === 'string' ? value : null;
    } finally {
      conn.close();
    }
  }

  it('§9.1 — the same activationId in three workspaces: a disable hits ONLY the addressed object, and each tab stays its own object', async () => {
    f = await startFixture({ withLedgers: true, withThird: true });
    seedSameActivation(f.alpha, 'alpha');
    seedSameActivation(f.beta, 'beta');
    seedSameActivation(f.gamma as string, 'gamma');

    // Tab 1 disables "act-collide" while looking at beta.
    const beta = f.target(f.beta);
    const first = await send(f.handler, {
      method: 'POST',
      url: '/api/activations/act-collide/disable',
      body: JSON.stringify({ confirmed: true }),
      headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef, [BINDING_REVISION_HEADER]: beta.bindingRevision },
    });
    expect(first.status, first.body).toBe(200);
    expect(deactivatedAt(f.beta)).not.toBeNull();
    // The same ID in the other two workspaces — in their own ledgers — is untouched.
    expect(deactivatedAt(f.alpha)).toBeNull();
    expect(deactivatedAt(f.gamma as string)).toBeNull();

    // A deep-link read addressed to alpha still shows ITS object live.
    const alphaList = await send(f.handler, { method: 'GET', url: '/api/activations', headers: { [WORKSPACE_REF_HEADER]: f.target(f.alpha).workspaceRef } });
    expect(alphaList.status, alphaList.body).toBe(200);
    const alphaRows = (JSON.parse(alphaList.body) as { data: { activations: { activationId: string; status: string }[] } }).data.activations.filter((row) => row.activationId === 'act-collide');
    expect(alphaRows).toHaveLength(1);
    expect(alphaRows[0]?.status).toBe('active');

    // Tab 2 runs the SAME action against alpha: a different object, one more hit — gamma's stays live.
    const alpha = f.target(f.alpha);
    const second = await send(f.handler, {
      method: 'POST',
      url: '/api/activations/act-collide/disable',
      body: JSON.stringify({ confirmed: true }),
      headers: { [WORKSPACE_REF_HEADER]: alpha.workspaceRef, [BINDING_REVISION_HEADER]: alpha.bindingRevision },
    });
    expect(second.status, second.body).toBe(200);
    expect(deactivatedAt(f.alpha)).not.toBeNull();
    expect(deactivatedAt(f.gamma as string)).toBeNull();

    // Re-running against beta converges (already inactive), never a second mutation elsewhere.
    const repeat = await send(f.handler, {
      method: 'POST',
      url: '/api/activations/act-collide/disable',
      body: JSON.stringify({ confirmed: true }),
      headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef, [BINDING_REVISION_HEADER]: beta.bindingRevision },
    });
    expect(repeat.status, repeat.body).toBe(409);
    expect(deactivatedAt(f.gamma as string)).toBeNull();
  });

  it('a write without the binding revision, or with a stale one, is refused before the handler — nothing is written anywhere', async () => {
    f = await startFixture();
    const beta = f.target(f.beta);
    const before = snapshotConfigs(f);
    const missing = await send(f.handler, { ...ADAPTIVE_WRITE, headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef } });
    expect(missing.status).toBe(428);
    expect(errorOf(missing.body)).toBe('binding_revision_required');
    const stale = await send(f.handler, { ...ADAPTIVE_WRITE, headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef, [BINDING_REVISION_HEADER]: 'bind_outdated' } });
    expect(stale.status).toBe(409);
    expect(errorOf(stale.body)).toBe('target_stale');
    expect(unchangedConfigs(f, before)).toEqual([f.alpha, f.beta, f.primary]);
  });

  it('when the binding could not be re-verified (stale catalog), reads keep working and writes wait — nothing is written', async () => {
    f = await startFixture();
    const beta = f.target(f.beta);
    const before = snapshotConfigs(f);
    const stale = await f.goStale();
    expect(stale.status).toBe('stale');
    const read = await send(f.handler, { method: 'GET', url: '/api/config/summary', headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef } });
    expect(read.status, read.body).toBe(200);
    const write = await send(f.handler, {
      ...ADAPTIVE_WRITE,
      headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef, [BINDING_REVISION_HEADER]: beta.bindingRevision },
    });
    expect(write.status).toBe(503);
    expect(errorOf(write.body)).toBe('target_binding_unverified');
    expect(unchangedConfigs(f, before)).toEqual([f.alpha, f.beta, f.primary]);
  });

  it('an installation-level route refuses a target instead of serving one workspace under a machine-level name', async () => {
    f = await startFixture();
    const alpha = f.target(f.alpha);
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/service-host/status', headers: { [WORKSPACE_REF_HEADER]: alpha.workspaceRef } });
    expect(status).toBe(403);
    expect(errorOf(body)).toBe('target_not_applicable');
  });

  it('an unknown ref and a path sent as a ref are both refused — a path is never a target', async () => {
    f = await startFixture();
    const unknown = await send(f.handler, { method: 'GET', url: '/api/config/summary', headers: { [WORKSPACE_REF_HEADER]: 'ws_not-a-target' } });
    expect(unknown.status).toBe(404);
    expect(errorOf(unknown.body)).toBe('target_unknown');
    const asPath = await send(f.handler, { method: 'GET', url: '/api/config/summary', headers: { [WORKSPACE_REF_HEADER]: f.alpha } });
    expect(asPath.status).toBe(404);
    expect(errorOf(asPath.body)).toBe('target_unknown');
  });

  it('a single-workspace instance keeps its exact behavior: no target needed, any target refused', async () => {
    f = await startFixture({ scopeMode: 'single', withCatalog: false });
    const plain = await send(f.handler, { method: 'GET', url: '/api/config/summary' });
    expect(plain.status, plain.body).toBe(200);
    expect(sameDir(servedDir(plain.body), f.primary)).toBe(true);
    const addressed = await send(f.handler, { method: 'GET', url: '/api/config/summary', headers: { [WORKSPACE_REF_HEADER]: 'ws_anything' } });
    expect(addressed.status).toBe(403);
    expect(errorOf(addressed.body)).toBe('target_scope_mismatch');
  });

  it('with the catalog pending or unavailable, an addressed request is 503 — never the startup workspace', async () => {
    f = await startFixture({ withCatalog: false });
    const pending = await send(f.handler, { method: 'GET', url: '/api/config/summary', headers: { [WORKSPACE_REF_HEADER]: 'ws_anything' } });
    expect(pending.status, pending.body).toBe(503);
    expect(errorOf(pending.body)).toBe('targets_unavailable');
  });

  it('the workspace that answers also supplies its own PD config — the startup workspace\'s settings never stand in for a target\'s', async () => {
    f = await startFixture();
    // Three workspaces, three different feedback settings; only the startup
    // one was read when the instance was initialised.
    setMaintainerEmail(f.primary, 'primary@example.com');
    setMaintainerEmail(f.beta, 'beta@example.com');
    const seen: string[] = [];
    vi.mocked(handleFeedbackChannelsRoute).mockImplementation(async (_req, res, ctx) => {
      seen.push(ctx.maintainerEmail);
      sendJson(res, 200, { success: true, data: { maintainerEmail: ctx.maintainerEmail } });
    });
    const beta = f.target(f.beta);
    const alpha = f.target(f.alpha);
    const toBeta = await send(f.handler, { method: 'GET', url: '/api/feedback/submit/channels', headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef } });
    expect(toBeta.status, toBeta.body).toBe(200);
    expect((JSON.parse(toBeta.body) as { data: { maintainerEmail: string } }).data.maintainerEmail).toBe('beta@example.com');
    const toAlpha = await send(f.handler, { method: 'GET', url: '/api/feedback/submit/channels', headers: { [WORKSPACE_REF_HEADER]: alpha.workspaceRef } });
    expect(toAlpha.status, toAlpha.body).toBe(200);
    // alpha configures no address: the documented default, read from alpha — not beta's, not the startup workspace's.
    expect((JSON.parse(toAlpha.body) as { data: { maintainerEmail: string } }).data.maintainerEmail).toBe('maintainer@example.com');
    expect(seen).not.toContain('primary@example.com');
  });
});

describe('console server — /api/console/targets and the health handshake', () => {
  let f: Fixture | undefined;

  afterEach(() => {
    f?.catalog.stop();
    f = undefined;
    cleanup();
  });

  it('GET /api/console/targets answers the catalog without paths and with the dispatchable prefixes', async () => {
    f = await startFixture();
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/console/targets' });
    expect(status).toBe(200);
    const payload = JSON.parse(body) as { success: boolean; data: { status: string; targets: { workspaceRef: string; hostKinds: string[]; readable: boolean }[]; dispatchablePrefixes: string[] } };
    expect(payload.success).toBe(true);
    expect(payload.data.status).toBe('ready');
    expect(payload.data.targets).toHaveLength(2);
    expect(payload.data.targets.map((target) => target.hostKinds).sort()).toEqual([['codex'], ['openclaw', 'workbuddy']]);
    expect(payload.data.dispatchablePrefixes).toContain('/api/config');
    expect(body).not.toContain(os.tmpdir());
  });

  it('POST /api/console/targets/refresh re-samples and answers AFTER the run; other methods and paths are refused', async () => {
    f = await startFixture();
    const { status, body } = await send(f.handler, { method: 'POST', url: '/api/console/targets/refresh' });
    expect(status).toBe(200);
    expect((JSON.parse(body) as { data: { status: string } }).data.status).toBe('ready');
    const wrongMethod = await send(f.handler, { method: 'POST', url: '/api/console/targets' });
    expect(wrongMethod.status).toBe(405);
    const unknown = await send(f.handler, { method: 'GET', url: '/api/console/anything' });
    expect(unknown.status).toBe(404);
  });

  it('a failed re-sample keeps the last verified targets and names the failure', async () => {
    f = await startFixture();
    await f.goStale();
    const { body } = await send(f.handler, { method: 'GET', url: '/api/console/targets' });
    const payload = JSON.parse(body) as { data: { status: string; degradedReason: string | null; targets: unknown[] } };
    expect(payload.data.status).toBe('stale');
    expect(payload.data.degradedReason).toBe('service_host_status_timeout');
    expect(payload.data.targets).toHaveLength(2);
  });

  it('a single-workspace instance has no target list — 404, not an empty list', async () => {
    f = await startFixture({ scopeMode: 'single', withCatalog: false });
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/console/targets' });
    expect(status).toBe(404);
    expect(errorOf(body)).toBe('not_found');
  });

  it('the health handshake declares installation, instance, version, scope, protocol, Owner scope and revision — and no path', async () => {
    f = await startFixture();
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/health' });
    expect(status).toBe(200);
    const instance = (JSON.parse(body) as { data: { instance: Record<string, unknown> } }).data.instance;
    expect(instance.installationId).toBe(INSTALLATION);
    expect(instance.instanceId).toMatch(new RegExp(`^${process.pid}-`));
    expect(instance.consoleVersion).toEqual(expect.any(String));
    expect(instance.scopeMode).toBe('aggregate');
    expect(instance.aggregationProtocolVersion).toBe(1);
    expect(instance.ownerScope).toMatch(/^owner_[0-9a-f]{24}$/);
    expect(instance.bindingRevision).toBe(f.catalog.current().bindingRevision);
    // No path on an aggregate instance: targets are addressed by ref.
    expect(Object.hasOwn(instance, 'workspaceDir')).toBe(false);
    expect(body).not.toContain(os.tmpdir());
  });

  it('workspace diagnostics follow the selected target while the launcher handshake keeps its anchor', async () => {
    f = await startFixture();
    healthWorkspaces.length = 0;
    const a = f.target(f.alpha);
    const b = f.target(f.beta);
    for (const target of [b, a]) {
      const response = await send(f.handler, { method: 'GET', url: '/api/health/workspace', headers: { [WORKSPACE_REF_HEADER]: target.workspaceRef, [BINDING_REVISION_HEADER]: target.bindingRevision } });
      expect(response.status, response.body).toBe(200);
    }
    expect(healthWorkspaces.map((dir) => path.resolve(dir))).toEqual([path.resolve(f.beta), path.resolve(f.alpha)]);
    const handshake = await send(f.handler, { method: 'GET', url: '/api/health' });
    expect(handshake.status).toBe(200);
    expect(healthWorkspaces.at(-1)).toBe(f.primary);
  });

  it('a feedback draft addressed to alpha is persisted and read only in alpha', async () => {
    f = await startFixture();
    const a = f.target(f.alpha);
    const b = f.target(f.beta);
    const headers = (target: ServedTarget) => ({ [WORKSPACE_REF_HEADER]: target.workspaceRef, [BINDING_REVISION_HEADER]: target.bindingRevision });
    const created = await send(f.handler, { method: 'POST', url: '/api/feedback/reports', headers: headers(a), body: JSON.stringify({ input: { type: 'bug', title: 'Synthetic feedback', description: 'Synthetic description' }, diagnostics: {} }) });
    expect(created.status, created.body).toBe(200);
    for (const [target, count] of [[a, 1], [b, 0]] as const) {
      const listed = await send(f.handler, { method: 'GET', url: '/api/feedback/reports', headers: headers(target) });
      expect(listed.status, listed.body).toBe(200);
      const drafts = JSON.parse(listed.body).data.drafts;
      expect(drafts).toHaveLength(count);
      if (count === 1) expect(drafts[0].title).toBe('Synthetic feedback');
    }
  });

  it('a single-workspace instance keeps reporting its bound workspace — the exact-match reuse contract is unchanged', async () => {
    f = await startFixture({ scopeMode: 'single', withCatalog: false });
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/health' });
    expect(status).toBe(200);
    const instance = (JSON.parse(body) as { data: { instance: Record<string, unknown> } }).data.instance;
    expect(instance.scopeMode).toBe('single');
    expect(sameDir(instance.workspaceDir as string, f.primary)).toBe(true);
    expect(instance.bindingRevision).toBeNull();
  });

  it('the target list stays behind the loopback Host/Origin guard like every /api route', async () => {
    f = await startFixture();
    const rebound = await send(f.handler, { method: 'GET', url: '/api/console/targets', headers: { host: 'evil.example:3100' } });
    expect(rebound.status).toBe(403);
    expect(errorOf(rebound.body)).not.toBe('not_found');
  });
});

// ── the all-hosts read scope (§3.1.7 / §4.2 / §7) ───────────────────────────

interface PainFixture {
  readonly items: { id: string; createdAt: string; hostKind?: string }[];
  readonly snoozedCount?: number;
  /** The handler takes longer than the all-hosts budget to answer. */
  readonly slow?: boolean;
  /** The handler answers with this error status instead of a list. */
  readonly refuse?: number;
}

/** What the workspace's own pain handler answers; written into the workspace, read back by the recorder. */
function setPainFixture(dir: string, fixture: PainFixture): void {
  fs.writeFileSync(path.join(dir, '.pd', 'pain-fixture.json'), JSON.stringify(fixture), 'utf8');
}

interface MergedPain {
  readonly partial: boolean;
  readonly read: { ok: number; total: number };
  readonly catalogStatus: string;
  readonly sources: { workspaceRef: string; status: string; reason?: string; workspaceHostKinds: string[] }[];
  readonly merged: { items: { id: string; workspaceRef: string; bindingRevision: string; workspaceName: string; workspaceHostKinds: string[] }[]; total: number; snoozedCount: number };
}

const mergedPain = (body: string): MergedPain => (JSON.parse(body) as { data: MergedPain }).data;

/** The recorder: answers from the fixture of the directory it was served against. */
function usePainRecorder(): { served: string[]; release: (dir: string) => void } {
  const served: string[] = [];
  const releases = new Map<string, () => void>();
  vi.mocked(handlePainInboxRoute).mockImplementation(async (_req, res, options) => {
    served.push(options.workspaceDir);
    const fixture = JSON.parse(fs.readFileSync(path.join(options.workspaceDir, '.pd', 'pain-fixture.json'), 'utf8')) as PainFixture;
    if (fixture.slow === true) {
      await new Promise<void>((resolve) => {
        releases.set(options.workspaceDir, resolve);
      });
    }
    if (fixture.refuse !== undefined) {
      sendJson(res, fixture.refuse, { success: false, error: 'workspace_unavailable', message: `refused by ${path.basename(options.workspaceDir)}` });
      return;
    }
    sendJson(res, 200, { success: true, data: { ok: true, items: fixture.items, total: fixture.items.length, snoozedCount: fixture.snoozedCount ?? 0 } });
  });
  return { served, release: (dir) => { releases.get(dir)?.(); } };
}

const ALL_HOSTS = { [SCOPE_HEADER]: SCOPE_ALL };

describe('console server — the all-hosts read scope, wired through the REAL handler', () => {
  let f: Fixture | undefined;
  let recorder: ReturnType<typeof usePainRecorder>;

  beforeEach(() => {
    recorder = usePainRecorder();
  });

  afterEach(() => {
    f?.catalog.stop();
    f = undefined;
    cleanup();
  });

  it('the target list publishes which reads take the all-hosts scope', async () => {
    f = await startFixture();
    const { body } = await send(f.handler, { method: 'GET', url: '/api/console/targets' });
    expect((JSON.parse(body) as { data: { allScopeReads: string[] } }).data.allScopeReads).toContain('/api/pain-inbox');
  });

  it('one read reaches every readable target through the real route mount — each answered from ITS directory — and comes back merged and stamped', async () => {
    f = await startFixture();
    const alpha = f.target(f.alpha);
    const beta = f.target(f.beta);
    setPainFixture(f.alpha, { items: [{ id: 'a1', createdAt: '2026-12-29T02:00:00.000Z' }, { id: 'a2', createdAt: '2026-12-20T02:00:00.000Z' }], snoozedCount: 0 });
    setPainFixture(f.beta, { items: [{ id: 'b1', createdAt: '2026-12-28T02:00:00.000Z' }], snoozedCount: 2 });
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/pain-inbox', headers: ALL_HOSTS });
    expect(status, body).toBe(200);
    expect(recorder.served.sort()).toEqual([f.alpha, f.beta].sort());
    expect(recorder.served).not.toContain(f.primary);
    const data = mergedPain(body);
    expect(data.merged.items.map((item) => [item.id, item.workspaceRef, item.bindingRevision, item.workspaceHostKinds])).toEqual([
      ['a1', alpha.workspaceRef, alpha.bindingRevision, ['codex']],
      ['b1', beta.workspaceRef, beta.bindingRevision, ['openclaw', 'workbuddy']],
      ['a2', alpha.workspaceRef, alpha.bindingRevision, ['codex']],
    ]);
    expect(data.merged.total).toBe(3);
    expect(data.merged.snoozedCount).toBe(2);
    expect(data.partial).toBe(false);
    expect(data.read).toEqual({ ok: 2, total: 2 });
    expect(body).not.toContain(os.tmpdir());
    // A plain read is still refused: the scope must be asked for.
    const plain = await send(f.handler, { method: 'GET', url: '/api/pain-inbox' });
    expect(plain.status).toBe(428);
  });

  it('§9.1 — the same pain id in two workspaces stays two rows, each stamped with the workspace it belongs to', async () => {
    f = await startFixture();
    setPainFixture(f.alpha, { items: [{ id: 'pain-1', createdAt: '2026-12-29T02:00:00.000Z' }] });
    setPainFixture(f.beta, { items: [{ id: 'pain-1', createdAt: '2026-12-29T02:00:00.000Z' }] });
    const { body } = await send(f.handler, { method: 'GET', url: '/api/pain-inbox', headers: ALL_HOSTS });
    const items = mergedPain(body).merged.items;
    expect(items).toHaveLength(2);
    // The refs derive from temp directories, so neither order is fixed: compare as a set.
    expect(new Map(items.map((item) => [item.workspaceRef, item.id]))).toEqual(
      new Map([[f.target(f.alpha).workspaceRef, 'pain-1'], [f.target(f.beta).workspaceRef, 'pain-1']]),
    );
  });

  it('§9.1 — three independent workspaces holding the same pain id: three rows, each reached in its own directory, none merged', async () => {
    f = await startFixture({ withThird: true });
    const stamp = { id: 'pain-1', createdAt: '2026-12-29T02:00:00.000Z' };
    setPainFixture(f.alpha, { items: [stamp] });
    setPainFixture(f.beta, { items: [stamp] });
    setPainFixture(f.gamma as string, { items: [stamp] });
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/pain-inbox', headers: ALL_HOSTS });
    expect(status, body).toBe(200);
    expect(recorder.served).toHaveLength(3);
    const items = mergedPain(body).merged.items;
    expect(items).toHaveLength(3);
    expect(new Map(items.map((item) => [item.workspaceRef, item.id]))).toEqual(new Map([
      [f.target(f.alpha).workspaceRef, 'pain-1'],
      [f.target(f.beta).workspaceRef, 'pain-1'],
      [f.target(f.gamma as string).workspaceRef, 'pain-1'],
    ]));
    expect(mergedPain(body).read).toEqual({ ok: 3, total: 3 });
  });

  it('a host filter reads only the targets bound to that host', async () => {
    f = await startFixture();
    setPainFixture(f.alpha, { items: [] });
    setPainFixture(f.beta, { items: [{ id: 'b1', createdAt: '2026-12-28T02:00:00.000Z' }] });
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/pain-inbox?host=workbuddy', headers: ALL_HOSTS });
    expect(status, body).toBe(200);
    expect(recorder.served).toEqual([f.beta]);
    expect(mergedPain(body).read).toEqual({ ok: 1, total: 1 });
    const unbound = await send(f.handler, { method: 'GET', url: '/api/pain-inbox?host=zcode', headers: ALL_HOSTS });
    expect(unbound.status).toBe(404);
    expect(errorOf(unbound.body)).toBe('scope_host_unbound');
    expect(recorder.served).toEqual([f.beta]);
  });

  it('a workspace that refuses is reported with its own words; the other workspace\'s rows still show and the read says it is partial', async () => {
    f = await startFixture();
    setPainFixture(f.alpha, { items: [{ id: 'a1', createdAt: '2026-12-29T02:00:00.000Z' }] });
    setPainFixture(f.beta, { refuse: 500 });
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/pain-inbox', headers: ALL_HOSTS });
    expect(status).toBe(200);
    const data = mergedPain(body);
    expect(data.partial).toBe(true);
    expect(data.read).toEqual({ ok: 1, total: 2 });
    expect(data.merged.items.map((item) => item.id)).toEqual(['a1']);
    expect(data.sources.map((source) => [source.status, source.reason])).toEqual([['ok', undefined], ['error', 'source_error:workspace_unavailable']]);
    // Nothing answered at all: unavailable, not "no pain".
    setPainFixture(f.alpha, { refuse: 503 });
    const none = await send(f.handler, { method: 'GET', url: '/api/pain-inbox', headers: ALL_HOSTS });
    expect(none.status).toBe(503);
    expect(errorOf(none.body)).toBe('targets_unavailable');
  });

  it('a source slower than the budget is given up on within it — named, partial — and its late answer changes nothing', async () => {
    f = await startFixture();
    setPainFixture(f.alpha, { items: [{ id: 'a1', createdAt: '2026-12-29T02:00:00.000Z' }] });
    setPainFixture(f.beta, { items: [{ id: 'late', createdAt: '2026-12-29T02:00:00.000Z' }], slow: true });
    const startedAt = Date.now();
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/pain-inbox', headers: ALL_HOSTS });
    const elapsed = Date.now() - startedAt;
    expect(status).toBe(200);
    expect(elapsed).toBeGreaterThanOrEqual(SINGLE_SOURCE_TIMEOUT_MS - 200);
    expect(elapsed).toBeLessThan(SINGLE_SOURCE_TIMEOUT_MS + 5_000);
    const data = mergedPain(body);
    expect(data.sources.map((source) => source.status)).toEqual(['ok', 'timeout']);
    expect(data.merged.items.map((item) => item.id)).toEqual(['a1']);
    // The slow handler finishes now: its write is dropped, and nothing is thrown afterwards.
    recorder.release(f.beta);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(recorder.served.sort()).toEqual([f.alpha, f.beta].sort());
  }, 20_000);

  it('reads keep working on a stale catalog and say so; an unavailable catalog answers nothing', async () => {
    f = await startFixture();
    setPainFixture(f.alpha, { items: [] });
    setPainFixture(f.beta, { items: [] });
    await f.goStale();
    const stale = await send(f.handler, { method: 'GET', url: '/api/pain-inbox', headers: ALL_HOSTS });
    expect(stale.status).toBe(200);
    expect(mergedPain(stale.body).catalogStatus).toBe('stale');
    const staleFixture = f;
    f = await startFixture({ withCatalog: false });
    const none = await send(f.handler, { method: 'GET', url: '/api/pain-inbox', headers: ALL_HOSTS });
    expect(none.status).toBe(503);
    expect(errorOf(none.body)).toBe('targets_unavailable');
    expect(recorder.served.sort()).toEqual([staleFixture.alpha, staleFixture.beta].sort());
  });

  it('the scope header never reaches a write, a single-record route, or a single-workspace instance', async () => {
    f = await startFixture();
    const beta = f.target(f.beta);
    setPainFixture(f.alpha, { items: [] });
    setPainFixture(f.beta, { items: [] });
    const write = await send(f.handler, { method: 'POST', url: '/api/pain-inbox/p1/approve', headers: { ...ALL_HOSTS, [WORKSPACE_REF_HEADER]: beta.workspaceRef, [BINDING_REVISION_HEADER]: beta.bindingRevision }, body: '{}' });
    expect(write.status).toBe(400);
    expect(errorOf(write.body)).toBe('scope_ambiguous');
    const broadcast = await send(f.handler, { method: 'POST', url: '/api/pain-inbox/p1/approve', headers: ALL_HOSTS, body: '{}' });
    expect(broadcast.status).toBe(405);
    expect(errorOf(broadcast.body)).toBe('scope_all_read_only');
    const single = await send(f.handler, { method: 'GET', url: '/api/pain-inbox/p1', headers: ALL_HOSTS });
    expect(single.status).toBe(400);
    expect(errorOf(single.body)).toBe('scope_all_not_mergeable');
    const machine = await send(f.handler, { method: 'GET', url: '/api/update/check', headers: ALL_HOSTS });
    expect(machine.status).toBe(400);
    expect(errorOf(machine.body)).toBe('scope_all_not_mergeable');
    const odd = await send(f.handler, { method: 'GET', url: '/api/pain-inbox', headers: { [SCOPE_HEADER]: 'everything' } });
    expect(odd.status).toBe(400);
    expect(errorOf(odd.body)).toBe('scope_unknown');
    expect(recorder.served).toEqual([]);
  });

  it('a single-workspace instance has no all-hosts scope', async () => {
    f = await startFixture({ scopeMode: 'single', withCatalog: false });
    setPainFixture(f.primary, { items: [] });
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/pain-inbox', headers: ALL_HOSTS });
    expect(status).toBe(403);
    expect(errorOf(body)).toBe('target_scope_mismatch');
    expect(recorder.served).toEqual([]);
  });
});
