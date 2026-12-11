import fs from 'node:fs';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostEvent } from '@principles/core/host';
import { applyTrajectorySchemaBase, extractFilePathFromParams, TRAJECTORY_SCHEMA_VERSION } from '@principles/core/runtime';
import { capturePreGateOpportunity, createProductionHostRuntime, recordForwardGateDecision } from '../src/index.js';
import { recordVerifiedToolOutcomes, type PainDatabaseFactory } from '../src/production-pain-evidence.js';
import { FORWARD_AUTHORIZATION_SCHEMA, FORWARD_REAL_SCOPE, forwardObservationScopeAuthorized, forwardObservationWorkspaceDigest } from '@principles/core/runtime/forward-observation-scope';
import { formatForwardObservationAuthorizationFixture } from '../../../tests/helpers/forward-authorization-fixture.js';
const forwardFixtureNonce = process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE ?? 'pri1333-e0-fixture-nonce-012345';
process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE = forwardFixtureNonce;

const workspaces: string[] = [];

function workspaceWithTrajectory(): string {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pain-kernel-'));
  workspaces.push(workspaceDir);
  const stateDir = path.join(workspaceDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'forward-observation-authorization.json'), formatForwardObservationAuthorizationFixture(workspaceDir, forwardFixtureNonce, '2099-01-01T00:00:00.000Z'));
  const db = new Database(path.join(stateDir, 'trajectory.db'));
  applyTrajectorySchemaBase(db);
  db.close();
  return workspaceDir;
}


function writeRealAuthorization(workspaceDir: string, hostKinds: string[]): void {
  fs.writeFileSync(path.join(workspaceDir, '.state', 'forward-observation-authorization.json'), `${JSON.stringify({
    schema: FORWARD_AUTHORIZATION_SCHEMA,
    synthetic: false,
    scope: FORWARD_REAL_SCOPE,
    decisionId: 'E1-D01-host-runtime-test',
    purpose: 'bounded E1 production-path authorization test',
    workspaceDigest: forwardObservationWorkspaceDigest(workspaceDir),
    hostKinds,
    effectiveAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
  }, null, 2)}
`);
}

function failedWrite(workspaceDir: string): HostEvent {
  return {
    kind: 'after_tool_call',
    context: {
      workspaceDir,
      sessionId: 'session-523',
      turnId: 'turn-9',
      toolName: 'write_file',
      toolInput: { file_path: '/etc/passwd', content: 'blocked content' },
      toolOutput: { error: 'EACCES permission denied', result: { exitCode: 1 }, durationMs: 12 },
    },
    rawPayload: { host: 'fixture' },
    source: 'codex:post_tool_use',
  };
}

function counts(workspaceDir: string, table: 'tool_calls' | 'pain_events'): number {
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
  try {
    const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count?: number } | undefined;
    return typeof row?.count === 'number' ? row.count : 0;
  } finally {
    db.close();
  }
}

afterEach(() => {
  for (const workspaceDir of workspaces.splice(0)) {
    fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  }
});

describe('production after-tool evidence kernel — Phase A (no automatic Pain)', () => {
  it('records a failed tool call as trajectory evidence and never creates Pain', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime();

    const result = await runtime.dispatch(failedWrite(workspaceDir));

    expect(result).toEqual(expect.objectContaining({
      decision: 'observe',
      source: 'codex:post_tool_use',
      metadata: expect.objectContaining({ outcome: 'failure', duplicate: false }),
    }));
    expect(result.metadata).not.toHaveProperty('admitted');
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const tool = db.prepare('SELECT session_id, tool_name, outcome, exit_code, error_message, params_json FROM tool_calls').get();
      expect(tool).toEqual(expect.objectContaining({
        session_id: 'session-523',
        tool_name: 'write_file',
        outcome: 'failure',
        exit_code: 1,
        error_message: 'EACCES permission denied',
      }));
      expect(JSON.parse(String(Object.getOwnPropertyDescriptor(tool as object, 'params_json')?.value))).toEqual({ content: 'blocked content', file_path: '<path:passwd>' });
      expect(db.prepare('SELECT COUNT(*) AS count FROM pain_events').get()).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });

  it('keeps live evidence compatible with replay when project cwd differs from governance workspace', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const projectDir = path.join(os.tmpdir(), 'pd-separate-project');
    const event = failedWrite(workspaceDir);
    event.context.toolInput = { file_path: path.join(projectDir, 'src', 'a.ts'), content: 'blocked' };
    const runtime = createProductionHostRuntime({ projectDir });
    await runtime.dispatch(event);
    // K9: redelivery from the same host adapter carries the same projectDir;
    // params converge against it, so identity input is stable across deliveries.
    expect((await createProductionHostRuntime({ projectDir }).dispatch(event)).metadata?.duplicate).toBe(true);
    expect(counts(workspaceDir, 'tool_calls')).toBe(1);
    expect(counts(workspaceDir, 'pain_events')).toBe(0);
  });

  it('deduplicates concurrent retries from the same canonical host event', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ painEnrichmentProvider: () => ({ eventId: 'codex:retry-523' }) });
    const secondRuntime = createProductionHostRuntime({ painEnrichmentProvider: () => ({ eventId: 'codex:retry-523' }) });
    const [first, second] = await Promise.all([runtime.dispatch(failedWrite(workspaceDir)), secondRuntime.dispatch(failedWrite(workspaceDir))]);
    expect([first.metadata?.duplicate, second.metadata?.duplicate].sort()).toEqual([false, true]);
    expect(counts(workspaceDir, 'tool_calls')).toBe(1);
    expect(counts(workspaceDir, 'pain_events')).toBe(0);
  });

  describe('host tool-call identity (I1: call_id participates when the host supplies it)', () => {
    function failedWriteWithCallId(workspaceDir: string, toolCallId: string): HostEvent {
      return {
        ...failedWrite(workspaceDir),
        context: { ...failedWrite(workspaceDir).context, toolCallId },
      };
    }

    it('keeps two REAL same-argument calls with distinct call ids as two events', async () => {
      const workspaceDir = workspaceWithTrajectory();
      const runtime = createProductionHostRuntime();

      const first = await runtime.dispatch(failedWriteWithCallId(workspaceDir, 'call-a'));
      const second = await runtime.dispatch(failedWriteWithCallId(workspaceDir, 'call-b'));

      expect(first.metadata).toMatchObject({ duplicate: false });
      expect(second.metadata).toMatchObject({ duplicate: false });
      expect(first.metadata?.eventId).not.toBe(second.metadata?.eventId);
      expect(counts(workspaceDir, 'tool_calls')).toBe(2);
      expect(counts(workspaceDir, 'pain_events')).toBe(0);
    });

    it('replay of the SAME call id (host redelivery) stays one evidence event', async () => {
      const workspaceDir = workspaceWithTrajectory();
      const runtime = createProductionHostRuntime();

      await runtime.dispatch(failedWriteWithCallId(workspaceDir, 'call-a'));
      const replay = await runtime.dispatch(failedWriteWithCallId(workspaceDir, 'call-a'));

      expect(replay.metadata).toMatchObject({ duplicate: true });
      expect(counts(workspaceDir, 'tool_calls')).toBe(1);
      expect(counts(workspaceDir, 'pain_events')).toBe(0);
    });

    it('exact redelivery after a verified-outcome upgrade stays idempotent instead of falsely conflicting', async () => {
      const workspaceDir = workspaceWithTrajectory();
      const runtime = createProductionHostRuntime();
      const original = failedWriteWithCallId(workspaceDir, 'call-a');
      const unknownLiveObservation: HostEvent = {
        ...original,
        context: { ...original.context, toolOutput: { result: 'streaming partial output', durationMs: 12 } },
      };

      const first = await runtime.dispatch(unknownLiveObservation);
      expect(first.metadata).toMatchObject({ duplicate: false, outcome: 'unknown' });
      const upgrades = recordVerifiedToolOutcomes({
        workspaceDir,
        sessionId: 'session-523',
        outcomes: [{
          toolUseId: 'call-a',
          toolName: 'write_file',
          params: { file_path: '/etc/passwd', content: 'blocked content' },
          exitCode: 1,
          outputPreview: 'verified failure output',
        }],
      });
      expect(upgrades).toHaveLength(1);
      expect(upgrades[0]?.status).toBe('updated');

      const replay = await runtime.dispatch(unknownLiveObservation);

      expect(replay.metadata).toMatchObject({ duplicate: true });
      expect(replay.metadata?.identityConflict).toBeUndefined();
      expect(replay.warnings?.some((warning) => warning.startsWith('tool_call_identity_conflict:'))).not.toBe(true);
      expect(counts(workspaceDir, 'tool_calls')).toBe(1);
    });

    it('same call id with conflicting evidence is visible and preserves the original row', async () => {
      const workspaceDir = workspaceWithTrajectory();
      const runtime = createProductionHostRuntime();
      const original = failedWriteWithCallId(workspaceDir, 'call-a');
      const changed: HostEvent = {
        ...original,
        context: { ...original.context, toolOutput: { error: 'EEXIST different failure', result: { exitCode: 1 }, durationMs: 12 } },
      };

      await runtime.dispatch(original);
      const conflict = await runtime.dispatch(changed);

      expect(conflict.metadata).toMatchObject({ duplicate: true, identityConflict: true });
      expect(conflict.warnings?.some((warning) => warning.startsWith('tool_call_identity_conflict:'))).toBe(true);
      expect(counts(workspaceDir, 'tool_calls')).toBe(1);
      const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
      try {
        const row = db.prepare('SELECT error_message, duration_ms FROM tool_calls').get() as { error_message?: unknown; duration_ms?: unknown } | undefined;
        expect(row?.error_message).toBe('EACCES permission denied');
        expect(row?.duration_ms).toBe(12);
      } finally {
        db.close();
      }
    });

    it('same call id with only a duration mismatch is still an identity conflict', async () => {
      const workspaceDir = workspaceWithTrajectory();
      const runtime = createProductionHostRuntime();
      const original = failedWriteWithCallId(workspaceDir, 'call-a');
      const durationChanged: HostEvent = {
        ...original,
        context: { ...original.context, toolOutput: { error: 'EACCES permission denied', result: { exitCode: 1 }, durationMs: 13 } },
      };

      await runtime.dispatch(original);
      const conflict = await runtime.dispatch(durationChanged);

      expect(conflict.metadata).toMatchObject({ duplicate: true, identityConflict: true });
      expect(conflict.warnings?.some((warning) => warning.startsWith('tool_call_identity_conflict:'))).toBe(true);
      expect(counts(workspaceDir, 'tool_calls')).toBe(1);
    });

    it('distinct call ids remain distinct even when bounded identity truncation makes their content fingerprints collide', async () => {
      const workspaceDir = workspaceWithTrajectory();
      const runtime = createProductionHostRuntime();
      const sharedPrefix = `call-${'x'.repeat(2_100)}`;

      const first = await runtime.dispatch(failedWriteWithCallId(workspaceDir, `${sharedPrefix}-1`));
      const second = await runtime.dispatch(failedWriteWithCallId(workspaceDir, `${sharedPrefix}-2`));

      expect(first.metadata).toMatchObject({ duplicate: false });
      expect(second.metadata).toMatchObject({ duplicate: false });
      expect(counts(workspaceDir, 'tool_calls')).toBe(2);
    });

    it('legacy hosts without a call id keep content-shape dedup', async () => {
      const workspaceDir = workspaceWithTrajectory();
      const runtime = createProductionHostRuntime();

      const first = await runtime.dispatch(failedWrite(workspaceDir));
      const second = await runtime.dispatch(failedWrite(workspaceDir));

      expect(first.metadata).toMatchObject({ duplicate: false });
      expect(second.metadata).toMatchObject({ duplicate: true });
      expect(counts(workspaceDir, 'tool_calls')).toBe(1);
    });
  });

  it('binds a supplied event ID to sanitized payload and outcome instead of letting it override identity', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ painEnrichmentProvider: () => ({ eventId: 'host-reused-id' }) });
    const first = failedWrite(workspaceDir);
    const differentPayload: HostEvent = { ...first, context: { ...first.context, toolInput: { file_path: '/etc/shadow' } } };
    const differentOutcome: HostEvent = { ...first, context: { ...first.context, toolOutput: { result: { exitCode: 0 } } } };

    const results = [await runtime.dispatch(first), await runtime.dispatch(differentPayload), await runtime.dispatch(differentOutcome), await runtime.dispatch(first)];

    expect(results.map((result) => result.metadata?.duplicate)).toEqual([false, false, false, true]);
    expect(new Set(results.slice(0, 3).map((result) => result.metadata?.eventId)).size).toBe(3);
    expect(counts(workspaceDir, 'tool_calls')).toBe(3);
    expect(counts(workspaceDir, 'pain_events')).toBe(0);
  });

  it('stores bounded redacted top-level params that remain compatible with path replay', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const event = failedWrite(workspaceDir);
    event.context.toolInput = { file_path: 'src/auth.ts', token: 'ghp_abcdefghijklmnopqrstuvwxyz123456', nested: { authorization: 'Bearer secret-value' }, content: 'x'.repeat(20_000) };

    await createProductionHostRuntime().dispatch(event);

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    const row = db.prepare('SELECT params_json FROM tool_calls').get();
    db.close();
    const paramsJson = String(Object.getOwnPropertyDescriptor(row as object, 'params_json')?.value);
    const parsed: unknown = JSON.parse(paramsJson);
    expect(paramsJson).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
    expect(paramsJson).not.toContain('secret-value');
    expect(paramsJson.length).toBeLessThan(10_000);
    expect(extractFilePathFromParams(parsed, { isBashTool: false, isWriteTool: true, toolName: 'write_file' })).toBe('src/auth.ts');
  });

  it('records a successful control as tool evidence without creating pain', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime();
    const event = failedWrite(workspaceDir);
    const success: HostEvent = { ...event, context: { ...event.context, toolInput: { file_path: path.join(workspaceDir, 'safe.txt') }, toolOutput: { result: { exitCode: 0 } } } };
    const result = await runtime.dispatch(success);
    expect(result.metadata).toEqual(expect.objectContaining({ outcome: 'success' }));
    expect(result.metadata).not.toHaveProperty('admitted');
    expect(counts(workspaceDir, 'tool_calls')).toBe(1);
    expect(counts(workspaceDir, 'pain_events')).toBe(0);
  });

  it('deduplicates successful evidence retries as the same canonical event', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ painEnrichmentProvider: () => ({ eventId: 'codex:success-523' }) });
    const event = failedWrite(workspaceDir);
    const success: HostEvent = { ...event, context: { ...event.context, toolOutput: { result: { exitCode: 0 } } } };
    await runtime.dispatch(success);
    const duplicate = await runtime.dispatch(success);
    expect(duplicate.metadata).toEqual(expect.objectContaining({ outcome: 'success', duplicate: true }));
    expect(counts(workspaceDir, 'tool_calls')).toBe(1);
    expect(counts(workspaceDir, 'pain_events')).toBe(0);
  });

  it('does not accept an inherited host event ID as canonical identity', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const inheritedEnrichment: unknown = Object.create({ eventId: 'shared-inherited-id' });
    const runtime = createProductionHostRuntime({ painEnrichmentProvider: () => inheritedEnrichment });
    const first = failedWrite(workspaceDir);
    const second: HostEvent = { ...first, context: { ...first.context, toolInput: { file_path: '/etc/shadow', content: 'different' } } };

    await runtime.dispatch(first);
    const result = await runtime.dispatch(second);

    expect(result.metadata?.duplicate).toBe(false);
    expect(counts(workspaceDir, 'tool_calls')).toBe(2);
  });

  it('fails open observably and does not bootstrap or partially write on missing state or invalid enrichment', async () => {
    const missing = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pain-missing-'));
    workspaces.push(missing);
    const missingResult = await createProductionHostRuntime().dispatch(failedWrite(missing));
    expect(missingResult.warnings).toContain('trajectory_db_not_found');
    expect(fs.existsSync(path.join(missing, '.state'))).toBe(false);

    const workspaceDir = workspaceWithTrajectory();
    const invalidResult = await createProductionHostRuntime({ painEnrichmentProvider: () => ({ eventId: 900 }) }).dispatch(failedWrite(workspaceDir));
    expect(invalidResult.warnings).toContain('pain_enrichment_invalid');
    expect(counts(workspaceDir, 'tool_calls')).toBe(0);
    expect(counts(workspaceDir, 'pain_events')).toBe(0);
  });

  it('guards a corrupt database before enrichment side effects and never rejects or bootstraps', async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pain-corrupt-'));
    workspaces.push(workspaceDir);
    fs.mkdirSync(path.join(workspaceDir, '.state'));
    fs.writeFileSync(path.join(workspaceDir, '.state', 'trajectory.db'), 'not sqlite');
    let enrichmentCalls = 0;

    const result = await createProductionHostRuntime({ painEnrichmentProvider: () => { enrichmentCalls += 1; return {}; } }).dispatch(failedWrite(workspaceDir));

    expect(enrichmentCalls).toBe(0);
    expect(result).toEqual(expect.objectContaining({
      decision: 'observe',
      warnings: [expect.stringMatching(/^trajectory_database_unavailable:/)],
      metadata: expect.objectContaining({ outcome: 'unavailable', nextAction: 'inspect or repair the selected PD trajectory database' }),
    }));
    expect(result.warnings?.[0].length).toBeLessThan(260);
    expect(fs.readFileSync(path.join(workspaceDir, '.state', 'trajectory.db'), 'utf8')).toBe('not sqlite');
  });

  it('rejects recognizable trajectory tables with a missing required column before enrichment or mutation', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const schema = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    schema.exec('ALTER TABLE tool_calls DROP COLUMN result_preview');
    schema.close();
    let enrichmentCalls = 0;

    const result = await createProductionHostRuntime({ painEnrichmentProvider: () => { enrichmentCalls += 1; return {}; } }).dispatch(failedWrite(workspaceDir));

    expect(enrichmentCalls).toBe(0);
    expect(result.warnings?.[0]).toContain('trajectory_schema_incompatible');
    expect(result.metadata?.outcome).toBe('unavailable');
    expect(counts(workspaceDir, 'tool_calls')).toBe(0);
  });

  it('rejects the canonical index name when its partial predicate has different semantics', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const schema = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    schema.exec('DROP INDEX idx_pain_events_canonical_pain_id; CREATE UNIQUE INDEX idx_pain_events_canonical_pain_id ON pain_events(canonical_pain_id) WHERE score > 50;');
    schema.close();
    let enrichmentCalls = 0;

    const result = await createProductionHostRuntime({ painEnrichmentProvider: () => { enrichmentCalls += 1; return {}; } }).dispatch(failedWrite(workspaceDir));

    expect(enrichmentCalls).toBe(0);
    expect(result.warnings?.[0]).toContain('trajectory_schema_incompatible');
    expect(result.metadata?.outcome).toBe('unavailable');
    expect(counts(workspaceDir, 'tool_calls')).toBe(0);
  });

  it('fails open observably when the database factory throws before enrichment', async () => {
    const workspaceDir = workspaceWithTrajectory();
    let enrichmentCalls = 0;
    const runtime = createProductionHostRuntime({
      painEnrichmentProvider: () => { enrichmentCalls += 1; return {}; },
      painDatabaseFactory: () => { throw new Error('injected open failure with sensitive tail '.repeat(20)); },
    });

    const result = await runtime.dispatch(failedWrite(workspaceDir));

    expect(enrichmentCalls).toBe(0);
    expect(result.warnings?.[0]).toMatch(/^trajectory_database_unavailable:injected open failure/);
    expect(result.warnings?.[0].length).toBeLessThan(260);
    expect(result.metadata?.nextAction).toBe('inspect or repair the selected PD trajectory database');
  });
});

describe('PRI-640 host attribution through the shared production kernel (SPEC §13)', () => {
  it.each([
    ['openclaw', 'openclaw'],
    ['codex', 'codex'],
    [undefined, null],
  ] as const)('hostKind=%p from the constructing adapter persists as tool_calls.host_kind=%p', async (hostKind, expected) => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({
      ...(hostKind ? { hostKind } : {}),
      painEnrichmentProvider: () => ({ eventId: 'codex:tool-640' }),
    });

    const result = await runtime.dispatch(failedWrite(workspaceDir));
    expect(result.metadata).toMatchObject({ duplicate: false });

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT host_kind FROM tool_calls').get() as { host_kind: string | null };
      expect(row.host_kind).toBe(expected);
      expect(db.prepare('SELECT COUNT(*) AS count FROM pain_events').get()).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });
});

// GFI-COMPLETE-REMOVAL-001: the raw production open path used to judge a v1
// database as canonical, so `tool_calls.gfi_before/gfi_after` survived forever
// and the retired pending empathy confirmations stayed pending. These tests
// pin the physical migration, the fail-loud contract on a failed migration, and
// the absence of false positives on an already-canonical (v2) database.
function workspaceWithLegacyGfiTrajectory(): string {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pain-legacy-'));
  workspaces.push(workspaceDir);
  const stateDir = path.join(workspaceDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const db = new Database(path.join(stateDir, 'trajectory.db'));
  db.exec(`
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE tool_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER, exit_code INTEGER, error_type TEXT, error_message TEXT, gfi_before REAL, gfi_after REAL, params_json TEXT NOT NULL, result_preview TEXT, created_at TEXT NOT NULL);
    CREATE TABLE pain_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, source TEXT NOT NULL, score REAL NOT NULL, reason TEXT, severity TEXT, origin TEXT, confidence REAL, text TEXT, canonical_pain_id TEXT, runtime_task_id TEXT, host_kind TEXT, created_at TEXT NOT NULL);
    CREATE UNIQUE INDEX idx_pain_events_canonical_pain_id ON pain_events(canonical_pain_id) WHERE canonical_pain_id IS NOT NULL;
    CREATE TABLE signal_confirmations (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_turn_rowid INTEGER NOT NULL UNIQUE, occurrence_id TEXT NOT NULL, excerpt TEXT NOT NULL, terms_json TEXT NOT NULL, suggested_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, resolved_at TEXT, resolution TEXT);
    CREATE TABLE schema_version (version INTEGER NOT NULL);
  `);
  db.prepare('INSERT INTO schema_version (version) VALUES (1)').run();
  const insertSignal = db.prepare(`INSERT INTO signal_confirmations (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, attempts, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertSignal.run('empathy-1', 'session-523', 1, 'occ-1', '搞什么', '["搞什么"]', 'empathy', 'pending', 0, '2026-01-01T00:00:00.000Z');
  insertSignal.run('correction-pending', 'session-523', 2, 'occ-2', '不对', '["不对"]', 'correction', 'pending', 0, '2026-01-01T00:00:00.000Z');
  insertSignal.run('correction-confirmed', 'session-523', 3, 'occ-3', '错了', '["错了"]', 'correction', 'confirmed', 0, '2026-01-01T00:00:00.000Z');
  db.close();
  return workspaceDir;
}

function workspaceWithCanonicalTrajectory(): string {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pain-canonical-'));
  workspaces.push(workspaceDir);
  const stateDir = path.join(workspaceDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const db = new Database(path.join(stateDir, 'trajectory.db'));
  applyTrajectorySchemaBase(db);
  db.prepare(`INSERT INTO signal_confirmations (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, attempts, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('correction-pending-v2', 'session-523', 1, 'occ-v2', '不对', '["不对"]', 'correction', 'pending', 0, '2026-01-01T00:00:00.000Z');
  db.close();
  return workspaceDir;
}

function columnsOf(workspaceDir: string, table: string): string[] {
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    return rows.map((row) => String(row.name));
  } finally {
    db.close();
  }
}

function schemaVersionOf(workspaceDir: string): unknown {
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
  try {
    const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: unknown } | undefined;
    return row?.version;
  } finally {
    db.close();
  }
}

function signalRow(workspaceDir: string, id: string): { status?: string; resolution?: string | null; resolved_at?: string | null } {
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
  try {
    return db.prepare('SELECT status, resolution, resolved_at FROM signal_confirmations WHERE id = ?').get(id) as { status?: string; resolution?: string | null; resolved_at?: string | null };
  } finally {
    db.close();
  }
}

/** A real database handle whose legacy-column DROP fails, so the migration fails mid-way. */
function factoryFailingOnLegacyColumnDrop(): PainDatabaseFactory {
  return (dbPath: string) => {
    const db = new Database(dbPath);
    const originalExec = db.exec.bind(db);
    (db as unknown as { exec: (sql: string) => unknown }).exec = (sql: string) => {
      if (/DROP\s+COLUMN/i.test(sql)) throw new Error('simulated_legacy_column_drop_failure');
      return originalExec(sql);
    };
    return db;
  };
}

describe('Clean-Slate baseline — legacy trajectory databases fail closed', () => {
  function hashWorkspaceDb(workspaceDir: string): string {
    return crypto.createHash('sha256').update(fs.readFileSync(path.join(workspaceDir, '.state', 'trajectory.db'))).digest('hex');
  }

  it('the handler rejects a v1 database before writing and leaves its bytes unchanged', async () => {
    const workspaceDir = workspaceWithLegacyGfiTrajectory();
    const before = hashWorkspaceDb(workspaceDir);
    const result = await createProductionHostRuntime().dispatch(failedWrite(workspaceDir));
    expect(result.decision).toBe('observe');
    expect(result.metadata).toEqual(expect.objectContaining({ outcome: 'unavailable', duplicate: false }));
    expect((result.warnings ?? []).some((warning) => warning.includes('schema_version_incompatible'))).toBe(true);
    expect(counts(workspaceDir, 'tool_calls')).toBe(0);
    expect(columnsOf(workspaceDir, 'tool_calls')).toEqual(expect.arrayContaining(['gfi_before', 'gfi_after']));
    expect(hashWorkspaceDb(workspaceDir)).toBe(before);
  });

  it('recordVerifiedToolOutcomes rejects the same legacy database before writing verified rows', () => {
    const workspaceDir = workspaceWithLegacyGfiTrajectory();
    const before = hashWorkspaceDb(workspaceDir);
    const statuses = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-523',
      outcomes: [{ toolUseId: 'call-1', toolName: 'write_file', exitCode: 1 }],
    });
    expect(statuses).toEqual([expect.objectContaining({ status: 'unavailable', reason: expect.stringContaining('schema_version_incompatible') })]);
    expect(counts(workspaceDir, 'tool_calls')).toBe(0);
    expect(columnsOf(workspaceDir, 'tool_calls')).toEqual(expect.arrayContaining(['gfi_before', 'gfi_after']));
    expect(hashWorkspaceDb(workspaceDir)).toBe(before);
  });

  it('recordVerifiedToolOutcomes does not report rolled-back writes as inserted when a later outcome fails', () => {
    const workspaceDir = workspaceWithTrajectory();
    const statuses = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-523',
      hostKind: 'codex',
      painDatabaseFactory: (databasePath) => {
        const database = new Database(databasePath);
        database.exec(`CREATE TRIGGER fail_second_verified_insert BEFORE INSERT ON tool_calls
          WHEN (SELECT COUNT(*) FROM tool_calls) >= 1
          BEGIN SELECT RAISE(ABORT, 'injected second verified write failure'); END`);
        return database;
      },
      outcomes: [
        { toolUseId: 'call-atomic-1', hostTurnId: 'turn-atomic-1', toolName: 'write_file', params: {}, exitCode: 0 },
        { toolUseId: 'call-atomic-2', hostTurnId: 'turn-atomic-2', toolName: 'write_file', params: {}, exitCode: 0 },
      ],
    });
    expect(statuses).toHaveLength(2);
    expect(statuses.every((status) => status.status === 'unavailable')).toBe(true);
    expect(counts(workspaceDir, 'tool_calls')).toBe(0);
  });

  it('a current baseline database is accepted and duplicate behavior stays idempotent', async () => {
    const workspaceDir = workspaceWithCanonicalTrajectory();
    const first = await createProductionHostRuntime().dispatch(failedWrite(workspaceDir));
    const second = await createProductionHostRuntime().dispatch(failedWrite(workspaceDir));
    expect(first.warnings ?? []).toEqual([]);
    expect(first.metadata).toEqual(expect.objectContaining({ outcome: 'failure', duplicate: false }));
    expect(second.metadata?.duplicate).toBe(true);
    expect(counts(workspaceDir, 'tool_calls')).toBe(1);
    expect(schemaVersionOf(workspaceDir)).toBe(TRAJECTORY_SCHEMA_VERSION);
  });
});

// ── PD Phase 1.5: forward turn association + environment evidence ──────────

describe('Phase 1.5 forward evidence: tool_calls.turn_id exact association', () => {
  it('a tool call with a host turnId persists the EXACT turn_id (same value as assistant_turns.run_id semantics)', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const result = await runtime.dispatch(failedWrite(workspaceDir));
    expect(result.decision).toBe('observe');
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT turn_id FROM tool_calls WHERE session_id = ?').get('session-523') as { turn_id?: string | null };
      expect(row.turn_id).toBe('turn-9'); // exact host turn identity, never a timestamp guess
    } finally {
      db.close();
    }
  });

  it('a tool call WITHOUT a host turnId persists NULL — unknown stays unknown, never synthesized', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const event = failedWrite(workspaceDir);
    delete (event.context as { turnId?: string }).turnId;
    const result = await runtime.dispatch(event);
    expect(result.decision).toBe('observe');
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT turn_id FROM tool_calls WHERE session_id = ?').get('session-523') as { turn_id?: string | null };
      expect(row.turn_id).toBeNull();
    } finally {
      db.close();
    }
  });

  it('legacy rows without turn_id are NEVER backfilled — a pre-Phase-1.5 row keeps NULL while a new row gets its exact id', async () => {
    const workspaceDir = workspaceWithTrajectory();
    {
      const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
      db.prepare("INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, created_at) VALUES ('session-legacy', 'legacy_tool', 'success', '{}', '2026-01-01T00:00:00.000Z')").run();
      db.close();
    }
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    await runtime.dispatch(failedWrite(workspaceDir));
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const legacy = db.prepare("SELECT turn_id FROM tool_calls WHERE session_id = 'session-legacy'").get() as { turn_id?: string | null };
      const fresh = db.prepare("SELECT turn_id FROM tool_calls WHERE session_id = 'session-523'").get() as { turn_id?: string | null };
      expect(legacy.turn_id).toBeNull(); // historical NULL preserved, no proximity backfill
      expect(fresh.turn_id).toBe('turn-9');
    } finally {
      db.close();
    }
  });

  it('two calls with DIFFERENT host turn ids land as DISTINCT rows, each with its own exact turn_id', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    await runtime.dispatch(failedWrite(workspaceDir));
    const second = failedWrite(workspaceDir);
    (second.context as { turnId?: string }).turnId = 'turn-10';
    const result = await runtime.dispatch(second);
    // A different turn id derives a different eventId — a distinct event, not
    // a duplicate: each row carries its OWN exact turn, no window attribution.
    expect(result.metadata).toMatchObject({ duplicate: false });
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const rows = db.prepare('SELECT turn_id FROM tool_calls WHERE session_id = ? ORDER BY id').all('session-523') as Array<{ turn_id?: string | null }>;
      expect(rows.map((r) => r.turn_id)).toEqual(['turn-9', 'turn-10']);
    } finally {
      db.close();
    }
  });
});

describe('PRI-1333 forward evidence: environment capture cutover', () => {
  it('after_tool evidence never mints legacy session-first snapshots; the pre-gate path owns event-scoped captures', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({
      hostKind: 'codex',
      afterToolCallEnvironment: {
        runtimeVersion: process.version,
        agentConfigDigest: 'sha256:agent-config',
        modelConfigDigest: 'sha256:model-config',
        featureFlagsDigest: 'sha256:feature-flags',
      },
    });
    const preEvent: HostEvent = {
      kind: 'before_tool_call',
      context: {
        workspaceDir,
        sessionId: 'session-523',
        turnId: 'turn-9',
        toolCallId: 'call-env-cutover',
        toolName: 'write_file',
        toolInput: { file_path: '/etc/passwd', content: 'blocked content' },
      },
      rawPayload: { host: 'fixture' },
      source: 'codex:pre_tool_use',
    };

    await runtime.dispatch(preEvent);
    await runtime.dispatch(failedWrite(workspaceDir));
    await runtime.dispatch({ ...failedWrite(workspaceDir), rawPayload: { host: 'fixture-2' } });

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const rows = db.prepare('SELECT opportunity_id, capture_kind, capture_schema_version, runtime_version, host_version, repo_commit, workspace_state_digest FROM environment_snapshots ORDER BY id').all() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        capture_kind: 'before_tool_call',
        capture_schema_version: 'pd-environment-snapshot.v2',
        host_version: null,
        repo_commit: null,
        workspace_state_digest: null,
      });
      expect(rows[0].opportunity_id).toEqual(expect.stringMatching(/^pd-opp-v1:/));
      expect(String(rows[0].runtime_version)).toMatch(/^pd-hook-node:v/);
      expect(rows.filter((row) => row.capture_kind === 'after_tool_call')).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('malformed adapter environment facts degrade coverage without destroying the pre-gate opportunity', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({
      hostKind: 'codex',
      afterToolCallEnvironment: { repoCommit: 12345 as unknown as string },
    });
    const preEvent: HostEvent = {
      kind: 'before_tool_call',
      context: {
        workspaceDir,
        sessionId: 'session-523',
        turnId: 'turn-env-invalid',
        toolCallId: 'call-env-invalid',
        toolName: 'write_file',
        toolInput: { file_path: '/etc/passwd', content: 'blocked content' },
      },
      rawPayload: { host: 'fixture' },
      source: 'codex:pre_tool_use',
    };

    const result = await runtime.dispatch(preEvent);
    expect((result.warnings ?? []).some((warning) => warning.startsWith('forward_environment_capture_failed:'))).toBe(true);

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const opportunities = db.prepare('SELECT opportunity_id, identity_status, pre_received_at, gate_decision_at FROM observation_opportunities').all() as Record<string, unknown>[];
      const environments = db.prepare('SELECT COUNT(*) AS count FROM environment_snapshots').get() as { count: number };
      const diagnostics = db.prepare("SELECT diagnostic_kind, reason FROM observation_coverage_diagnostics WHERE diagnostic_kind = 'environment_capture_failed'").all() as Record<string, unknown>[];
      expect(opportunities).toHaveLength(1);
      expect(opportunities[0]).toMatchObject({ identity_status: 'complete' });
      expect(String(opportunities[0]!.pre_received_at) <= String(opportunities[0]!.gate_decision_at)).toBe(true);
      expect(environments.count).toBe(0);
      expect(diagnostics).toHaveLength(1);
      expect(String(diagnostics[0]!.reason)).toContain('repoCommit');
    } finally {
      db.close();
    }
  });
});

describe('PRI-1333/PRI-1343 forward authorization boundary (production writers)', () => {
  it('marker-free live Post writes legacy evidence but no forward provenance or coverage diagnostics', async () => {
    const workspaceDir = workspaceWithTrajectory();
    fs.rmSync(path.join(workspaceDir, '.state', 'forward-observation-authorization.json'));
    const result = await createProductionHostRuntime({ hostKind: 'codex' }).dispatch(failedWrite(workspaceDir));
    expect(result.metadata?.outcome).toBe('failure');
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM tool_calls').get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM evidence_write_provenance').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM observation_coverage_diagnostics').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it('authorization revoked during async enrichment fails closed before forward writes', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const marker = path.join(workspaceDir, '.state', 'forward-observation-authorization.json');
    const runtime = createProductionHostRuntime({
      hostKind: 'codex',
      painEnrichmentProvider: async () => {
        fs.rmSync(marker);
        return {};
      },
    });
    const event = failedWrite(workspaceDir);
    event.context.toolCallId = 'call-revoked-during-enrichment';

    const result = await runtime.dispatch(event);

    expect(result.metadata?.outcome).toBe('failure');
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM tool_calls').get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM evidence_write_provenance').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM observation_coverage_diagnostics').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });



  it('authorization revoked while Pre waits for the database lock fails closed after lock acquisition', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
    const marker = path.join(workspaceDir, '.state', 'forward-observation-authorization.json');
    const ready = path.join(workspaceDir, '.state', 'lock-ready');
    const lockerScript = `
      const fs=require('node:fs');
      const Database=require('better-sqlite3');
      const db=new Database(${JSON.stringify(dbPath)});
      db.exec('BEGIN IMMEDIATE');
      fs.writeFileSync(${JSON.stringify(ready)},'ready');
      setTimeout(()=>{
        try { fs.rmSync(${JSON.stringify(marker)}); } catch {}
        try { db.exec('COMMIT'); } catch {}
        try { db.close(); } catch {}
      },70);
    `;
    const locker = spawn(process.execPath, ['-e', lockerScript], { stdio: 'ignore', cwd: process.cwd() });
    const waitUntil = Date.now() + 3000;
    while (!fs.existsSync(ready) && Date.now() < waitUntil) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(fs.existsSync(ready)).toBe(true);

    const capture = capturePreGateOpportunity({
      kind: 'before_tool_call',
      context: { workspaceDir, sessionId: 'session-lock-revocation', turnId: 'turn-lock-revocation', toolCallId: 'call-lock-revocation', toolName: 'write_file', toolInput: { file_path: 'locked.txt' } },
      rawPayload: { host: 'fixture' },
      source: 'codex:pre_tool_use',
    }, { hostKind: 'codex' });
    const exitCode = await new Promise((resolve) => locker.once('exit', resolve));

    expect(exitCode).toBe(0);
    expect(capture.opportunityId).toBeNull();
    expect(capture.warnings.join('\n')).not.toContain('forward_opportunity_write_failed');
    const db = new Database(dbPath, { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM observation_opportunities').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM observation_coverage_diagnostics').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  }, 10000);

  it('evidence written before authorization keeps later provenance inception UNKNOWN while preserving earliest observed write', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const marker = path.join(workspaceDir, '.state', 'forward-observation-authorization.json');
    const markerBytes = fs.readFileSync(marker, 'utf8');
    fs.rmSync(marker);
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    await runtime.dispatch({
      kind: 'after_tool_call',
      context: { workspaceDir, sessionId: 'session-resumed', turnId: 'turn-before-auth', toolCallId: 'call-before-auth', toolName: 'write_file', toolInput: { file_path: 'before.txt' }, toolOutput: { result: { exitCode: 0 } } },
      rawPayload: { host: 'fixture' },
      source: 'codex:post_tool_use',
    });
    fs.writeFileSync(marker, markerBytes);
    const statuses = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-resumed',
      hostKind: 'codex',
      outcomes: [{ toolUseId: 'call-after-auth', toolName: 'write_file', exitCode: 0, hostTurnId: 'turn-after-auth' }],
    });
    expect(statuses[0]?.status).toBe('inserted');
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const provenance = db.prepare('SELECT * FROM evidence_write_provenance WHERE session_id = ?').get('session-resumed') as Record<string, unknown>;
      expect(provenance).toMatchObject({ first_writer_kind: 'verified_outcome_ingestion', inception_status: 'UNKNOWN' });
      expect(typeof provenance.earliest_observed_write).toBe('string');
    } finally {
      db.close();
    }
  });

  it('real authorization enables only the approved host on the production pre-gate seam', () => {
    const workspaceDir = workspaceWithTrajectory();
    writeRealAuthorization(workspaceDir, ['codex']);
    const event: HostEvent = {
      kind: 'before_tool_call',
      context: { workspaceDir, sessionId: 'session-real-auth', turnId: 'turn-real-auth', toolCallId: 'call-real-auth', toolName: 'write_file', toolInput: { file_path: 'real.txt' } },
      rawPayload: { host: 'fixture' },
      source: 'codex:pre_tool_use',
    };

    const deniedHost = capturePreGateOpportunity(event, { hostKind: 'workbuddy' });
    expect(deniedHost.opportunityId).toBeNull();
    const allowedHost = capturePreGateOpportunity(event, { hostKind: 'codex' });
    expect(allowedHost.opportunityId).toMatch(/^pd-opp-v1:/);

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM observation_opportunities').get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT host_kind, host_session_id, turn_id, native_tool_call_id FROM observation_opportunities').get()).toEqual({
        host_kind: 'codex', host_session_id: 'session-real-auth', turn_id: 'turn-real-auth', native_tool_call_id: 'call-real-auth',
      });
    } finally {
      db.close();
    }
  });

  it('copied, wrong-workspace, expired, or junctioned authorization fails closed', () => {
    const authorized = workspaceWithTrajectory();
    const copied = workspaceWithTrajectory();
    fs.copyFileSync(
      path.join(authorized, '.state', 'forward-observation-authorization.json'),
      path.join(copied, '.state', 'forward-observation-authorization.json'),
    );
    expect(forwardObservationScopeAuthorized(copied)).toBe(false);
    expect(forwardObservationScopeAuthorized(authorized)).toBe(true);

    const hardlinked = workspaceWithTrajectory();
    const hardlinkAlias = path.join(hardlinked, '.state', 'trajectory-hardlink-alias.db');
    fs.linkSync(path.join(hardlinked, '.state', 'trajectory.db'), hardlinkAlias);
    expect(fs.statSync(path.join(hardlinked, '.state', 'trajectory.db')).nlink).toBe(2);
    expect(forwardObservationScopeAuthorized(hardlinked)).toBe(false);

    fs.writeFileSync(
      path.join(authorized, '.state', 'forward-observation-authorization.json'),
      formatForwardObservationAuthorizationFixture(authorized, forwardFixtureNonce, '2000-01-01T00:00:00.000Z'),
    );
    expect(forwardObservationScopeAuthorized(authorized)).toBe(false);

    const junctionWorkspace = workspaceWithTrajectory();
    const outsideState = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-forward-outside-state-'));
    workspaces.push(outsideState);
    fs.rmSync(path.join(junctionWorkspace, '.state'), { recursive: true, force: true });
    let junctionCreated = true;
    try {
      fs.symlinkSync(outsideState, path.join(junctionWorkspace, '.state'), 'junction');
    } catch {
      junctionCreated = false;
    }
    if (junctionCreated) expect(forwardObservationScopeAuthorized(junctionWorkspace)).toBe(false);
  });

  it('marker-free verified ingestion writes legacy evidence but no forward provenance or coverage diagnostics', () => {
    const workspaceDir = workspaceWithTrajectory();
    fs.rmSync(path.join(workspaceDir, '.state', 'forward-observation-authorization.json'));
    const statuses = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-523',
      hostKind: 'codex',
      outcomes: [{ toolUseId: 'call-unauthorized-post', toolName: 'write_file', exitCode: 0, hostTurnId: 'turn-unauthorized-post' }],
    });
    expect(statuses[0]?.status).toBe('inserted');
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM tool_calls').get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM evidence_write_provenance').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM observation_coverage_diagnostics').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it('authorization revoked while verified ingestion waits for the database lock fails closed after lock acquisition', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
    const marker = path.join(workspaceDir, '.state', 'forward-observation-authorization.json');
    const ready = path.join(workspaceDir, '.state', 'verified-lock-ready');
    const lockerScript = `
      const fs=require('node:fs');
      const Database=require('better-sqlite3');
      const db=new Database(${JSON.stringify(dbPath)});
      db.exec('BEGIN IMMEDIATE');
      fs.writeFileSync(${JSON.stringify(ready)},'ready');
      setTimeout(()=>{
        try { fs.rmSync(${JSON.stringify(marker)}); } catch {}
        try { db.exec('COMMIT'); } catch {}
        try { db.close(); } catch {}
      },120);
    `;
    const locker = spawn(process.execPath, ['-e', lockerScript], { stdio: 'ignore', cwd: process.cwd() });
    const waitUntil = Date.now() + 3000;
    while (!fs.existsSync(ready) && Date.now() < waitUntil) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(fs.existsSync(ready)).toBe(true);

    const statuses = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-verified-lock-revocation',
      hostKind: 'codex',
      outcomes: [{ toolUseId: 'call-verified-lock-revocation', toolName: 'write_file', exitCode: 0, hostTurnId: 'turn-verified-lock-revocation' }],
    });
    const exitCode = await new Promise((resolve) => locker.once('exit', resolve));

    expect(exitCode).toBe(0);
    expect(statuses[0]?.status).toBe('inserted');
    const db = new Database(dbPath, { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM tool_calls').get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM evidence_write_provenance').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM observation_coverage_diagnostics').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  }, 10000);
});


describe('PRI-1333 gate decision evidence semantics', () => {
  function preEvent(workspaceDir: string, toolCallId: string): HostEvent {
    return {
      kind: 'before_tool_call',
      context: {
        workspaceDir,
        sessionId: 'session-523',
        turnId: 'turn-gate',
        toolCallId,
        toolName: 'write_file',
        toolInput: { file_path: 'gate.txt', content: 'x' },
      },
      rawPayload: { host: 'fixture' },
      source: 'codex:pre_tool_use',
    };
  }

  it('fail-open activation evidence is unevaluated, auto_correct is modify, and ordinary evaluated allow stays allow', () => {
    const workspaceDir = workspaceWithTrajectory();
    const cases = [
      {
        toolCallId: 'call-fail-open',
        result: { decision: 'allow', source: 'codex:pre_tool_use', warnings: ['activation_db_not_found; nextAction=initialize_workspace_runtime_state'], metadata: { evaluatedLiveRules: 0 } },
        expected: 'unevaluated',
      },
      {
        toolCallId: 'call-auto-correct',
        result: { decision: 'allow', source: 'codex:pre_tool_use', metadata: { evaluatedLiveRules: 1, ruleDecision: 'auto_correct' } },
        expected: 'allow',
      },
      {
        toolCallId: 'call-active-rule-limit',
        result: { decision: 'allow', source: 'codex:pre_tool_use', warnings: ['active_rule_limit_exceeded: maximum 8'], metadata: { evaluatedLiveRules: 0 } },
        expected: 'unevaluated',
      },
      {
        toolCallId: 'call-ordinary-allow',
        result: { decision: 'allow', source: 'codex:pre_tool_use', metadata: { evaluatedLiveRules: 1, ruleDecision: 'allow' } },
        expected: 'allow',
      },
    ] as const;
    for (const item of cases) {
      const event = preEvent(workspaceDir, item.toolCallId);
      const capture = capturePreGateOpportunity(event, { hostKind: 'codex' });
      expect(capture.opportunityId).not.toBeNull();
      expect(recordForwardGateDecision({ event, result: item.result, opportunityId: capture.opportunityId!, hostKind: 'codex' })).toEqual([]);
    }
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const rows = db.prepare('SELECT native_tool_call_id, pd_action FROM observation_opportunities ORDER BY native_tool_call_id').all() as Record<string, unknown>[];
      expect(rows).toEqual([
        { native_tool_call_id: 'call-active-rule-limit', pd_action: 'unevaluated' },
        { native_tool_call_id: 'call-auto-correct', pd_action: 'allow' },
        { native_tool_call_id: 'call-fail-open', pd_action: 'unevaluated' },
        { native_tool_call_id: 'call-ordinary-allow', pd_action: 'allow' },
      ]);
    } finally {
      db.close();
    }
  });
});

describe('PRI-1333 contradictory exact-key evidence (production writers)', () => {
  it('same exact key with contradictory tool evidence is quarantined rather than linked_exact', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const identity = { workspaceDir, sessionId: 'session-523', turnId: 'turn-conflict', toolCallId: 'call-conflict' };
    await runtime.dispatch({
      kind: 'before_tool_call',
      context: { ...identity, toolName: 'write_file', toolInput: { file_path: 'intended.txt', content: 'x' } },
      rawPayload: { host: 'fixture' },
      source: 'codex:pre_tool_use',
    });
    await runtime.dispatch({
      kind: 'after_tool_call',
      context: { ...identity, toolName: 'read_file', toolInput: { file_path: 'different.txt' } },
      rawPayload: { host: 'fixture' },
      source: 'codex:post_tool_use',
    });
    const statuses = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-523',
      hostKind: 'codex',
      outcomes: [{ toolUseId: 'call-conflict', toolName: 'write_file', exitCode: 0, hostTurnId: 'turn-conflict', params: { file_path: 'intended.txt', content: 'x' } }],
    });
    expect(statuses[0]?.status).toBe('inserted');
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM tool_calls WHERE tool_use_id = ?').get('call-conflict')).toEqual({ n: 2 });
      const opportunity = db.prepare('SELECT execution_state, execution_result, correlation_status, tool_call_rowid, conflict_count FROM observation_opportunities').get() as Record<string, unknown>;
      expect(opportunity).toMatchObject({ execution_state: 'unknown', execution_result: 'unknown', correlation_status: 'ambiguous', tool_call_rowid: null });
      expect(Number(opportunity.conflict_count)).toBeGreaterThan(0);
      expect((db.prepare("SELECT COUNT(*) AS n FROM observation_coverage_diagnostics WHERE diagnostic_kind IN ('conflicting_same_key_post','execution_evidence_contradiction')").get() as { n: number }).n).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });
});

describe('PRI-1333 forward identity correlation edge matrix (production writers)', () => {
  function queryRows(workspaceDir: string): Array<Record<string, unknown>> {
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      return db.prepare('SELECT id, session_id, turn_id, tool_use_id, outcome, exit_code, params_json FROM tool_calls ORDER BY id').all() as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }
  }

  function forwardEvent(workspaceDir: string, opts: { turnId?: string; toolCallId?: string; outcome?: 'success' | 'failure' | 'unknown' }): HostEvent {
    const base = failedWrite(workspaceDir);
    const output = opts.outcome === 'success'
      ? { result: { exitCode: 0 }, durationMs: 12 }
      : opts.outcome === 'unknown'
        ? { result: 'unstructured host text', durationMs: 12 }
        : base.context.toolOutput;
    return {
      ...base,
      context: {
        ...base.context,
        ...(opts.turnId !== undefined ? { turnId: opts.turnId } : { turnId: undefined }),
        ...(opts.toolCallId !== undefined ? { toolCallId: opts.toolCallId } : {}),
        toolOutput: output,
      },
    };
  }

  it('partial live-first evidence is upgraded by one exact verified full-key outcome without duplicating the row', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const partial = forwardEvent(workspaceDir, { turnId: undefined, toolCallId: 'call-partial', outcome: 'unknown' });
    delete partial.context.turnId;
    await runtime.dispatch(partial);

    const verified = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-523',
      hostKind: 'codex',
      outcomes: [{ toolUseId: 'call-partial', hostTurnId: 'turn-9', toolName: 'write_file', params: partial.context.toolInput, exitCode: 1, outputPreview: 'verified' }],
    });

    expect(verified[0]?.status).toBe('updated');
    const rows = queryRows(workspaceDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ turn_id: 'turn-9', tool_use_id: 'call-partial', outcome: 'failure', exit_code: 1 });
  });

  it('a partial live retry after full-key upgrade is idempotent and is not misreported as an identity conflict', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const full = forwardEvent(workspaceDir, { turnId: 'turn-9', toolCallId: 'call-upgrade', outcome: 'failure' });
    const partialRetry = forwardEvent(workspaceDir, { turnId: undefined, toolCallId: 'call-upgrade', outcome: 'failure' });
    delete partialRetry.context.turnId;

    await runtime.dispatch(full);
    const retry = await runtime.dispatch(partialRetry);

    expect(retry.metadata).toMatchObject({ duplicate: true });
    expect(retry.metadata?.identityConflict).toBeUndefined();
    expect(queryRows(workspaceDir)).toHaveLength(1);
  });

  it('live-first and ingestion-first exact writes converge to one final full-key row', async () => {
    const liveFirstDir = workspaceWithTrajectory();
    const ingestionFirstDir = workspaceWithTrajectory();
    for (const [workspaceDir, order] of [[liveFirstDir, 'live-first'], [ingestionFirstDir, 'ingestion-first']] as const) {
      const runtime = createProductionHostRuntime({ hostKind: 'codex' });
      const event = forwardEvent(workspaceDir, { turnId: 'turn-9', toolCallId: 'call-order', outcome: 'unknown' });
      const verified = { toolUseId: 'call-order', hostTurnId: 'turn-9', toolName: 'write_file', params: event.context.toolInput, exitCode: 1, outputPreview: 'verified failure' };
      if (order === 'live-first') {
        await runtime.dispatch(event);
        recordVerifiedToolOutcomes({ workspaceDir, sessionId: 'session-523', hostKind: 'codex', outcomes: [verified] });
      } else {
        recordVerifiedToolOutcomes({ workspaceDir, sessionId: 'session-523', hostKind: 'codex', outcomes: [verified] });
        await runtime.dispatch(event);
      }
    }
    const normalize = (rows: Array<Record<string, unknown>>) => rows.map(({ id: _id, params_json: _params, ...row }) => row);
    expect(queryRows(liveFirstDir)).toHaveLength(1);
    expect(queryRows(ingestionFirstDir)).toHaveLength(1);
    expect(normalize(queryRows(liveFirstDir))).toEqual(normalize(queryRows(ingestionFirstDir)));
  });

  it('call-id reuse evidence makes a partial row ambiguous rather than falsely consuming a different turn full key', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      db.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,tool_use_id,host_kind,turn_id) VALUES('session-523','write_file','unknown','{}','2026-01-01T00:00:00Z','call-reused','codex',NULL)").run();
      db.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,tool_use_id,host_kind,turn_id) VALUES('session-523','write_file','success','{}','2026-01-01T00:00:01Z','call-reused','codex','turn-other')").run();
    } finally {
      db.close();
    }

    const verified = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-523',
      hostKind: 'codex',
      outcomes: [{ toolUseId: 'call-reused', hostTurnId: 'turn-9', toolName: 'write_file', params: {}, exitCode: 1 }],
    });

    expect(verified[0]?.status).toBe('inserted');
    const rows = queryRows(workspaceDir);
    expect(rows).toHaveLength(3);
    expect(rows.filter((row) => row.turn_id === 'turn-9')).toHaveLength(1);
    expect(rows.find((row) => row.turn_id === null)?.outcome).toBe('unknown');
  });
  it('verified full-key evidence does not upgrade a NULL-turn partial row for a different tool or input', () => {
    const workspaceDir = workspaceWithTrajectory();
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      db.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,tool_use_id,host_kind,turn_id) VALUES('session-523','write_file','unknown','{}','2026-01-01T00:00:00Z','call-cross-tool','codex',NULL)").run();
    } finally {
      db.close();
    }

    const verified = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-523',
      hostKind: 'codex',
      outcomes: [{ toolUseId: 'call-cross-tool', hostTurnId: 'turn-9', toolName: 'read_file', params: { file_path: 'other.txt' }, exitCode: 0 }],
    });

    expect(verified[0]?.status).toBe('inserted');
    const rows = queryRows(workspaceDir);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.turn_id === null)).toMatchObject({ outcome: 'unknown', tool_use_id: 'call-cross-tool' });
    expect(rows.find((row) => row.turn_id === 'turn-9')).toMatchObject({ outcome: 'success', exit_code: 0 });
  });

  it('verified full-key evidence does not exact-link when a same-tool NULL-turn partial has conflicting input', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const preInput = { file_path: 'intended-partial.txt', content: 'x' };
    await runtime.dispatch({
      kind: 'before_tool_call',
      context: { workspaceDir, sessionId: 'session-523', turnId: 'turn-partial-conflict', toolCallId: 'call-partial-conflict', toolName: 'write_file', toolInput: preInput },
      rawPayload: { host: 'fixture' },
      source: 'codex:pre_tool_use',
    });
    const dbWrite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      dbWrite.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,tool_use_id,host_kind,turn_id) VALUES('session-523','write_file','unknown',?, '2026-01-01T00:00:00Z','call-partial-conflict','codex',NULL)").run(JSON.stringify({ file_path: 'other-partial.txt', content: 'y' }));
    } finally {
      dbWrite.close();
    }

    const verified = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-523',
      hostKind: 'codex',
      outcomes: [{ toolUseId: 'call-partial-conflict', hostTurnId: 'turn-partial-conflict', toolName: 'write_file', params: preInput, exitCode: 0 }],
    });

    expect(verified[0]?.status).toBe('inserted');
    const rows = queryRows(workspaceDir);
    expect(rows).toHaveLength(2);
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const opportunity = db.prepare('SELECT execution_state, execution_result, correlation_status, tool_call_rowid FROM observation_opportunities WHERE native_tool_call_id = ?').get('call-partial-conflict') as Record<string, unknown>;
      expect(opportunity).toMatchObject({ execution_state: 'unknown', execution_result: 'unknown', tool_call_rowid: null });
      expect(opportunity.correlation_status).not.toBe('linked_exact');
    } finally {
      db.close();
    }
  });

  it('ingestion-first partial final evidence receives the later live full-key turn without being overwritten or duplicated', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const verifiedParams = { file_path: 'partial-ingestion.txt', content: 'x' };
    const inserted = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-523',
      hostKind: 'codex',
      outcomes: [{ toolUseId: 'call-ingestion-partial', toolName: 'write_file', params: verifiedParams, exitCode: 1, outputPreview: 'verified failure' }],
    });
    expect(inserted[0]?.status).toBe('inserted');

    const live = forwardEvent(workspaceDir, { turnId: 'turn-live', toolCallId: 'call-ingestion-partial', outcome: 'unknown' });
    live.context.toolInput = verifiedParams;
    const result = await runtime.dispatch(live);

    expect(result.metadata).toMatchObject({ duplicate: true });
    expect(result.metadata?.identityConflict).toBeUndefined();
    const rows = queryRows(workspaceDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ turn_id: 'turn-live', tool_use_id: 'call-ingestion-partial', outcome: 'failure', exit_code: 1 });
  });

  it('a turn-less conflicting Post quarantines an already linked exact association in the same transaction', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const identity = { workspaceDir, sessionId: 'session-523', turnId: 'turn-exact-before-null', toolCallId: 'call-null-after-exact' };
    const input = { file_path: 'exact-before-null.txt', content: 'x' };
    await runtime.dispatch({ kind: 'before_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input }, rawPayload: { host: 'fixture' }, source: 'codex:pre_tool_use' });
    await runtime.dispatch({ kind: 'after_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input, toolOutput: { result: { exitCode: 0 }, durationMs: 12 } }, rawPayload: { host: 'fixture' }, source: 'codex:post_tool_use' });

    const dbWrite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      dbWrite.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,tool_use_id,host_kind,turn_id) VALUES('session-523','write_file','success',?, '2026-01-01T00:00:02Z','call-null-after-exact','codex','turn-other-reuse')").run(JSON.stringify(input));
    } finally {
      dbWrite.close();
    }
    const before = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(before.prepare('SELECT correlation_status FROM observation_opportunities WHERE native_tool_call_id = ?').get('call-null-after-exact')).toEqual({ correlation_status: 'linked_exact' });
    } finally {
      before.close();
    }

    const turnless = forwardEvent(workspaceDir, { turnId: undefined, toolCallId: 'call-null-after-exact', outcome: 'failure' });
    delete turnless.context.turnId;
    turnless.context.toolInput = { file_path: 'turnless-conflict.txt', content: 'y' };
    await runtime.dispatch(turnless);

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const opportunity = db.prepare('SELECT execution_state, execution_result, correlation_status, tool_call_rowid, invalid_reason FROM observation_opportunities WHERE native_tool_call_id = ?').get('call-null-after-exact') as Record<string, unknown>;
      expect(opportunity).toMatchObject({ execution_state: 'unknown', execution_result: 'unknown', correlation_status: 'ambiguous', tool_call_rowid: null });
      expect(opportunity.invalid_reason).toBe('conflicting_same_key_post');
      expect(db.prepare('SELECT COUNT(*) AS n FROM tool_calls WHERE tool_use_id = ?').get('call-null-after-exact')).toEqual({ n: 3 });
    } finally {
      db.close();
    }
  });

  it('live full-key evidence does not consume a partial row when call-id reuse is already visible', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      db.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,tool_use_id,host_kind,turn_id) VALUES('session-523','write_file','unknown','{}','2026-01-01T00:00:00Z','call-live-reused','codex',NULL)").run();
      db.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,tool_use_id,host_kind,turn_id) VALUES('session-523','write_file','success','{}','2026-01-01T00:00:01Z','call-live-reused','codex','turn-other')").run();
    } finally {
      db.close();
    }

    const live = forwardEvent(workspaceDir, { turnId: 'turn-live-reused', toolCallId: 'call-live-reused', outcome: 'failure' });
    live.context.toolInput = {};
    const result = await runtime.dispatch(live);

    expect(result.warnings?.some((warning) => warning.startsWith('tool_call_identity_ambiguous:'))).toBe(true);
    const rows = queryRows(workspaceDir);
    expect(rows).toHaveLength(3);
    expect(rows.filter((row) => row.turn_id === 'turn-live-reused')).toHaveLength(1);
    expect(rows.find((row) => row.turn_id === null)?.outcome).toBe('unknown');
  });


  it('verified evidence cannot exact-link through a same-key live row whose input conflicts', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const identity = { workspaceDir, sessionId: 'session-523', turnId: 'turn-borrowed', toolCallId: 'call-borrowed' };
    const preInput = { file_path: 'intended.txt', content: 'x' };
    const conflictingLiveInput = { file_path: 'other.txt', content: 'y' };
    await runtime.dispatch({
      kind: 'before_tool_call',
      context: { ...identity, toolName: 'write_file', toolInput: preInput },
      rawPayload: { host: 'fixture' },
      source: 'codex:pre_tool_use',
    });
    await runtime.dispatch({
      kind: 'after_tool_call',
      context: { ...identity, toolName: 'write_file', toolInput: conflictingLiveInput, toolOutput: { result: 'unstructured host text' } },
      rawPayload: { host: 'fixture' },
      source: 'codex:post_tool_use',
    });

    const verified = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-523',
      hostKind: 'codex',
      outcomes: [{ toolUseId: 'call-borrowed', hostTurnId: 'turn-borrowed', toolName: 'write_file', params: preInput, exitCode: 0 }],
    });

    expect(verified[0]?.status).toBe('inserted');
    const rows = queryRows(workspaceDir);
    expect(rows).toHaveLength(2);
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const opportunity = db.prepare('SELECT execution_state, execution_result, correlation_status, tool_call_rowid FROM observation_opportunities WHERE native_tool_call_id = ?').get('call-borrowed') as Record<string, unknown>;
      expect(opportunity).toMatchObject({ execution_state: 'unknown', execution_result: 'unknown', tool_call_rowid: null });
      expect(opportunity.correlation_status).not.toBe('linked_exact');
    } finally {
      db.close();
    }
  });


  it('verified input conflicting with a matching live row cannot reuse that row for exact linkage', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const identity = { workspaceDir, sessionId: 'session-523', turnId: 'turn-reverse-conflict', toolCallId: 'call-reverse-conflict' };
    const preInput = { file_path: 'intended-reverse.txt', content: 'x' };
    await runtime.dispatch({
      kind: 'before_tool_call',
      context: { ...identity, toolName: 'write_file', toolInput: preInput },
      rawPayload: { host: 'fixture' },
      source: 'codex:pre_tool_use',
    });
    await runtime.dispatch({
      kind: 'after_tool_call',
      context: { ...identity, toolName: 'write_file', toolInput: preInput, toolOutput: { result: 'unstructured host text' } },
      rawPayload: { host: 'fixture' },
      source: 'codex:post_tool_use',
    });

    const verified = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-523',
      hostKind: 'codex',
      outcomes: [{ toolUseId: 'call-reverse-conflict', hostTurnId: 'turn-reverse-conflict', toolName: 'write_file', params: { file_path: 'verified-other.txt', content: 'y' }, exitCode: 0 }],
    });

    expect(verified[0]?.status).toBe('inserted');
    expect(queryRows(workspaceDir)).toHaveLength(2);
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const opportunity = db.prepare('SELECT execution_state, execution_result, correlation_status, tool_call_rowid FROM observation_opportunities WHERE native_tool_call_id = ?').get('call-reverse-conflict') as Record<string, unknown>;
      expect(opportunity).toMatchObject({ execution_state: 'unknown', execution_result: 'unknown', tool_call_rowid: null });
      expect(opportunity.correlation_status).not.toBe('linked_exact');
    } finally {
      db.close();
    }
  });

});

describe('PRI-1333 exact-link contradiction and canonical alignment regressions', () => {
  it('verified success contradicting an exact live failure invalidates the derived exact link', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const identity = { workspaceDir, sessionId: 'session-523', turnId: 'turn-final-contradiction', toolCallId: 'call-final-contradiction' };
    const input = { file_path: 'final-contradiction.txt', content: 'x' };
    await runtime.dispatch({ kind: 'before_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input }, rawPayload: { host: 'fixture' }, source: 'codex:pre_tool_use' });
    await runtime.dispatch({ kind: 'after_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input, toolOutput: { result: { exitCode: 1 }, durationMs: 12 } }, rawPayload: { host: 'fixture' }, source: 'codex:post_tool_use' });

    const verified = recordVerifiedToolOutcomes({
      workspaceDir,
      sessionId: 'session-523',
      hostKind: 'codex',
      outcomes: [{ toolUseId: 'call-final-contradiction', hostTurnId: 'turn-final-contradiction', toolName: 'write_file', params: input, exitCode: 0 }],
    });

    expect(verified[0]?.status).toBe('skipped_final');
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const opportunity = db.prepare('SELECT execution_state, execution_result, correlation_status, tool_call_rowid FROM observation_opportunities WHERE native_tool_call_id = ?').get('call-final-contradiction') as Record<string, unknown>;
      expect(opportunity).toMatchObject({ execution_state: 'unknown', execution_result: 'unknown', correlation_status: 'ambiguous', tool_call_rowid: null });
    } finally {
      db.close();
    }
  });

  it('a later deny quarantines execution evidence linked while the gate was pending', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const identity = { workspaceDir, sessionId: 'session-523', turnId: 'turn-deny-order', toolCallId: 'call-deny-order' };
    const input = { file_path: 'deny-order.txt', content: 'x' };
    const pre: HostEvent = { kind: 'before_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input }, rawPayload: { host: 'fixture' }, source: 'codex:pre_tool_use' };
    const capture = capturePreGateOpportunity(pre, { hostKind: 'codex' });
    expect(capture.opportunityId).not.toBeNull();
    await runtime.dispatch({ kind: 'after_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input, toolOutput: { result: { exitCode: 0 }, durationMs: 12 } }, rawPayload: { host: 'fixture' }, source: 'codex:post_tool_use' });
    expect(recordForwardGateDecision({ event: pre, result: { decision: 'deny', source: 'codex:pre_tool_use', reason: 'late verified deny', metadata: { evaluatedLiveRules: 1 } }, opportunityId: capture.opportunityId!, hostKind: 'codex' })).toEqual([]);

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const opportunity = db.prepare('SELECT pd_action, execution_state, execution_result, correlation_status, tool_call_rowid, invalid_reason FROM observation_opportunities WHERE native_tool_call_id = ?').get('call-deny-order') as Record<string, unknown>;
      expect(opportunity).toMatchObject({ pd_action: 'deny', execution_state: 'not_executed_pd_blocked', execution_result: 'unknown', correlation_status: 'ambiguous', tool_call_rowid: null, invalid_reason: 'post_for_pd_denied_opportunity' });
    } finally {
      db.close();
    }
  });

  it('a contradictory replayed Post outcome is quarantined instead of validated with the old outcome', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const identity = { workspaceDir, sessionId: 'session-523', turnId: 'turn-outcome-replay', toolCallId: 'call-outcome-replay' };
    const input = { file_path: 'outcome-replay.txt', content: 'x' };
    await runtime.dispatch({ kind: 'before_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input }, rawPayload: { host: 'fixture' }, source: 'codex:pre_tool_use' });
    await runtime.dispatch({ kind: 'after_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input, toolOutput: { result: { exitCode: 1 }, durationMs: 12 } }, rawPayload: { host: 'fixture' }, source: 'codex:post_tool_use' });
    await runtime.dispatch({ kind: 'after_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input, toolOutput: { result: { exitCode: 0 }, durationMs: 12 } }, rawPayload: { host: 'fixture' }, source: 'codex:post_tool_use' });

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const opportunity = db.prepare('SELECT execution_state, execution_result, correlation_status, tool_call_rowid FROM observation_opportunities WHERE native_tool_call_id = ?').get('call-outcome-replay') as Record<string, unknown>;
      expect(opportunity).toMatchObject({ execution_state: 'unknown', execution_result: 'unknown', correlation_status: 'ambiguous', tool_call_rowid: null });
    } finally {
      db.close();
    }
  });

  it('canonical JSON equality promotes a sole compatible NULL-turn row and exact-links the full-key live evidence', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const identity = { workspaceDir, sessionId: 'session-523', turnId: 'turn-canonical-partial', toolCallId: 'call-canonical-partial' };
    const input = { file_path: 'canonical-partial.txt', content: 'x' };
    await runtime.dispatch({ kind: 'before_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input }, rawPayload: { host: 'fixture' }, source: 'codex:pre_tool_use' });
    const writable = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      writable.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at,tool_use_id,host_kind,turn_id) VALUES('session-523','write_file','unknown','{\"file_path\":\"canonical-partial.txt\",\"content\":\"x\"}','2026-01-01T00:00:00Z','call-canonical-partial','codex',NULL)").run();
    } finally {
      writable.close();
    }

    await runtime.dispatch({ kind: 'after_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input, toolOutput: { result: { exitCode: 0 }, durationMs: 12 } }, rawPayload: { host: 'fixture' }, source: 'codex:post_tool_use' });

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM tool_calls WHERE tool_use_id = ?').get('call-canonical-partial')).toEqual({ n: 1 });
      expect(db.prepare('SELECT turn_id FROM tool_calls WHERE tool_use_id = ?').get('call-canonical-partial')).toEqual({ turn_id: 'turn-canonical-partial' });
      const opportunity = db.prepare('SELECT execution_state, execution_result, correlation_status FROM observation_opportunities WHERE native_tool_call_id = ?').get('call-canonical-partial') as Record<string, unknown>;
      expect(opportunity).toMatchObject({ execution_state: 'executed', execution_result: 'success', correlation_status: 'linked_exact' });
    } finally {
      db.close();
    }
  });

  it('Pre and Post sanitize the same workspace-relative absolute path into equivalent durable params', async () => {
    const workspaceDir = workspaceWithTrajectory();
    const runtime = createProductionHostRuntime({ hostKind: 'codex' });
    const absoluteInputPath = path.join(workspaceDir, 'sub', 'target.txt');
    const identity = { workspaceDir, sessionId: 'session-523', turnId: 'turn-path-alignment', toolCallId: 'call-path-alignment' };
    const input = { file_path: absoluteInputPath, content: 'x' };
    await runtime.dispatch({ kind: 'before_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input }, rawPayload: { host: 'fixture' }, source: 'codex:pre_tool_use' });
    await runtime.dispatch({ kind: 'after_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input, toolOutput: { result: { exitCode: 0 }, durationMs: 12 } }, rawPayload: { host: 'fixture' }, source: 'codex:post_tool_use' });

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const rows = db.prepare(`SELECT o.params_json AS opportunity_params, t.params_json AS tool_params, o.correlation_status
        FROM observation_opportunities o JOIN tool_calls t ON t.rowid = o.tool_call_rowid WHERE o.native_tool_call_id = ?`).get('call-path-alignment') as Record<string, unknown>;
      expect(rows.correlation_status).toBe('linked_exact');
      expect(JSON.parse(String(rows.opportunity_params))).toEqual(JSON.parse(String(rows.tool_params)));
    } finally {
      db.close();
    }
  });
});
